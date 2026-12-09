import { z } from "zod";
import type { BalanceEntry } from "../domain/types.js";
import type { Logger } from "../logger.js";
import { buildRipioHeaders } from "./auth.js";
import { RateLimiter, RateLimitError, withRateLimitRetry } from "./rate-limiter.js";
import { RipioApiError } from "./rest-client.js";
import { ripioEnvelopeSchema } from "./types.js";

export interface WalletAccount {
  id: number;
  country: string;
  currency: string;
  validationLevel: number;
}

export interface WalletRate {
  ticker: string;
  buyRate: number;
  sellRate: number;
  variation: number;
}

export interface WalletSwapQuote {
  uuid: string;
  fromCurrency: string;
  toCurrency: string;
  rate: number;
  invertedRate: number;
  amountFrom: number;
  amountTo: number;
  amountUsd: number;
  expiresAt: string;
  expiresInSec: number;
}

export interface WalletSwapTransaction {
  id: string;
  status: string;
  fromCurrency: string;
  toCurrency: string;
}

const walletAccountSchema = z.object({
  id: z.coerce.number(),
  country: z.string(),
  currency: z.string(),
  validation_level: z.coerce.number().optional().default(0),
});

const walletBalanceDataSchema = z.object({
  wallet: z.array(
    z.object({
      currency: z.string(),
      amount: z.coerce.number(),
      locked_amount: z.coerce.number().optional().default(0),
    }),
  ),
});

const walletRateSchema = z.object({
  ticker: z.string(),
  buy_rate: z.coerce.number(),
  sell_rate: z.coerce.number(),
  variation: z.coerce.number().optional().default(0),
});

const walletQuoteSchema = z.object({
  uuid: z.string(),
  from_currency: z.string(),
  to_currency: z.string(),
  rate: z.coerce.number(),
  inverted_rate: z.coerce.number(),
  amount_from: z.coerce.number(),
  amount_to: z.coerce.number(),
  amount_usd: z.coerce.number(),
  expires_at: z.string(),
  expires_in: z.coerce.number().optional().default(30),
});

const walletTxSchema = z.object({
  id: z.union([z.number(), z.string()]),
  status: z.string(),
  from_currency: z.string().optional().default(""),
  to_currency: z.string().optional().default(""),
});

export class RipioWalletClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly limiter: RateLimiter;
  private readonly logger: Logger;
  private readonly fetchFn: typeof fetch;
  private clockOffsetMs = 0;

  constructor(options: {
    baseUrl: string;
    apiKey: string;
    apiSecret: string;
    rateLimitRps: number;
    logger: Logger;
    fetchFn?: typeof fetch;
  }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.apiSecret = options.apiSecret;
    this.limiter = new RateLimiter(options.rateLimitRps);
    this.logger = options.logger;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  setClockOffsetMs(offsetMs: number): void {
    this.clockOffsetMs = offsetMs;
  }

  private async request<T>(params: {
    method: "GET" | "POST";
    pathWithQuery: string;
    body?: unknown;
    dataSchema: z.ZodType<T>;
    retryOn429?: boolean;
  }): Promise<T> {
    const exec = async (): Promise<T> => {
      if (!this.apiKey || !this.apiSecret) {
        throw new Error("Ripio API credentials are required for Wallet requests");
      }
      const url = `${this.baseUrl}${params.pathWithQuery}`;
      const timestampMs = Date.now() + this.clockOffsetMs;

      const built = buildRipioHeaders({
        apiKey: this.apiKey,
        secret: this.apiSecret,
        method: params.method,
        pathWithQuery: params.pathWithQuery,
        body: params.body,
        timestampMs,
      });

      const init: RequestInit = {
        method: params.method,
        headers: built.headers,
        signal: AbortSignal.timeout(12_000),
      };
      if (params.body !== undefined && params.method !== "GET") {
        init.body = built.bodyString;
      }

      const response = await this.fetchFn(url, init);
      const text = await response.text();

      if (response.status === 429) {
        const retryAfter = response.headers.get("retry-after");
        const retryAfterMs = retryAfter ? Number(retryAfter) * 1000 : null;
        throw new RateLimitError("Ripio Wallet rate limit reached (429)", 429, retryAfterMs);
      }

      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        throw new RipioApiError(
          `Non-JSON response from Ripio Wallet (${response.status}): ${text.slice(0, 200)}`,
          response.status,
        );
      }

      const envelope = ripioEnvelopeSchema(params.dataSchema).safeParse(json);
      if (!envelope.success) {
        const fallbackErr = json as { code?: string | number; message?: string; error_code?: string | number };
        if (!response.ok) {
          throw new RipioApiError(
            fallbackErr.message ?? `Ripio Wallet HTTP ${response.status}`,
            response.status,
            fallbackErr.code ?? fallbackErr.error_code ?? null,
          );
        }
        throw new RipioApiError(
          `Invalid Ripio Wallet schema on ${params.pathWithQuery}: ${envelope.error.message}`,
          response.status,
        );
      }

      if (!response.ok || envelope.data.data === null || envelope.data.error_code) {
        throw new RipioApiError(
          envelope.data.message ?? `Ripio Wallet error on ${params.pathWithQuery}`,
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

  async getAccount(): Promise<WalletAccount> {
    const d = await this.request({
      method: "GET",
      pathWithQuery: "/wallet/account/",
      dataSchema: walletAccountSchema,
    });
    return {
      id: d.id,
      country: d.country,
      currency: d.currency,
      validationLevel: d.validation_level,
    };
  }

  async getBalances(): Promise<BalanceEntry[]> {
    const d = await this.request({
      method: "GET",
      pathWithQuery: "/wallet/balance/",
      dataSchema: walletBalanceDataSchema,
    });
    return d.wallet.map((w) => ({
      currency: w.currency,
      available: w.amount,
      locked: w.locked_amount,
    }));
  }

  async getRates(): Promise<WalletRate[]> {
    const d = await this.request({
      method: "GET",
      pathWithQuery: "/wallet/rates/",
      dataSchema: walletRateSchema.array(),
    });
    return d.map((r) => ({
      ticker: r.ticker,
      buyRate: r.buy_rate,
      sellRate: r.sell_rate,
      variation: r.variation,
    }));
  }

  async createSwapQuote(params: {
    fromCurrency: string;
    toCurrency: string;
    amountCurrency: string;
    amount: string;
  }): Promise<WalletSwapQuote> {
    const d = await this.request({
      method: "POST",
      pathWithQuery: "/wallet/transactions/quotes/",
      body: {
        from_currency: params.fromCurrency,
        to_currency: params.toCurrency,
        amount_currency: params.amountCurrency,
        amount: params.amount,
        gateway: "balance",
      },
      dataSchema: walletQuoteSchema,
      retryOn429: false,
    });
    return {
      uuid: d.uuid,
      fromCurrency: d.from_currency,
      toCurrency: d.to_currency,
      rate: d.rate,
      invertedRate: d.inverted_rate,
      amountFrom: d.amount_from,
      amountTo: d.amount_to,
      amountUsd: d.amount_usd,
      expiresAt: d.expires_at,
      expiresInSec: d.expires_in,
    };
  }

  async executeSwap(promiseJwt: string): Promise<WalletSwapTransaction> {
    const d = await this.request({
      method: "POST",
      pathWithQuery: "/wallet/transactions/swap/",
      body: { promise: promiseJwt },
      dataSchema: walletTxSchema,
      retryOn429: false,
    });
    this.logger.info(
      { txId: d.id, status: d.status, from: d.from_currency, to: d.to_currency },
      "Ripio Wallet swap executed",
    );
    return {
      id: String(d.id),
      status: d.status,
      fromCurrency: d.from_currency,
      toCurrency: d.to_currency,
    };
  }

  async getTransactionById(id: number | string): Promise<WalletSwapTransaction> {
    const d = await this.request({
      method: "GET",
      pathWithQuery: `/wallet/transactions/${encodeURIComponent(String(id))}/`,
      dataSchema: walletTxSchema,
    });
    return {
      id: String(d.id),
      status: d.status,
      fromCurrency: d.from_currency,
      toCurrency: d.to_currency,
    };
  }
}
