import type {
  DipRungConfig,
  DipRungState,
  OrderRecord,
  PairRules,
  TradingFees,
} from "../domain/types.js";

export const MANUAL_LOT_RUNG_INDEX = 99;

export interface RiskCheckResult {
  allowed: boolean;
  reason?: string;
}

export interface RiskContext {
  maxCapitalUsdc: number;
  maxOpenOrders: number;
  maxDailyLossPct: number;
  pairRules: PairRules;
  openOrders: OrderRecord[];
  rungStates: DipRungState[];
  availableUsdc: number;
}

export class RiskManager {
  validateStartup(
    rungs: DipRungConfig[],
    pairRules: PairRules,
    fees: TradingFees,
    maxCapitalUsdc: number,
  ): void {
    if (!pairRules.enabled) {
      throw new Error(`Pair ${pairRules.symbol} is currently disabled on Ripio Trade`);
    }

    const roundTripMakerPct = fees.buyMakerPct + fees.sellMakerPct;
    const minRequiredTpPct = roundTripMakerPct * 1.5;

    for (const rung of rungs) {
      if (rung.takeProfitPct <= minRequiredTpPct) {
        throw new Error(
          `Rung #${rung.index} takeProfitPct (${rung.takeProfitPct}%) is too small vs round-trip maker fees (${roundTripMakerPct.toFixed(2)}%). Minimum required: > ${minRequiredTpPct.toFixed(2)}%`,
        );
      }

      const allocatedUsdc = (maxCapitalUsdc * rung.weightPct) / 100;
      if (allocatedUsdc < pairRules.minValue) {
        throw new Error(
          `Rung #${rung.index} allocated budget (${allocatedUsdc.toFixed(2)} USDC) is below Ripio minValue (${pairRules.minValue} USDC)`,
        );
      }
    }
  }

  canPlaceBuy(price: number, amount: number, ctx: RiskContext): RiskCheckResult {
    if (price <= 0 || amount <= 0) {
      return { allowed: false, reason: "Invalid non-positive price or amount" };
    }
    if (amount < ctx.pairRules.minAmount) {
      return {
        allowed: false,
        reason: `Order amount ${amount} < minAmount ${ctx.pairRules.minAmount}`,
      };
    }
    const quoteValue = price * amount;
    if (quoteValue < ctx.pairRules.minValue) {
      return {
        allowed: false,
        reason: `Order value ${quoteValue.toFixed(4)} < minValue ${ctx.pairRules.minValue}`,
      };
    }
    if (ctx.openOrders.length >= ctx.maxOpenOrders) {
      return {
        allowed: false,
        reason: `Open orders (${ctx.openOrders.length}) reached MAX_OPEN_ORDERS (${ctx.maxOpenOrders})`,
      };
    }
    if (ctx.availableUsdc + 1e-8 < quoteValue) {
      return {
        allowed: false,
        reason: `Insufficient available USDC (${ctx.availableUsdc.toFixed(2)} < ${quoteValue.toFixed(2)})`,
      };
    }

    const lockedBuyUsdc = ctx.openOrders
      .filter((o) => o.side === "buy")
      .reduce((sum, o) => sum + o.price * o.remainingAmount, 0);

    const openLotsCostBasis = ctx.rungStates
      .filter((r) => r.status === "TP_OPEN" && r.rungIndex !== MANUAL_LOT_RUNG_INDEX)
      .reduce((sum, r) => sum + (r.entryQuoteCost ?? 0), 0);

    const projectedExposure = lockedBuyUsdc + openLotsCostBasis + quoteValue;
    if (projectedExposure > ctx.maxCapitalUsdc * 1.005) {
      return {
        allowed: false,
        reason: `Budget cap exceeded: projected ${projectedExposure.toFixed(2)} > MAX_CAPITAL_USDC ${ctx.maxCapitalUsdc}`,
      };
    }

    return { allowed: true };
  }

  evaluateDailyKillSwitch(params: {
    currentEquityUsdc: number;
    dayStartEquityUsdc: number;
    maxDailyLossPct: number;
  }): { triggered: boolean; drawdownPct: number } {
    if (params.dayStartEquityUsdc <= 0) {
      return { triggered: false, drawdownPct: 0 };
    }
    const drawdownPct =
      ((params.dayStartEquityUsdc - params.currentEquityUsdc) / params.dayStartEquityUsdc) * 100;
    return {
      triggered: drawdownPct >= params.maxDailyLossPct,
      drawdownPct,
    };
  }
}

export function computeIsolatedBotEquityUsdc(
  maxCapitalUsdc: number,
  rungStates: DipRungState[],
  markPrice: number,
): number {
  let openLotsCost = 0;
  let openLotsMarketValue = 0;
  for (const r of rungStates) {
    if (r.status === "TP_OPEN" && r.rungIndex !== MANUAL_LOT_RUNG_INDEX) {
      openLotsCost += r.entryQuoteCost ?? 0;
      openLotsMarketValue += (r.entryAmountBtc ?? 0) * markPrice;
    }
  }
  return maxCapitalUsdc - openLotsCost + openLotsMarketValue;
}
