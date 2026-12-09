import { EventEmitter } from "node:events";
import WebSocket from "ws";
import type { MarketSnapshot, OrderStatus, PublicTradeEvent } from "../domain/types.js";
import type { Logger } from "../logger.js";
import type { RipioRestClient } from "./rest-client.js";
import {
  ripioOrderBookL2Schema,
  ripioTickerSchema,
  ripioWsMessageSchema,
  ripioWsOrderStatusBodySchema,
  ripioWsTradeBodySchema,
  ripioWsUserTradeBodySchema,
} from "./types.js";

export interface WsOrderStatusEvent {
  exchangeId: string;
  externalId: string | null;
  pair: string;
  side: "buy" | "sell";
  status: OrderStatus;
  price: number;
  amount: number;
  executedAmount: number;
  remainingAmount: number;
  avgPrice: number;
}

export interface WsUserTradeEvent {
  tradeId: string;
  pair: string;
  side: "buy" | "sell";
  price: number;
  amount: number;
  quoteValue: number;
  fee: number;
  feeCurrency: string;
  exchangeOrderId: string | null;
  timestampMs: number;
}

export interface RipioWsClientOptions {
  wsUrl: string;
  pair: string;
  subscribePrivate: boolean;
  restClient: RipioRestClient;
  logger: Logger;
}

export class RipioWsClient extends EventEmitter {
  private readonly wsUrl: string;
  private readonly pair: string;
  private readonly subscribePrivate: boolean;
  private readonly restClient: RipioRestClient;
  private readonly logger: Logger;

  private ws: WebSocket | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private lastMessageAtMs = 0;
  private reconnectAttempt = 0;
  private stopped = false;
  private hasConnectedOnce = false;

  constructor(options: RipioWsClientOptions) {
    super();
    this.wsUrl = options.wsUrl;
    this.pair = options.pair;
    this.subscribePrivate = options.subscribePrivate;
    this.restClient = options.restClient;
    this.logger = options.logger;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    if (this.ws) {
      this.ws.removeAllListeners();
      this.ws.terminate();
      this.ws = null;
    }
  }

  private clearTimers(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.pingTimer = null;
    this.watchdogTimer = null;
    this.reconnectTimer = null;
  }

  private connect(): void {
    if (this.stopped) return;

    this.logger.info({ wsUrl: this.wsUrl, pair: this.pair }, "Connecting to Ripio WebSocket");
    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;

    ws.on("open", () => {
      void this.onOpen(ws);
    });

    ws.on("message", (raw) => {
      this.lastMessageAtMs = Date.now();
      this.handleRawMessage(raw.toString());
    });

    ws.on("close", (code, reason) => {
      this.clearTimers();
      this.emit("disconnected", { code, reason: reason.toString() });
      if (!this.stopped) {
        this.scheduleReconnect();
      }
    });

    ws.on("error", (err) => {
      this.logger.warn({ err: err.message }, "Ripio WebSocket error");
      this.emit("error", err);
    });
  }

  private async onOpen(ws: WebSocket): Promise<void> {
    this.lastMessageAtMs = Date.now();
    this.reconnectAttempt = 0;

    ws.send(
      JSON.stringify({
        method: "subscribe",
        topics: [
          `ticker@${this.pair}`,
          `orderbook/level_2@${this.pair}`,
          `trade@${this.pair}`,
        ],
      }),
    );

    if (this.subscribePrivate) {
      try {
        const ticket = await this.restClient.createWsTicket();
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              method: "subscribe",
              topics: ["order_status", "balance", "user_trades"],
              ticket,
            }),
          );
        }
      } catch (err) {
        this.logger.error({ err }, "Failed to subscribe to private Ripio WS topics");
      }
    }

    this.pingTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ method: "ping" }));
      }
    }, 25_000);

    this.watchdogTimer = setInterval(() => {
      if (Date.now() - this.lastMessageAtMs > 65_000) {
        this.logger.warn("Ripio WebSocket silent > 65s, terminating to reconnect");
        this.ws?.terminate();
      }
    }, 15_000);

    if (this.hasConnectedOnce) {
      this.emit("reconnected");
    } else {
      this.hasConnectedOnce = true;
      this.emit("connected");
    }
  }

  private scheduleReconnect(): void {
    const base = Math.min(30_000, 1000 * 2 ** this.reconnectAttempt);
    const jitter = Math.floor(Math.random() * 500);
    const delayMs = base + jitter;
    this.reconnectAttempt += 1;
    this.logger.info({ delayMs, attempt: this.reconnectAttempt }, "Scheduling WS reconnect");
    this.reconnectTimer = setTimeout(() => {
      this.connect();
    }, delayMs);
  }

  private handleRawMessage(raw: string): void {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      return;
    }

    const msg = ripioWsMessageSchema.safeParse(parsedJson);
    if (!msg.success) return;

    // Welcome messages have id === -1; ignore cleanly
    if (msg.data.id === -1) return;

    const { topic, body, timestamp } = msg.data;
    const ts = timestamp ?? Date.now();

    if (topic === `ticker@${this.pair}`) {
      const t = ripioTickerSchema.safeParse(body);
      if (t.success) {
        const snapshot: MarketSnapshot = {
          pair: t.data.pair,
          bid: t.data.bid,
          ask: t.data.ask,
          last: t.data.last,
          high24h: t.data.high,
          low24h: t.data.low,
          timestampMs: ts,
        };
        this.emit("ticker", snapshot);
      }
      return;
    }

    if (topic === `orderbook/level_2@${this.pair}`) {
      const ob = ripioOrderBookL2Schema.safeParse(body);
      if (ob.success) {
        const bestAsk = ob.data.asks[0]?.price;
        const bestBid = ob.data.bids[0]?.price;
        if (bestAsk !== undefined && bestBid !== undefined) {
          this.emit("orderbook", { pair: this.pair, bid: bestBid, ask: bestAsk, timestampMs: ts });
        }
      }
      return;
    }

    if (topic === `trade@${this.pair}`) {
      const tr = ripioWsTradeBodySchema.safeParse(body);
      if (tr.success) {
        const tradeEvent: PublicTradeEvent = {
          id: tr.data.id,
          pair: tr.data.pair,
          price: tr.data.price,
          amount: tr.data.amount,
          takerSide: tr.data.taker_side,
          timestampMs: tr.data.timestamp ?? ts,
        };
        this.emit("trade", tradeEvent);
      }
      return;
    }

    if (topic === "order_status") {
      const os = ripioWsOrderStatusBodySchema.safeParse(body);
      if (os.success) {
        const evt: WsOrderStatusEvent = {
          exchangeId: os.data.id,
          externalId: os.data.external_id ?? null,
          pair: os.data.pair,
          side: os.data.side,
          status: os.data.status,
          price: os.data.price,
          amount: os.data.amount,
          executedAmount: os.data.executed_amount,
          remainingAmount: os.data.remaining_amount,
          avgPrice: os.data.average_execution_price,
        };
        this.emit("orderStatus", evt);
      }
      return;
    }

    if (topic === "user_trades") {
      const ut = ripioWsUserTradeBodySchema.safeParse(body);
      if (ut.success) {
        const t = ut.data.trade;
        const evt: WsUserTradeEvent = {
          tradeId: t.id,
          pair: t.pair_code,
          side: t.side,
          price: t.price,
          amount: t.amount,
          quoteValue: t.total_value,
          fee: t.fee,
          feeCurrency: t.fee_currency,
          exchangeOrderId: t.your_order_id ?? null,
          timestampMs: t.timestamp ?? ts,
        };
        this.emit("userTrade", evt);
      }
    }
  }
}
