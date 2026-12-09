import { randomUUID } from "node:crypto";
import { isBotExternalId } from "../domain/precision.js";
import type {
  BalanceEntry,
  FillRecord,
  MarketSnapshot,
  OrderRecord,
  PublicTradeEvent,
  TradingFees,
} from "../domain/types.js";
import type { BotDatabase } from "../storage/database.js";
import type { ExecutionGateway, PlaceLimitOrderParams } from "./gateway.js";

export interface PaperFillNotification {
  order: OrderRecord;
  fill: FillRecord;
}

export class PaperGateway implements ExecutionGateway {
  readonly mode = "paper" as const;
  private readonly db: BotDatabase;
  private readonly botPrefix: string;
  private readonly makerFeePct: number;
  private latestMarket: MarketSnapshot | null = null;
  private onFill?: (notification: PaperFillNotification) => void;

  constructor(params: {
    db: BotDatabase;
    botIdPrefix: string;
    initialUsdc: number;
    initialBtc: number;
    makerFeePct: number;
    onFill?: (notification: PaperFillNotification) => void;
  }) {
    this.db = params.db;
    this.botPrefix = params.botIdPrefix;
    this.makerFeePct = params.makerFeePct;
    if (params.onFill) {
      this.onFill = params.onFill;
    }
    this.db.initPaperBalancesIfEmpty(params.initialUsdc, params.initialBtc);
  }

  setOnFill(handler: (notification: PaperFillNotification) => void): void {
    this.onFill = handler;
  }

  updateMarket(snapshot: MarketSnapshot): void {
    this.latestMarket = snapshot;
  }

  async getBalances(): Promise<BalanceEntry[]> {
    return this.db.getPaperBalances();
  }

  async getOpenBotOrders(pair: string): Promise<OrderRecord[]> {
    return this.db
      .getOpenOrders("paper", pair)
      .filter((o) => isBotExternalId(o.externalId, this.botPrefix));
  }

  async getOrderByExternalId(externalId: string): Promise<OrderRecord | null> {
    return this.db.getOrderByExternalId(externalId);
  }

  async getFees(): Promise<TradingFees> {
    return {
      buyMakerPct: this.makerFeePct,
      buyTakerPct: this.makerFeePct * 2,
      sellMakerPct: this.makerFeePct,
      sellTakerPct: this.makerFeePct * 2,
    };
  }

  async placeLimitOrder(params: PlaceLimitOrderParams): Promise<OrderRecord> {
    if (params.postOnly && this.latestMarket) {
      if (params.side === "buy" && params.price >= this.latestMarket.ask) {
        throw new Error(
          `Paper post_only buy rejected: price ${params.price} >= ask ${this.latestMarket.ask}`,
        );
      }
      if (params.side === "sell" && params.price <= this.latestMarket.bid) {
        throw new Error(
          `Paper post_only sell rejected: price ${params.price} <= bid ${this.latestMarket.bid}`,
        );
      }
    }

    const now = new Date().toISOString();
    const order: OrderRecord = {
      externalId: params.externalId,
      exchangeId: `paper-${randomUUID().slice(0, 12)}`,
      mode: "paper",
      pair: params.pair,
      side: params.side,
      type: "limit",
      price: params.price,
      amount: params.amount,
      executedAmount: 0,
      remainingAmount: params.amount,
      status: "open",
      gridLevelIndex: params.rungIndex,
      postOnly: params.postOnly,
      createdAt: now,
      updatedAt: now,
    };

    this.db.withTransaction(() => {
      const balances = this.db.getPaperBalances();
      const usdc = balances.find((b) => b.currency === "USDC") ?? {
        currency: "USDC",
        available: 0,
        locked: 0,
      };
      const btc = balances.find((b) => b.currency === "BTC") ?? {
        currency: "BTC",
        available: 0,
        locked: 0,
      };

      if (params.side === "buy") {
        const needed = params.price * params.amount;
        if (usdc.available + 1e-8 < needed) {
          throw new Error(
            `Insufficient paper USDC: need ${needed.toFixed(2)}, available ${usdc.available.toFixed(2)}`,
          );
        }
        this.db.setPaperBalance("USDC", usdc.available - needed, usdc.locked + needed);
      } else {
        if (btc.available + 1e-10 < params.amount) {
          throw new Error(
            `Insufficient paper BTC: need ${params.amount}, available ${btc.available}`,
          );
        }
        this.db.setPaperBalance("BTC", btc.available - params.amount, btc.locked + params.amount);
      }

      this.db.upsertOrder(order);
    });

    return order;
  }

  async cancelBotOrder(order: OrderRecord): Promise<void> {
    if (!isBotExternalId(order.externalId, this.botPrefix)) {
      throw new Error(`Refusing to cancel non-bot order: ${order.externalId}`);
    }

    this.db.withTransaction(() => {
      const stored = this.db.getOrderByExternalId(order.externalId);
      if (!stored || stored.status === "canceled" || stored.status === "executed_completely") {
        return;
      }

      const balances = this.db.getPaperBalances();
      if (stored.side === "buy") {
        const usdc = balances.find((b) => b.currency === "USDC");
        if (usdc) {
          const release = stored.price * stored.remainingAmount;
          this.db.setPaperBalance("USDC", usdc.available + release, usdc.locked - release);
        }
      } else {
        const btc = balances.find((b) => b.currency === "BTC");
        if (btc) {
          const release = stored.remainingAmount;
          this.db.setPaperBalance("BTC", btc.available + release, btc.locked - release);
        }
      }

      this.db.upsertOrder({
        ...stored,
        status: "canceled",
        updatedAt: new Date().toISOString(),
      });
    });
  }

  async cancelAllBotOrders(pair: string): Promise<number> {
    const open = await this.getOpenBotOrders(pair);
    for (const o of open) {
      await this.cancelBotOrder(o);
    }
    return open.length;
  }

  /**
   * Conservative fill simulation: fills buy only when market ask strictly crosses below order price,
   * and fills sell only when market bid strictly crosses above order price.
   */
  processMarketTick(snapshot: MarketSnapshot): PaperFillNotification[] {
    this.latestMarket = snapshot;
    const open = this.db.getOpenOrders("paper", snapshot.pair);
    const notifications: PaperFillNotification[] = [];

    for (const order of open) {
      if (order.side === "buy" && snapshot.ask > 0 && snapshot.ask < order.price) {
        const notif = this.executeFill(order);
        if (notif) notifications.push(notif);
      } else if (order.side === "sell" && snapshot.bid > 0 && snapshot.bid > order.price) {
        const notif = this.executeFill(order);
        if (notif) notifications.push(notif);
      }
    }

    return notifications;
  }

  /**
   * Conservative fill simulation on real public trades.
   */
  processPublicTrade(trade: PublicTradeEvent): PaperFillNotification[] {
    const open = this.db.getOpenOrders("paper", trade.pair);
    const notifications: PaperFillNotification[] = [];

    for (const order of open) {
      const buyCross =
        order.side === "buy" &&
        (trade.price < order.price || (trade.price <= order.price && trade.takerSide === "sell"));
      const sellCross =
        order.side === "sell" &&
        (trade.price > order.price || (trade.price >= order.price && trade.takerSide === "buy"));

      if (buyCross || sellCross) {
        const notif = this.executeFill(order);
        if (notif) notifications.push(notif);
      }
    }

    return notifications;
  }

  private executeFill(order: OrderRecord): PaperFillNotification | null {
    let result: PaperFillNotification | null = null;

    this.db.withTransaction(() => {
      const fresh = this.db.getOrderByExternalId(order.externalId);
      if (!fresh || fresh.status !== "open") return;

      const now = new Date().toISOString();
      const feeRate = this.makerFeePct / 100;
      const quoteValue = fresh.price * fresh.remainingAmount;
      const balances = this.db.getPaperBalances();
      const usdc = balances.find((b) => b.currency === "USDC") ?? {
        currency: "USDC",
        available: 0,
        locked: 0,
      };
      const btc = balances.find((b) => b.currency === "BTC") ?? {
        currency: "BTC",
        available: 0,
        locked: 0,
      };

      let fee = 0;
      let feeCurrency = "USDC";

      if (fresh.side === "buy") {
        fee = fresh.remainingAmount * feeRate;
        feeCurrency = "BTC";
        const netBtc = fresh.remainingAmount - fee;
        this.db.setPaperBalance("USDC", usdc.available, usdc.locked - quoteValue);
        this.db.setPaperBalance("BTC", btc.available + netBtc, btc.locked);
      } else {
        fee = quoteValue * feeRate;
        feeCurrency = "USDC";
        const netUsdc = quoteValue - fee;
        this.db.setPaperBalance("BTC", btc.available, btc.locked - fresh.remainingAmount);
        this.db.setPaperBalance("USDC", usdc.available + netUsdc, usdc.locked);
      }

      const updatedOrder: OrderRecord = {
        ...fresh,
        executedAmount: fresh.amount,
        remainingAmount: 0,
        status: "executed_completely",
        updatedAt: now,
      };
      this.db.upsertOrder(updatedOrder);

      const fill: FillRecord = {
        id: `pfill-${randomUUID().slice(0, 12)}`,
        exchangeTradeId: null,
        externalId: fresh.externalId,
        exchangeOrderId: fresh.exchangeId,
        mode: "paper",
        pair: fresh.pair,
        side: fresh.side,
        price: fresh.price,
        amount: fresh.remainingAmount,
        quoteValue,
        fee,
        feeCurrency,
        realizedPnlUsdc: null,
        executedAt: now,
      };
      this.db.insertFill(fill);
      result = { order: updatedOrder, fill };
    });

    if (result && this.onFill) {
      this.onFill(result);
    }
    return result;
  }
}
