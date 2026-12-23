import { describe, expect, it } from "vitest";
import type { DipRungState, MarketSnapshot, OrderRecord, PairRules } from "../src/domain/types.js";
import { DipLadderStrategy } from "../src/strategy/dip-ladder-strategy.js";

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

const market: MarketSnapshot = {
  pair: "BTC_USDC",
  bid: 46000,
  ask: 46200,
  last: 46100,
  high24h: 47000,
  low24h: 45000,
  timestampMs: 1700000000000,
};

const rungs = [
  { index: 0, dropPct: 3, weightPct: 15, takeProfitPct: 2.5 },
  { index: 1, dropPct: 6, weightPct: 20, takeProfitPct: 3.0 },
  { index: 2, dropPct: 10, weightPct: 30, takeProfitPct: 4.0 },
  { index: 3, dropPct: 15, weightPct: 35, takeProfitPct: 5.5 },
];

describe("DipLadderStrategy", () => {
  const strategy = new DipLadderStrategy({
    rungs,
    maxCapitalUsdc: 100,
    repriceThresholdPct: 0.5,
    repriceCooldownMinutes: 5,
    minEntryBelowBidPct: 0.5,
    bearMinDropPct: 10,
    makerFeePct: 0.25,
  });

  it("places all 4 dip buys in BULL when below bid", () => {
    const actions = strategy.evaluateMarket({
      nowMs: market.timestampMs,
      market,
      rollingHigh: 47000,
      regime: "BULL",
      regimeFilterEnabled: true,
      pairRules,
      openOrders: [],
      rungStates: [],
      availableUsdc: 100,
    });

    const buys = actions.filter((a) => a.type === "place_limit_buy");
    expect(buys).toHaveLength(4);
    expect(buys[0]?.rungIndex).toBe(0);
    expect(buys[0]?.price).toBeLessThan(market.bid);
  });

  it("blocks shallow rungs (<10%) and cancels shallow open buys in BEAR, while keeping TP_OPEN", () => {
    const shallowBuy: OrderRecord = {
      externalId: "botbtc-shallow0",
      exchangeId: "ex-0",
      mode: "paper",
      pair: "BTC_USDC",
      side: "buy",
      type: "limit",
      price: 45590,
      amount: 0.000329,
      executedAmount: 0,
      remainingAmount: 0.000329,
      status: "open",
      gridLevelIndex: 0,
      postOnly: true,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    };

    const rungStates: DipRungState[] = [
      {
        rungIndex: 0,
        status: "BUY_OPEN",
        buyExternalId: "botbtc-shallow0",
        tpExternalId: null,
        entryPrice: null,
        entryAmountBtc: null,
        entryQuoteCost: null,
        lastRepriceAtMs: 0,
        updatedAt: "2026-01-01T00:00:00Z",
      },
      {
        rungIndex: 1,
        status: "TP_OPEN",
        buyExternalId: null,
        tpExternalId: "botbtc-tp1",
        entryPrice: 44000,
        entryAmountBtc: 0.00045,
        entryQuoteCost: 19.8,
        lastRepriceAtMs: 0,
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ];

    const actions = strategy.evaluateMarket({
      nowMs: market.timestampMs,
      market,
      rollingHigh: 47000,
      regime: "BEAR",
      regimeFilterEnabled: true,
      pairRules,
      openOrders: [shallowBuy],
      rungStates,
      availableUsdc: 80,
    });

    const cancels = actions.filter((a) => a.type === "cancel_order");
    const buys = actions.filter((a) => a.type === "place_limit_buy");
    expect(cancels).toHaveLength(1);
    expect(cancels[0]?.externalId).toBe("botbtc-shallow0");
    // Only rungs 2 (-10%) and 3 (-15%) should be placed in BEAR
    expect(buys.map((b) => b.rungIndex)).toEqual([2, 3]);
  });

  it("places independent Take-Profit sell on buy fill and computes net PnL on sell fill", () => {
    const buyOrder: OrderRecord = {
      externalId: "botbtc-b2",
      exchangeId: "ex-b2",
      mode: "paper",
      pair: "BTC_USDC",
      side: "buy",
      type: "limit",
      price: 40000,
      amount: 0.001,
      executedAmount: 0.001,
      remainingAmount: 0,
      status: "executed_completely",
      gridLevelIndex: 2,
      postOnly: true,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    };

    const buyRes = strategy.onOrderFilled(
      {
        order: buyOrder,
        executedAmount: 0.001,
        avgPrice: 40000,
        fee: 0.0000025, // 0.25% in BTC
        feeCurrency: "BTC",
        pairRules,
        nowMs: 1700000000000,
      },
      [],
    );

    expect(buyRes.updatedRung?.status).toBe("TP_OPEN");
    expect(buyRes.actions).toHaveLength(1);
    expect(buyRes.actions[0]?.type).toBe("place_limit_sell");
    if (buyRes.actions[0]?.type === "place_limit_sell") {
      // Rung 2 has +4.0% TP -> 40000 * 1.04 = 41600
      expect(buyRes.actions[0].price).toBe(41600);
      expect(buyRes.actions[0].amount).toBe(0.0009975);
    }

    const sellOrder: OrderRecord = {
      ...buyOrder,
      externalId: "botbtc-tp2",
      side: "sell",
      price: 41600,
      amount: 0.0009975,
      executedAmount: 0.0009975,
    };

    const sellRes = strategy.onOrderFilled(
      {
        order: sellOrder,
        executedAmount: 0.0009975,
        avgPrice: 41600,
        fee: 41600 * 0.0009975 * 0.0025,
        feeCurrency: "USDC",
        pairRules,
        nowMs: 1700000010000,
      },
      buyRes.updatedRung ? [buyRes.updatedRung] : [],
    );

    expect(sellRes.updatedRung?.status).toBe("IDLE");
    expect(sellRes.realizedPnlUsdc).toBeGreaterThan(1.3);
  });

  it("toggles bearMinDropPct between aggressive (3) and conservative (10) in BEAR", () => {
    const toggleStrategy = new DipLadderStrategy({
      rungs,
      maxCapitalUsdc: 200,
      repriceThresholdPct: 0.5,
      repriceCooldownMinutes: 5,
      minEntryBelowBidPct: 0.5,
      bearMinDropPct: 10,
      makerFeePct: 0.25,
    });

    toggleStrategy.setBearMinDropPct(3);
    const aggActions = toggleStrategy.evaluateMarket({
      nowMs: market.timestampMs,
      market,
      rollingHigh: 47000,
      regime: "BEAR",
      regimeFilterEnabled: true,
      pairRules,
      openOrders: [],
      rungStates: [],
      availableUsdc: 200,
    });
    expect(aggActions.filter((a) => a.type === "place_limit_buy").map((a) => a.rungIndex)).toEqual([
      0, 1, 2, 3,
    ]);

    toggleStrategy.setBearMinDropPct(10);
    const shallowBuy: OrderRecord = {
      externalId: "botbtc-shallow1",
      exchangeId: "ex-1",
      mode: "live",
      pair: "BTC_USDC",
      side: "buy",
      type: "limit",
      price: 44180,
      amount: 0.0009,
      executedAmount: 0,
      remainingAmount: 0.0009,
      status: "open",
      gridLevelIndex: 1,
      postOnly: true,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    };
    const consActions = toggleStrategy.evaluateMarket({
      nowMs: market.timestampMs,
      market,
      rollingHigh: 47000,
      regime: "BEAR",
      regimeFilterEnabled: true,
      pairRules,
      openOrders: [shallowBuy],
      rungStates: [
        {
          rungIndex: 1,
          status: "BUY_OPEN",
          buyExternalId: "botbtc-shallow1",
          tpExternalId: null,
          entryPrice: null,
          entryAmountBtc: null,
          entryQuoteCost: null,
          lastRepriceAtMs: 0,
          updatedAt: "2026-01-01T00:00:00Z",
        },
        {
          rungIndex: 2,
          status: "TP_OPEN",
          buyExternalId: null,
          tpExternalId: "botbtc-tp2",
          entryPrice: 42300,
          entryAmountBtc: 0.001,
          entryQuoteCost: 42.3,
          lastRepriceAtMs: 0,
          updatedAt: "2026-01-01T00:00:00Z",
        },
      ],
      availableUsdc: 150,
    });
    expect(consActions.filter((a) => a.type === "cancel_order").map((a) => a.externalId)).toEqual([
      "botbtc-shallow1",
    ]);
  });

  it("cancels open buy order to resize when remainingAmount differs >= 5% from new budget", () => {
    const resizedStrategy = new DipLadderStrategy({
      rungs,
      maxCapitalUsdc: 200,
      repriceThresholdPct: 0.5,
      repriceCooldownMinutes: 5,
      minEntryBelowBidPct: 0.5,
      bearMinDropPct: 10,
      makerFeePct: 0.25,
    });

    const targetPrice = 42300; // 47000 * 0.90
    const oldBuy: OrderRecord = {
      externalId: "botbtc-old2",
      exchangeId: "ex-2",
      mode: "live",
      pair: "BTC_USDC",
      side: "buy",
      type: "limit",
      price: targetPrice,
      amount: 0.00070921, // ~30 USDC (old 100 USDC budget)
      executedAmount: 0,
      remainingAmount: 0.00070921,
      status: "open",
      gridLevelIndex: 2,
      postOnly: true,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    };

    const actions = resizedStrategy.evaluateMarket({
      nowMs: market.timestampMs,
      market,
      rollingHigh: 47000,
      regime: "BEAR",
      regimeFilterEnabled: true,
      pairRules,
      openOrders: [oldBuy],
      rungStates: [
        {
          rungIndex: 2,
          status: "BUY_OPEN",
          buyExternalId: "botbtc-old2",
          tpExternalId: null,
          entryPrice: null,
          entryAmountBtc: null,
          entryQuoteCost: null,
          lastRepriceAtMs: 0,
          updatedAt: "2026-01-01T00:00:00Z",
        },
      ],
      availableUsdc: 200,
    });

    expect(actions.some((a) => a.type === "cancel_order" && a.externalId === "botbtc-old2")).toBe(
      true,
    );
  });
});
