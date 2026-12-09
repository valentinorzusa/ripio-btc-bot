import { isBotExternalId } from "../domain/precision.js";
import type {
  BalanceEntry,
  MarketSnapshot,
  OrderRecord,
  OrderSide,
  OrderStatus,
  PairRules,
  TradingFees,
} from "../domain/types.js";
import type { Logger } from "../logger.js";
import { buildRipioHeaders } from "./auth.js";
import { RateLimiter, RateLimitError, withRateLimitRetry } from "./rate-limiter.js";
import {
  ripioBalanceSchema,
  ripioEnvelopeSchema,
  ripioOpenOrdersPageSchema,
  ripioOrderBookL2Schema,
  ripioOrderSchema,
  ripioPairSchema,
  ripioServerTimeSchema,
  ripioTickerSchema,
  ripioTradingFeeSchema,
  ripioWsTicketSchema,
} from "./types.js";
import type { z } from "zod";

export class RipioApiError extends Error {
  readonly statusCode: number;
  readonly errorCode: string | number | null;

  constructor(message: string, statusCode: number, errorCode: string | number | null = null) {
    super(message);
    this.name = "RipioApiError";
    this.statusCode = statusCode;
    this.errorCode = errorCode;
  }
}

export interface CreateLimitOrderInput {
  externalId: string;
  pair: string;
  side: OrderSide;
  amount: number;
  price: number;
  postOnly?: boolean;
}

export interface RipioRestClientOptions {
  baseUrl: string;
  apiKey: string;
  apiSecret: string;
  rateLimitRps: number;
  logger: Logger;
  fetchFn?: typeof fetch;
}

export class RipioRestClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly limiter: RateLimiter;
  private readonly logger: Logger;
  private readonly fetchFn: typeof fetch;
  private clockOffsetMs = 0;

  constructor(options: RipioRestClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.apiSecret = options.apiSecret;
    this.limiter = new RateLimiter(options.rateLimitRps);
    this.logger = options.logger;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  getClockOffsetMs(): number {
    return this.clockOffsetMs;
  }

  private async request<T>(params: {
    method: "GET" | "POST" | "DELETE";
    pathWithQuery: string;
    auth: boolean;
    body?: unknown;
    dataSchema: z.ZodType<T>;
    retryOn429?: boolean;
  }): Promise<T> {
    const exec = async (): Promise<T> => {
      const url = `${this.baseUrl}${params.pathWithQuery}`;
      const timestampMs = Date.now() + this.clockOffsetMs;

      let headers: Record<string, string> =
        params.body !== undefined ? { "Content-Type": "application/json" } : {};
      let bodyString: string | undefined;

      if (params.auth) {
        if (!this.apiKey || !this.apiSecret) {
          throw new Error("Ripio API credentials are required for authenticated requests");
        }
        const built = buildRipioHeaders({
          apiKey: this.apiKey,
          secret: this.apiSecret,
          method: params.method,
          pathWithQuery: params.pathWithQuery,
          body: params.body,
          timestampMs,
        });
        headers = built.headers;
        if (params.body !== undefined) {
          bodyString = built.bodyString;
        }
      } else if (params.body !== undefined) {
        bodyString = JSON.stringify(params.body);
      }

      const init: RequestInit = {
        method: params.method,
        headers,
        signal: AbortSignal.timeout(12_000),
      };
      if (bodyString !== undefined && params.method !== "GET") {
        init.body = bodyString;
      }

      const response = await this.fetchFn(url, init);
      const text = await response.text();

      if (response.status === 429) {
        const retryAfter = response.headers.get("retry-after");
        const retryAfterMs = retryAfter ? Number(retryAfter) * 1000 : null;
        throw new RateLimitError("Ripio rate limit reached (429)", 429, retryAfterMs);
      }

      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        throw new RipioApiError(
          `Non-JSON response from Ripio (${response.status}): ${text.slice(0, 200)}`,
          response.status,
        );
      }

      const envelope = ripioEnvelopeSchema(params.dataSchema).safeParse(json);
      if (!envelope.success) {
        const fallbackErr = json as { code?: string | number; message?: string; error_code?: string | number };
        if (!response.ok) {
          throw new RipioApiError(
            fallbackErr.message ?? `Ripio HTTP ${response.status}`,
            response.status,
            fallbackErr.code ?? fallbackErr.error_code ?? null,
          );
        }
        throw new RipioApiError(
          `Invalid Ripio response schema on ${params.pathWithQuery}: ${envelope.error.message}`,
          response.status,
        );
      }

      if (!response.ok || envelope.data.data === null || envelope.data.error_code) {
        throw new RipioApiError(
          envelope.data.message ?? `Ripio API error on ${params.pathWithQuery}`,
          response.status,
          envelope.data.error_code ?? null,
        );
      }

      return envelope.data.data;
    };

    if (params.retryOn429 === false) {
      return this.limiter.schedule(exec);
    }
    return withRateLimitRetry(this.limiter, exec);
  }

  async syncClock(): Promise<{ serverTimeMs: number; offsetMs: number }> {
    const before = Date.now();
    const data = await this.request({
      method: "GET",
      pathWithQuery: "/trade/public/server-time",
      auth: false,
      dataSchema: ripioServerTimeSchema,
    });
    const after = Date.now();
    const localMid = Math.round((before + after) / 2);
    this.clockOffsetMs = data.timestamp - localMid;
    if (Math.abs(this.clockOffsetMs) > 2000) {
      this.logger.warn({ offsetMs: this.clockOffsetMs }, "Clock offset vs Ripio exceeds 2000ms");
    }
    return { serverTimeMs: data.timestamp, offsetMs: this.clockOffsetMs };
  }

  async getPairs(): Promise<PairRules[]> {
    const data = await this.request({
      method: "GET",
      pathWithQuery: "/trade/public/pairs",
      auth: false,
      dataSchema: ripioPairSchema.array(),
    });
    return data.map((p) => ({
      symbol: p.symbol,
      base: p.base,
      quote: p.quote,
      minAmount: p.min_amount,
      minValue: p.min_value,
      priceTick: p.price_tick,
      amountTick: p.amount_tick,
      enabled: p.enabled,
    }));
  }

  async getPairRules(pair: string): Promise<PairRules> {
    const pairs = await this.getPairs();
    const found = pairs.find((p) => p.symbol === pair);
    if (!found) {
      throw new Error(`Pair ${pair} not found on Ripio Trade`);
    }
    return found;
  }

  async getPublicTicker(pair: string): Promise<MarketSnapshot> {
    const t = await this.request({
      method: "GET",
      pathWithQuery: `/trade/public/tickers/${encodeURIComponent(pair)}`,
      auth: false,
      dataSchema: ripioTickerSchema,
    });
    return {
      pair: t.pair,
      bid: t.bid,
      ask: t.ask,
      last: t.last,
      high24h: t.high,
      low24h: t.low,
      timestampMs: Date.now(),
    };
  }

  async getTicker(pair: string): Promise<MarketSnapshot> {
    const t = await this.request({
      method: "GET",
      pathWithQuery: `/trade/ticker/${encodeURIComponent(pair)}`,
      auth: true,
      dataSchema: ripioTickerSchema,
    });
    return {
      pair: t.pair,
      bid: t.bid,
      ask: t.ask,
      last: t.last,
      high24h: t.high,
      low24h: t.low,
      timestampMs: Date.now(),
    };
  }

  async getOrderBookL2(pair: string, limit = 20): Promise<{
    asks: Array<{ price: number; amount: number }>;
    bids: Array<{ price: number; amount: number }>;
  }> {
    const data = await this.request({
      method: "GET",
      pathWithQuery: `/trade/book/orders/level-2?pair=${encodeURIComponent(pair)}&limit=${limit}`,
      auth: true,
      dataSchema: ripioOrderBookL2Schema,
    });
    return { asks: data.asks, bids: data.bids };
  }

  async getBalances(): Promise<BalanceEntry[]> {
    const data = await this.request({
      method: "GET",
      pathWithQuery: "/trade/user/balances",
      auth: true,
      dataSchema: ripioBalanceSchema.array(),
    });
    return data.map((b) => ({
      currency: b.currency_code,
      available: b.available_amount,
      locked: b.locked_amount,
    }));
  }

  async getTradingFees(): Promise<TradingFees> {
    const data = await this.request({
      method: "GET",
      pathWithQuery: "/trade/user/trading-fees",
      auth: true,
      dataSchema: ripioTradingFeeSchema.array(),
    });
    const buy = data.find((f) => f.side === "buy") ?? { maker: 0.25, taker: 0.5 };
    const sell = data.find((f) => f.side === "sell") ?? { maker: 0.25, taker: 0.5 };
    return {
      buyMakerPct: buy.maker,
      buyTakerPct: buy.taker,
      sellMakerPct: sell.maker,
      sellTakerPct: sell.taker,
    };
  }

  async getOpenOrders(pair?: string): Promise<OrderRecord[]> {
    const all: OrderRecord[] = [];
    let cursor: string | null | undefined = undefined;

    do {
      const qs = new URLSearchParams();
      if (pair) qs.set("pair", pair);
      qs.set("page_size", "100");
      if (cursor) qs.set("c", cursor);

      const page = await this.request({
        method: "GET",
        pathWithQuery: `/trade/orders/open?${qs.toString()}`,
        auth: true,
        dataSchema: ripioOpenOrdersPageSchema,
      });

      for (const o of page.orders) {
        all.push({
          externalId: o.external_id ?? o.id,
          exchangeId: o.id,
          mode: "live",
          pair: o.pair,
          side: o.side,
          type: o.type,
          price: o.price,
          amount: o.requested_amount,
          executedAmount: o.executed_amount,
          remainingAmount: o.remaining_amount,
          status: o.status as OrderStatus,
          gridLevelIndex: null,
          postOnly: true,
          createdAt: o.create_date ?? new Date().toISOString(),
          updatedAt: o.update_date ?? new Date().toISOString(),
        });
      }

      cursor = page.c;
    } while (cursor);

    return all;
  }

  async getOrderByExternalId(externalId: string): Promise<OrderRecord | null> {
    try {
      const o = await this.request({
        method: "GET",
        pathWithQuery: `/trade/orders/by-external-id/${encodeURIComponent(externalId)}`,
        auth: true,
        dataSchema: ripioOrderSchema,
      });
      return {
        externalId: o.external_id ?? externalId,
        exchangeId: o.id,
        mode: "live",
        pair: o.pair,
        side: o.side,
        type: o.type,
        price: o.price,
        amount: o.requested_amount,
        executedAmount: o.executed_amount,
        remainingAmount: o.remaining_amount,
        status: o.status,
        gridLevelIndex: null,
        postOnly: true,
        createdAt: o.create_date ?? new Date().toISOString(),
        updatedAt: o.update_date ?? new Date().toISOString(),
      };
    } catch (err) {
      if (err instanceof RipioApiError && (err.statusCode === 404 || err.errorCode === 40400)) {
        return null;
      }
      throw err;
    }
  }

  async createLimitOrder(input: CreateLimitOrderInput): Promise<OrderRecord> {
    const body = {
      external_id: input.externalId,
      pair: input.pair,
      side: input.side,
      type: "limit",
      amount: input.amount,
      price: input.price,
      post_only: input.postOnly ?? true,
    };

    try {
      const o = await this.request({
        method: "POST",
        pathWithQuery: "/trade/orders",
        auth: true,
        body,
        dataSchema: ripioOrderSchema,
        retryOn429: false,
      });

      return {
        externalId: o.external_id ?? input.externalId,
        exchangeId: o.id,
        mode: "live",
        pair: o.pair,
        side: o.side,
        type: "limit",
        price: input.price,
        amount: o.requested_amount || input.amount,
        executedAmount: o.executed_amount,
        remainingAmount: o.remaining_amount,
        status: o.status,
        gridLevelIndex: null,
        postOnly: input.postOnly ?? true,
        createdAt: o.create_date ?? new Date().toISOString(),
        updatedAt: o.update_date ?? new Date().toISOString(),
      };
    } catch (err) {
      // If network timed out, check by external_id before assuming failure
      if (!(err instanceof RipioApiError)) {
        const existing = await this.getOrderByExternalId(input.externalId).catch(() => null);
        if (existing) {
          this.logger.warn(
            { externalId: input.externalId, exchangeId: existing.exchangeId },
            "Recovered order via external_id after network error",
          );
          return existing;
        }
      }
      throw err;
    }
  }

  async cancelOrderById(orderId: string): Promise<void> {
    try {
      await this.request({
        method: "DELETE",
        pathWithQuery: "/trade/orders",
        auth: true,
        body: { id: orderId },
        dataSchema: ripioOrderSchema,
      });
    } catch (err) {
      if (
        err instanceof RipioApiError &&
        (err.errorCode === 40020 || err.errorCode === 40021)
      ) {
        // 40020 = already canceled, 40021 = already executed completely
        return;
      }
      throw err;
    }
  }

  async cancelBotOrdersOnly(pair: string, prefix: string): Promise<number> {
    const open = await this.getOpenOrders(pair);
    const botOrders = open.filter((o) => isBotExternalId(o.externalId, prefix));
    let canceled = 0;
    for (const o of botOrders) {
      if (o.exchangeId) {
        await this.cancelOrderById(o.exchangeId);
        canceled += 1;
      }
    }
    return canceled;
  }

  async createWsTicket(): Promise<string> {
    const data = await this.request({
      method: "POST",
      pathWithQuery: "/trade/ticket",
      auth: true,
      dataSchema: ripioWsTicketSchema,
    });
    return data.ticket;
  }
}
