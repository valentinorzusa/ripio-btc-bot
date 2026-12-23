import { ceilToTick, floorToTick } from "../domain/precision.js";
import type {
  DipRungConfig,
  DipRungState,
  MacroRegime,
  OrderRecord,
  PairRules,
  StrategyAction,
} from "../domain/types.js";
import type { Strategy, StrategyFillInput, StrategyTickContext } from "./strategy.js";

export interface DipLadderOptions {
  rungs: DipRungConfig[];
  maxCapitalUsdc: number;
  repriceThresholdPct: number;
  repriceCooldownMinutes: number;
  minEntryBelowBidPct: number;
  bearMinDropPct: number;
  makerFeePct: number;
}

export class DipLadderStrategy implements Strategy {
  readonly name = "DipLadderStrategy";
  private readonly opts: DipLadderOptions;

  constructor(options: DipLadderOptions) {
    this.opts = options;
  }

  getRungConfigs(): DipRungConfig[] {
    return this.opts.rungs;
  }

  getBearMinDropPct(): number {
    return this.opts.bearMinDropPct;
  }

  setBearMinDropPct(pct: number): void {
    this.opts.bearMinDropPct = pct;
  }

  isRungAllowedInRegime(
    rung: DipRungConfig,
    regime: MacroRegime,
    regimeFilterEnabled: boolean,
  ): boolean {
    if (!regimeFilterEnabled || regime === "BULL") {
      return true;
    }
    return rung.dropPct >= this.opts.bearMinDropPct;
  }

  computeRungTargetPrice(
    rung: DipRungConfig,
    rollingHigh: number,
    priceTick: number,
  ): number {
    return floorToTick(rollingHigh * (1 - rung.dropPct / 100), priceTick);
  }

  computeTakeProfitPrice(
    entryPrice: number,
    takeProfitPct: number,
    priceTick: number,
  ): number {
    return ceilToTick(entryPrice * (1 + takeProfitPct / 100), priceTick);
  }

  evaluateMarket(ctx: StrategyTickContext): StrategyAction[] {
    const actions: StrategyAction[] = [];
    const {
      nowMs,
      market,
      rollingHigh,
      regime,
      regimeFilterEnabled,
      pairRules,
      openOrders,
      rungStates,
    } = ctx;

    const stateByIndex = new Map<number, DipRungState>();
    for (const s of rungStates) {
      stateByIndex.set(s.rungIndex, s);
    }

    const openByExternalId = new Map<string, OrderRecord>();
    for (const o of openOrders) {
      openByExternalId.set(o.externalId, o);
    }

    const cooldownMs = this.opts.repriceCooldownMinutes * 60_000;
    const maxSafeBuyPrice = floorToTick(
      market.bid * (1 - this.opts.minEntryBelowBidPct / 100),
      pairRules.priceTick,
    );

    for (const rung of this.opts.rungs) {
      const state = stateByIndex.get(rung.index) ?? {
        rungIndex: rung.index,
        status: "IDLE",
        buyExternalId: null,
        tpExternalId: null,
        entryPrice: null,
        entryAmountBtc: null,
        entryQuoteCost: null,
        lastRepriceAtMs: 0,
        updatedAt: new Date(nowMs).toISOString(),
      };

      // Never touch TP_OPEN sell orders regardless of regime
      if (state.status === "TP_OPEN") {
        continue;
      }

      const allowedByRegime = this.isRungAllowedInRegime(rung, regime, regimeFilterEnabled);
      const existingBuy = state.buyExternalId ? openByExternalId.get(state.buyExternalId) : undefined;

      if (!allowedByRegime) {
        if (existingBuy) {
          actions.push({
            type: "cancel_order",
            externalId: existingBuy.externalId,
            rungIndex: rung.index,
            reason: `BEAR regime: cancel shallow buy rung (-${rung.dropPct}%)`,
          });
        }
        continue;
      }

      const targetPrice = this.computeRungTargetPrice(rung, rollingHigh, pairRules.priceTick);
      const allocatedUsdc = (this.opts.maxCapitalUsdc * rung.weightPct) / 100;
      const targetAmount = floorToTick(allocatedUsdc / targetPrice, pairRules.amountTick);

      if (targetAmount < pairRules.minAmount || targetPrice * targetAmount < pairRules.minValue) {
        continue;
      }

      if (existingBuy) {
        const priceDiffPct = (Math.abs(targetPrice - existingBuy.price) / existingBuy.price) * 100;
        const amountDiffPct =
          existingBuy.remainingAmount > 0
            ? (Math.abs(targetAmount - existingBuy.remainingAmount) /
                existingBuy.remainingAmount) *
              100
            : 100;
        const cooldownElapsed = nowMs - state.lastRepriceAtMs >= cooldownMs;
        if (
          (priceDiffPct >= this.opts.repriceThresholdPct || amountDiffPct >= 5) &&
          cooldownElapsed &&
          targetPrice <= maxSafeBuyPrice &&
          targetPrice < market.ask
        ) {
          const reason =
            amountDiffPct >= 5
              ? `Resize rung #${rung.index}: ${existingBuy.remainingAmount} -> ${targetAmount} BTC (budget update)`
              : `Reprice rung #${rung.index}: ${existingBuy.price} -> ${targetPrice} (${priceDiffPct.toFixed(2)}%)`;
          actions.push({
            type: "cancel_order",
            externalId: existingBuy.externalId,
            rungIndex: rung.index,
            reason,
          });
        }
        continue;
      }

      // IDLE (or no active buy order): place limit post_only buy only if strictly below bid
      if (targetPrice <= maxSafeBuyPrice && targetPrice < market.ask) {
        actions.push({
          type: "place_limit_buy",
          rungIndex: rung.index,
          price: targetPrice,
          amount: targetAmount,
          reason: `Dip rung #${rung.index} (-${rung.dropPct}% from ${rollingHigh.toFixed(2)})`,
        });
      }
    }

    // Deep drawdown alert if price drops >2% below deepest rung
    const deepestRung = this.opts.rungs[this.opts.rungs.length - 1];
    if (deepestRung) {
      const deepestTarget = this.computeRungTargetPrice(
        deepestRung,
        rollingHigh,
        pairRules.priceTick,
      );
      if (market.last < deepestTarget * 0.98) {
        actions.push({
          type: "alert",
          key: "deep_drawdown_below_ladder",
          level: "warn",
          message: `BTC (${market.last.toFixed(2)}) fell >2% below deepest rung (-${deepestRung.dropPct}% @ ${deepestTarget.toFixed(2)}). Holding TP orders; no loss-selling.`,
        });
      }
    }

    return actions;
  }

  onOrderFilled(
    input: StrategyFillInput,
    rungStates: DipRungState[],
  ): {
    actions: StrategyAction[];
    updatedRung?: DipRungState;
    realizedPnlUsdc?: number;
  } {
    const { order, executedAmount, avgPrice, fee, feeCurrency, pairRules, nowMs } = input;
    const rungIndex = order.gridLevelIndex;
    if (rungIndex === null) {
      return { actions: [] };
    }

    const rungConfig = this.opts.rungs.find((r) => r.index === rungIndex);
    if (!rungConfig) {
      return { actions: [] };
    }

    const existingState = rungStates.find((s) => s.rungIndex === rungIndex);
    const nowIso = new Date(nowMs).toISOString();

    if (order.side === "buy") {
      // Net BTC available to sell after buy fee
      const netBtc =
        feeCurrency === pairRules.base
          ? Math.max(0, executedAmount - fee)
          : executedAmount;
      const sellAmount = floorToTick(netBtc, pairRules.amountTick);
      const tpPrice = this.computeTakeProfitPrice(
        avgPrice,
        rungConfig.takeProfitPct,
        pairRules.priceTick,
      );
      const quoteCost =
        avgPrice * executedAmount + (feeCurrency === pairRules.quote ? fee : 0);

      const updatedRung: DipRungState = {
        rungIndex,
        status: "TP_OPEN",
        buyExternalId: null,
        tpExternalId: null, // populated once TP order is placed
        entryPrice: avgPrice,
        entryAmountBtc: sellAmount,
        entryQuoteCost: quoteCost,
        lastRepriceAtMs: existingState?.lastRepriceAtMs ?? 0,
        updatedAt: nowIso,
      };

      const actions: StrategyAction[] = [];
      if (sellAmount >= pairRules.minAmount && tpPrice * sellAmount >= pairRules.minValue) {
        actions.push({
          type: "place_limit_sell",
          rungIndex,
          price: tpPrice,
          amount: sellAmount,
          reason: `Take-Profit rung #${rungIndex} (+${rungConfig.takeProfitPct}% from ${avgPrice.toFixed(2)})`,
        });
      }

      return { actions, updatedRung };
    }

    // Sell (TP) filled -> realize PnL and reset rung to IDLE
    const grossUsdc = avgPrice * executedAmount;
    const netUsdc =
      feeCurrency === pairRules.quote
        ? grossUsdc - fee
        : grossUsdc * (1 - this.opts.makerFeePct / 100);
    const entryCost = existingState?.entryQuoteCost ?? grossUsdc;
    const realizedPnlUsdc = netUsdc - entryCost;

    const updatedRung: DipRungState = {
      rungIndex,
      status: "IDLE",
      buyExternalId: null,
      tpExternalId: null,
      entryPrice: null,
      entryAmountBtc: null,
      entryQuoteCost: null,
      lastRepriceAtMs: existingState?.lastRepriceAtMs ?? 0,
      updatedAt: nowIso,
    };

    return {
      actions: [],
      updatedRung,
      realizedPnlUsdc,
    };
  }
}
