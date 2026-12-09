import { isBotExternalId } from "../domain/precision.js";
import type {
  BalanceEntry,
  MarketSnapshot,
  OrderRecord,
  PublicTradeEvent,
  TradingFees,
} from "../domain/types.js";
import type { Logger } from "../logger.js";
import type { RipioWalletClient } from "../ripio/wallet-client.js";
import type { BotDatabase } from "../storage/database.js";
import type { ExecutionGateway, PlaceLimitOrderParams } from "./gateway.js";

export interface WalletFillNotification {
  order: OrderRecord;
  executedAmount: number;
  avgPrice: number;
  fee: number;
  feeCurrency: string;
  tradeId: string;
}

export class WalletLiveGateway implements ExecutionGateway {
  readonly mode = "live" as const;
  private readonly db: BotDatabase;
  private readonly wallet: RipioWalletClient;
  private readonly botPrefix: string;
  private readonly maxSlippagePct: number;
  private readonly logger: Logger;
  private onFill?: (notif: WalletFillNotification) => Promise<void> | void;
  private quoteCooldowns = new Map<string, number>();
  private cachedRawBalances: BalanceEntry[] | null = null;
  private balancesFetchedAtMs = 0;

  constructor(params: {
    liveTrading: boolean;
    db: BotDatabase;
    walletClient: RipioWalletClient;
    botIdPrefix: string;
    maxSlippagePct: number;
    logger: Logger;
  }) {
    if (params.liveTrading !== true) {
      throw new Error("WalletLiveGateway cannot be instantiated when LIVE_TRADING is not true");
    }
    this.db = params.db;
    this.wallet = params.walletClient;
    this.botPrefix = params.botIdPrefix;
    this.maxSlippagePct = params.maxSlippagePct;
    this.logger = params.logger;
  }

  setOnFill(handler: (notif: WalletFillNotification) => Promise<void> | void): void {
    this.onFill = handler;
  }

  async getBalances(): Promise<BalanceEntry[]> {
    const nowMs = Date.now();
    if (!this.cachedRawBalances || nowMs - this.balancesFetchedAtMs > 15_000) {
      this.cachedRawBalances = await this.wallet.getBalances();
      this.balancesFetchedAtMs = nowMs;
    }
    const raw = this.cachedRawBalances;
    const open = this.db.getOpenOrders("live");

    let reservedUsdc = 0;
    let reservedBtc = 0;
    for (const o of open) {
      if (o.side === "buy") {
        reservedUsdc += o.price * o.remainingAmount;
      } else {
        reservedBtc += o.remainingAmount;
      }
    }

    return raw.map((b) => {
      if (b.currency === "USDC") {
        const avail = Math.max(0, b.available - reservedUsdc);
        return { currency: "USDC", available: avail, locked: b.locked + reservedUsdc };
      }
      if (b.currency === "BTC") {
        const avail = Math.max(0, b.available - reservedBtc);
        return { currency: "BTC", available: avail, locked: b.locked + reservedBtc };
      }
      return b;
    });
  }

  async getOpenBotOrders(pair: string): Promise<OrderRecord[]> {
    return this.db
      .getOpenOrders("live", pair)
      .filter((o) => isBotExternalId(o.externalId, this.botPrefix));
  }

  async getOrderByExternalId(externalId: string): Promise<OrderRecord | null> {
    return this.db.getOrderByExternalId(externalId);
  }

  async getFees(): Promise<TradingFees> {
    // Ripio Wallet bakes ~0.8% spread per side (~1.6% round-trip) into swap quotes
    return {
      buyMakerPct: 0.8,
      buyTakerPct: 0.8,
      sellMakerPct: 0.8,
      sellTakerPct: 0.8,
    };
  }

  async placeLimitOrder(params: PlaceLimitOrderParams): Promise<OrderRecord> {
    const balances = await this.getBalances();
    if (params.side === "buy") {
      const usdc = balances.find((b) => b.currency === "USDC")?.available ?? 0;
      const needed = params.price * params.amount;
      if (usdc + 1e-6 < needed) {
        throw new Error(
          `Insufficient Ripio Wallet USDC: need ${needed.toFixed(2)}, available ${usdc.toFixed(2)}`,
        );
      }
    } else {
      const btc = balances.find((b) => b.currency === "BTC")?.available ?? 0;
      if (btc + 1e-10 < params.amount) {
        throw new Error(
          `Insufficient Ripio Wallet BTC: need ${params.amount}, available ${btc}`,
        );
      }
    }

    const now = new Date().toISOString();
    const order: OrderRecord = {
      externalId: params.externalId,
      exchangeId: null,
      mode: "live",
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
    this.db.upsertOrder(order);
    return order;
  }

  async cancelBotOrder(order: OrderRecord): Promise<void> {
    if (!isBotExternalId(order.externalId, this.botPrefix)) {
      throw new Error(`Refusing to cancel non-bot order: ${order.externalId}`);
    }
    const stored = this.db.getOrderByExternalId(order.externalId);
    if (!stored || stored.status !== "open") return;
    this.db.upsertOrder({
      ...stored,
      status: "canceled",
      updatedAt: new Date().toISOString(),
    });
  }

  async cancelAllBotOrders(pair: string): Promise<number> {
    const open = await this.getOpenBotOrders(pair);
    for (const o of open) {
      await this.cancelBotOrder(o);
    }
    return open.length;
  }

  async processMarketTick(snapshot: MarketSnapshot): Promise<void> {
    const open = await this.getOpenBotOrders(snapshot.pair);
    for (const order of open) {
      if (order.side === "buy" && snapshot.ask > 0 && snapshot.ask <= order.price) {
        await this.tryExecuteTrigger(order);
      } else if (order.side === "sell" && snapshot.bid > 0 && snapshot.bid >= order.price) {
        await this.tryExecuteTrigger(order);
      }
    }
  }

  async processPublicTrade(trade: PublicTradeEvent): Promise<void> {
    const open = await this.getOpenBotOrders(trade.pair);
    for (const order of open) {
      if (order.side === "buy" && trade.price <= order.price) {
        await this.tryExecuteTrigger(order);
      } else if (order.side === "sell" && trade.price >= order.price) {
        await this.tryExecuteTrigger(order);
      }
    }
  }

  private async tryExecuteTrigger(order: OrderRecord): Promise<void> {
    const nowMs = Date.now();
    const lastAttempt = this.quoteCooldowns.get(order.externalId) ?? 0;
    if (nowMs - lastAttempt < 30_000) {
      return;
    }
    this.quoteCooldowns.set(order.externalId, nowMs);

    const [base = "BTC", quote = "USDC"] = order.pair.split("_");

    try {
      if (order.side === "buy") {
        const spendQuote = (order.price * order.remainingAmount).toFixed(2);
        const q = await this.wallet.createSwapQuote({
          fromCurrency: quote,
          toCurrency: base,
          amountCurrency: quote,
          amount: spendQuote,
        });
        const effectivePrice = q.amountTo > 0 ? q.amountFrom / q.amountTo : Infinity;
        const maxAllowed = order.price * (1 + this.maxSlippagePct / 100);
        if (effectivePrice > maxAllowed) {
          this.logger.info(
            { externalId: order.externalId, effectivePrice, maxAllowed },
            "Wallet buy quote exceeded max slippage; skipping",
          );
          return;
        }

        const tx = await this.wallet.executeSwap(q.uuid);
        this.cachedRawBalances = null;
        const updated: OrderRecord = {
          ...order,
          exchangeId: tx.id,
          price: effectivePrice,
          amount: q.amountTo,
          executedAmount: q.amountTo,
          remainingAmount: 0,
          status: "executed_completely",
          updatedAt: new Date().toISOString(),
        };
        this.db.upsertOrder(updated);

        if (this.onFill) {
          await this.onFill({
            order: updated,
            executedAmount: q.amountTo,
            avgPrice: effectivePrice,
            fee: 0,
            feeCurrency: quote,
            tradeId: `wallet-${tx.id}`,
          });
        }
        return;
      }

      // SELL (Take-Profit): enforce no-loss guard against rung entryQuoteCost
      const sellBase = order.remainingAmount.toFixed(8);
      const q = await this.wallet.createSwapQuote({
        fromCurrency: base,
        toCurrency: quote,
        amountCurrency: base,
        amount: sellBase,
      });
      const effectivePrice = q.amountFrom > 0 ? q.amountTo / q.amountFrom : 0;
      const minAcceptablePrice = order.price * 0.998;

      const rungState =
        order.gridLevelIndex !== null
          ? this.db.getRungStates("live").find((r) => r.rungIndex === order.gridLevelIndex)
          : undefined;
      const entryCost = rungState?.entryQuoteCost ?? 0;

      if (effectivePrice < minAcceptablePrice || (entryCost > 0 && q.amountTo <= entryCost)) {
        this.logger.info(
          {
            externalId: order.externalId,
            effectivePrice,
            minAcceptablePrice,
            quoteOut: q.amountTo,
            entryCost,
          },
          "Wallet TP quote below target or entry cost; holding without loss-selling",
        );
        return;
      }

      const tx = await this.wallet.executeSwap(q.uuid);
      const updated: OrderRecord = {
        ...order,
        exchangeId: tx.id,
        price: effectivePrice,
        executedAmount: q.amountFrom,
        remainingAmount: 0,
        status: "executed_completely",
        updatedAt: new Date().toISOString(),
      };
      this.db.upsertOrder(updated);

      if (this.onFill) {
        await this.onFill({
          order: updated,
          executedAmount: q.amountFrom,
          avgPrice: effectivePrice,
          fee: 0,
          feeCurrency: quote,
          tradeId: `wallet-${tx.id}`,
        });
      }
    } catch (err) {
      this.logger.warn(
        { externalId: order.externalId, err: err instanceof Error ? err.message : String(err) },
        "Wallet swap trigger failed",
      );
    }
  }
}
