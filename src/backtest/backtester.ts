import type { AppConfig } from "../config/env.js";
import { ceilToTick, floorToTick } from "../domain/precision.js";
import type { DailyCandle, DipRungConfig, MacroRegime } from "../domain/types.js";
import { computeSma, evaluateRegimeTransition } from "../regime/macro-regime.js";

export interface BacktestMetrics {
  label: string;
  days: number;
  initialUsdc: number;
  finalEquityUsdc: number;
  netReturnPct: number;
  maxDrawdownPct: number;
  maxUnderwaterDays: number;
  completedCycles: number;
  openLotsAtEnd: number;
  totalFeesUsdc: number;
}

interface SimLot {
  rungIndex: number;
  entryPrice: number;
  amountBtc: number;
  quoteCost: number;
  tpPrice: number;
}

export function runDipLadderBacktest(params: {
  candles: DailyCandle[];
  rungs: DipRungConfig[];
  initialUsdc: number;
  rollingHighDays: number;
  makerFeePct: number;
  useRegimeFilter: boolean;
  smaPeriod: number;
  hysteresisPct: number;
  bearMinDropPct: number;
  label: string;
}): BacktestMetrics {
  const { candles, rungs, initialUsdc, rollingHighDays, makerFeePct } = params;
  const feeRate = makerFeePct / 100;
  const priceTick = 0.01;
  const amountTick = 1e-8;

  let usdc = initialUsdc;
  const openLots = new Map<number, SimLot>();
  let totalFeesUsdc = 0;
  let completedCycles = 0;
  let peakEquity = initialUsdc;
  let maxDrawdownPct = 0;
  let underwaterDays = 0;
  let maxUnderwaterDays = 0;
  let regime: MacroRegime = "BULL";

  const startIndex = params.useRegimeFilter ? Math.min(params.smaPeriod, candles.length - 1) : 0;
  const closes: number[] = candles.slice(0, startIndex).map((c) => c.close);

  for (let i = startIndex; i < candles.length; i += 1) {
    const candle = candles[i];
    if (!candle) continue;

    if (params.useRegimeFilter && closes.length >= params.smaPeriod) {
      const sma = computeSma(closes, params.smaPeriod);
      const prevClose = closes[closes.length - 1] ?? candle.open;
      regime = evaluateRegimeTransition(prevClose, sma, regime, params.hysteresisPct);
    }

    const windowStart = Math.max(0, i - rollingHighDays);
    let rollingHigh = candle.open;
    for (let j = windowStart; j < i; j += 1) {
      const prev = candles[j];
      if (prev && prev.high > rollingHigh) {
        rollingHigh = prev.high;
      }
    }

    // 1. Check TP sells first on existing lots
    for (const [rungIdx, lot] of Array.from(openLots.entries())) {
      if (candle.high >= lot.tpPrice) {
        const grossUsdc = lot.tpPrice * lot.amountBtc;
        const fee = grossUsdc * feeRate;
        totalFeesUsdc += fee;
        usdc += grossUsdc - fee;
        openLots.delete(rungIdx);
        completedCycles += 1;
      }
    }

    // 2. Check new buy fills on IDLE rungs
    for (const rung of rungs) {
      if (openLots.has(rung.index)) continue;
      if (params.useRegimeFilter && regime === "BEAR" && rung.dropPct < params.bearMinDropPct) {
        continue;
      }

      const buyPrice = floorToTick(rollingHigh * (1 - rung.dropPct / 100), priceTick);
      if (buyPrice >= candle.open) continue;

      if (candle.low <= buyPrice) {
        const allocated = (initialUsdc * rung.weightPct) / 100;
        const amountBtc = floorToTick(allocated / buyPrice, amountTick);
        const quoteCost = buyPrice * amountBtc;
        if (amountBtc <= 0 || usdc < quoteCost) continue;

        usdc -= quoteCost;
        const feeBtc = amountBtc * feeRate;
        totalFeesUsdc += feeBtc * buyPrice;
        const netBtc = floorToTick(amountBtc - feeBtc, amountTick);
        const tpPrice = ceilToTick(buyPrice * (1 + rung.takeProfitPct / 100), priceTick);

        openLots.set(rung.index, {
          rungIndex: rung.index,
          entryPrice: buyPrice,
          amountBtc: netBtc,
          quoteCost,
          tpPrice,
        });
      }
    }

    let btcHoldings = 0;
    for (const lot of openLots.values()) {
      btcHoldings += lot.amountBtc;
    }
    const equity = usdc + btcHoldings * candle.close;
    if (equity >= peakEquity) {
      peakEquity = equity;
      underwaterDays = 0;
    } else {
      underwaterDays += 1;
      if (underwaterDays > maxUnderwaterDays) {
        maxUnderwaterDays = underwaterDays;
      }
      const dd = ((peakEquity - equity) / peakEquity) * 100;
      if (dd > maxDrawdownPct) {
        maxDrawdownPct = dd;
      }
    }

    closes.push(candle.close);
  }

  const lastClose = candles[candles.length - 1]?.close ?? 0;
  let finalBtc = 0;
  for (const lot of openLots.values()) {
    finalBtc += lot.amountBtc;
  }
  const finalEquityUsdc = usdc + finalBtc * lastClose;
  const netReturnPct = ((finalEquityUsdc - initialUsdc) / initialUsdc) * 100;

  return {
    label: params.label,
    days: candles.length - startIndex,
    initialUsdc,
    finalEquityUsdc,
    netReturnPct,
    maxDrawdownPct,
    maxUnderwaterDays,
    completedCycles,
    openLotsAtEnd: openLots.size,
    totalFeesUsdc,
  };
}

export function runBuyAndHoldBenchmark(candles: DailyCandle[], initialUsdc: number, startIdx: number): BacktestMetrics {
  const slice = candles.slice(startIdx);
  const first = slice[0]?.close ?? 1;
  const last = slice[slice.length - 1]?.close ?? first;
  const finalEquityUsdc = (initialUsdc / first) * last;
  let peak = first;
  let maxDd = 0;
  for (const c of slice) {
    if (c.close > peak) peak = c.close;
    const dd = ((peak - c.close) / peak) * 100;
    if (dd > maxDd) maxDd = dd;
  }
  return {
    label: "Buy & Hold BTC",
    days: slice.length,
    initialUsdc,
    finalEquityUsdc,
    netReturnPct: ((finalEquityUsdc - initialUsdc) / initialUsdc) * 100,
    maxDrawdownPct: maxDd,
    maxUnderwaterDays: 0,
    completedCycles: 0,
    openLotsAtEnd: 1,
    totalFeesUsdc: 0,
  };
}

export function formatBacktestTable(results: BacktestMetrics[]): string {
  const header = [
    "Estrategia".padEnd(26),
    "Dias".padStart(5),
    "Final($)".padStart(10),
    "Ret(%)".padStart(8),
    "MaxDD(%)".padStart(9),
    "UW(d)".padStart(6),
    "Ciclos".padStart(7),
    "Fees($)".padStart(8),
  ].join(" | ");
  const sep = "-".repeat(header.length);
  const rows = results.map((r) =>
    [
      r.label.padEnd(26),
      String(r.days).padStart(5),
      r.finalEquityUsdc.toFixed(2).padStart(10),
      r.netReturnPct.toFixed(2).padStart(8),
      r.maxDrawdownPct.toFixed(2).padStart(9),
      String(r.maxUnderwaterDays).padStart(6),
      String(r.completedCycles).padStart(7),
      r.totalFeesUsdc.toFixed(2).padStart(8),
    ].join(" | "),
  );
  return [header, sep, ...rows].join("\n");
}

export function buildBacktestParamsFromConfig(config: AppConfig) {
  return {
    rungs: config.dipRungs,
    initialUsdc: config.maxCapitalUsdc,
    rollingHighDays: Math.max(1, Math.round(config.rollingHighWindowHours / 24)),
    makerFeePct: config.paperMakerFeePct,
    smaPeriod: config.regimeSmaPeriod,
    hysteresisPct: config.regimeHysteresisPct,
    bearMinDropPct: config.regimeBearMinDropPct,
  };
}
