import { describe, expect, it } from "vitest";
import type { PairRules } from "../src/domain/types.js";
import {
  computeIsolatedBotEquityUsdc,
  MANUAL_LOT_RUNG_INDEX,
  RiskManager,
} from "../src/risk/risk-manager.js";

const pairRules: PairRules = {
  symbol: "BTC_USDC",
  base: "BTC",
  quote: "USDC",
  minAmount: 0.00001723,
  minValue: 0.8,
  priceTick: 0.01,
  amountTick: 1e-8,
  enabled: true,
};

describe("RiskManager", () => {
  const risk = new RiskManager();

  it("blocks startup if rung takeProfitPct is too close to round-trip maker fees", () => {
    expect(() =>
      risk.validateStartup(
        [{ index: 0, dropPct: 3, weightPct: 100, takeProfitPct: 0.6 }],
        pairRules,
        { buyMakerPct: 0.25, buyTakerPct: 0.5, sellMakerPct: 0.25, sellTakerPct: 0.5 },
        100,
      ),
    ).toThrow(/too small vs round-trip maker fees/);
  });

  it("enforces MAX_CAPITAL_USDC isolated budget", () => {
    const res = risk.canPlaceBuy(40000, 0.003, {
      maxCapitalUsdc: 100,
      maxOpenOrders: 20,
      maxDailyLossPct: 3,
      pairRules,
      openOrders: [],
      rungStates: [],
      availableUsdc: 500,
    });
    // 40000 * 0.003 = 120 > 100
    expect(res.allowed).toBe(false);
    expect(res.reason).toContain("MAX_CAPITAL_USDC");
  });

  it("triggers daily kill-switch when drawdown >= maxDailyLossPct", () => {
    const kill = risk.evaluateDailyKillSwitch({
      currentEquityUsdc: 96.5,
      dayStartEquityUsdc: 100,
      maxDailyLossPct: 3,
    });
    expect(kill.triggered).toBe(true);
    expect(kill.drawdownPct).toBeCloseTo(3.5, 4);
  });

  it("computes isolated bot equity ignoring external wallet balances", () => {
    expect(computeIsolatedBotEquityUsdc(100, [], 47000)).toBe(100);

    const equity = computeIsolatedBotEquityUsdc(
      100,
      [
        {
          rungIndex: 2,
          status: "TP_OPEN",
          buyExternalId: null,
          tpExternalId: "botbtc-tp2",
          entryPrice: 40000,
          entryAmountBtc: 0.00075,
          entryQuoteCost: 30,
          lastRepriceAtMs: 0,
          updatedAt: "2026-01-01T00:00:00Z",
        },
      ],
      34000,
    );
    // 100 - 30 + (0.00075 * 34000 = 25.5) = 95.5
    expect(equity).toBeCloseTo(95.5, 4);
  });

  it("excludes MANUAL_LOT_RUNG_INDEX (99) from bot budget cap and isolated equity", () => {
    const manualRung = {
      rungIndex: MANUAL_LOT_RUNG_INDEX,
      status: "TP_OPEN" as const,
      buyExternalId: null,
      tpExternalId: "botbtc-manual-btc-tp",
      entryPrice: 50000,
      entryAmountBtc: 0.001,
      entryQuoteCost: 50,
      lastRepriceAtMs: 0,
      updatedAt: "2026-01-01T00:00:00Z",
    };

    expect(computeIsolatedBotEquityUsdc(100, [manualRung], 30000)).toBe(100);

    const buyCheck = risk.canPlaceBuy(40000, 0.002, {
      maxCapitalUsdc: 100,
      maxOpenOrders: 20,
      maxDailyLossPct: 3,
      pairRules,
      openOrders: [],
      rungStates: [manualRung],
      availableUsdc: 200,
    });
    expect(buyCheck.allowed).toBe(true);
  });
});
