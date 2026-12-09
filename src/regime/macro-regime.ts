import type { DailyCandle, MacroRegime, MacroRegimeSnapshot } from "../domain/types.js";
import type { Logger } from "../logger.js";
import type { BotDatabase } from "../storage/database.js";

const DAY_MS = 86_400_000;

export function getStartOfUtcDayMs(nowMs = Date.now()): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

export function filterClosedDailyCandles(
  candles: DailyCandle[],
  nowMs = Date.now(),
): DailyCandle[] {
  const todayStartMs = getStartOfUtcDayMs(nowMs);
  return candles
    .filter((c) => c.openTimeMs < todayStartMs && Number.isFinite(c.close) && c.close > 0)
    .sort((a, b) => a.openTimeMs - b.openTimeMs);
}

export function computeSma(closes: number[], period: number): number {
  if (closes.length < period || period <= 0) {
    throw new Error(`Insufficient closes (${closes.length}) for SMA(${period})`);
  }
  const slice = closes.slice(-period);
  const sum = slice.reduce((acc, v) => acc + v, 0);
  return sum / period;
}

export function evaluateRegimeTransition(
  lastClose: number,
  sma: number,
  previousRegime: MacroRegime | null,
  hysteresisPct: number,
): MacroRegime {
  const upperBand = sma * (1 + hysteresisPct / 100);
  const lowerBand = sma * (1 - hysteresisPct / 100);

  if (previousRegime === "BULL") {
    return lastClose < lowerBand ? "BEAR" : "BULL";
  }
  if (previousRegime === "BEAR") {
    return lastClose > upperBand ? "BULL" : "BEAR";
  }
  return lastClose >= sma ? "BULL" : "BEAR";
}

export async function fetchKrakenDailyCandles(
  fetchFn: typeof fetch = fetch,
  nowMs = Date.now(),
): Promise<DailyCandle[]> {
  const res = await fetchFn("https://api.kraken.com/0/public/OHLC?pair=XBTUSD&interval=1440", {
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`Kraken HTTP ${res.status}`);
  }
  const json = (await res.json()) as {
    error?: string[];
    result?: Record<string, Array<[number, string, string, string, string, string, string, number]>>;
  };
  if (json.error && json.error.length > 0) {
    throw new Error(`Kraken error: ${json.error.join(", ")}`);
  }
  const rows = json.result?.XXBTZUSD ?? json.result?.XBTUSD;
  if (!rows || !Array.isArray(rows) || rows.length === 0) {
    throw new Error("Kraken returned empty OHLC rows");
  }
  const candles: DailyCandle[] = rows.map((r) => ({
    openTimeMs: Number(r[0]) * 1000,
    open: Number(r[1]),
    high: Number(r[2]),
    low: Number(r[3]),
    close: Number(r[4]),
    volume: Number(r[6]),
  }));
  return filterClosedDailyCandles(candles, nowMs);
}

export async function fetchCoinbaseDailyCandles(
  fetchFn: typeof fetch = fetch,
  nowMs = Date.now(),
): Promise<DailyCandle[]> {
  const res = await fetchFn(
    "https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=86400",
    {
      headers: { "User-Agent": "bot_btc/0.1" },
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!res.ok) {
    throw new Error(`Coinbase HTTP ${res.status}`);
  }
  const rows = (await res.json()) as Array<[number, number, number, number, number, number]>;
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error("Coinbase returned empty candles");
  }
  const candles: DailyCandle[] = rows.map((r) => ({
    openTimeMs: Number(r[0]) * 1000,
    low: Number(r[1]),
    high: Number(r[2]),
    open: Number(r[3]),
    close: Number(r[4]),
    volume: Number(r[5]),
  }));
  return filterClosedDailyCandles(candles, nowMs);
}

export async function fetchClosedDailyCandles(
  minCandles: number,
  fetchFn: typeof fetch = fetch,
  nowMs = Date.now(),
): Promise<{ candles: DailyCandle[]; source: "kraken" | "coinbase" }> {
  try {
    const kraken = await fetchKrakenDailyCandles(fetchFn, nowMs);
    if (kraken.length >= minCandles) {
      return { candles: kraken, source: "kraken" };
    }
  } catch {
    // Fallback to Coinbase
  }

  const coinbase = await fetchCoinbaseDailyCandles(fetchFn, nowMs);
  if (coinbase.length < minCandles) {
    throw new Error(
      `Insufficient daily candles from external sources (${coinbase.length} < ${minCandles})`,
    );
  }
  return { candles: coinbase, source: "coinbase" };
}

export interface MacroRegimeServiceOptions {
  enabled: boolean;
  smaPeriod: number;
  hysteresisPct: number;
  refreshHours: number;
  cacheMaxAgeHours: number;
  db: BotDatabase;
  logger: Logger;
  fetchFn?: typeof fetch;
}

const REGIME_STATE_KEY = "macro_regime_snapshot";

export class MacroRegimeService {
  private readonly enabled: boolean;
  private readonly smaPeriod: number;
  private readonly hysteresisPct: number;
  private readonly refreshMs: number;
  private readonly cacheMaxAgeMs: number;
  private readonly db: BotDatabase;
  private readonly logger: Logger;
  private readonly fetchFn: typeof fetch;
  private current: MacroRegimeSnapshot | null = null;

  constructor(options: MacroRegimeServiceOptions) {
    this.enabled = options.enabled;
    this.smaPeriod = options.smaPeriod;
    this.hysteresisPct = options.hysteresisPct;
    this.refreshMs = options.refreshHours * 3_600_000;
    this.cacheMaxAgeMs = options.cacheMaxAgeHours * 3_600_000;
    this.db = options.db;
    this.logger = options.logger;
    this.fetchFn = options.fetchFn ?? fetch;
    this.current = this.db.getState<MacroRegimeSnapshot>(REGIME_STATE_KEY);
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  getCurrentSnapshot(): MacroRegimeSnapshot | null {
    return this.current;
  }

  async refreshIfNeeded(force = false, nowMs = Date.now()): Promise<MacroRegimeSnapshot> {
    if (!this.enabled) {
      return {
        regime: "BULL",
        sma200: 0,
        lastClose: 0,
        lastCandleTimeMs: 0,
        updatedAtMs: nowMs,
        source: "cache",
        stale: false,
        reason: "regime_filter_disabled",
      };
    }

    if (!force && this.current && nowMs - this.current.updatedAtMs < this.refreshMs) {
      return this.current;
    }

    try {
      const { candles, source } = await fetchClosedDailyCandles(
        this.smaPeriod,
        this.fetchFn,
        nowMs,
      );
      this.db.upsertDailyCandles("BTC_USD", candles);

      const closes = candles.map((c) => c.close);
      const sma200 = computeSma(closes, this.smaPeriod);
      const lastCandle = candles[candles.length - 1];
      if (!lastCandle) {
        throw new Error("No closed daily candles available");
      }

      const prevRegime = this.current ? this.current.regime : null;
      const regime = evaluateRegimeTransition(
        lastCandle.close,
        sma200,
        prevRegime,
        this.hysteresisPct,
      );

      const snapshot: MacroRegimeSnapshot = {
        regime,
        sma200,
        lastClose: lastCandle.close,
        lastCandleTimeMs: lastCandle.openTimeMs,
        updatedAtMs: nowMs,
        source,
        stale: false,
        reason:
          prevRegime && prevRegime !== regime
            ? `regime_changed_${prevRegime}_to_${regime}`
            : "ok",
      };
      this.current = snapshot;
      this.db.setState(REGIME_STATE_KEY, snapshot);
      return snapshot;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.logger.warn({ err: errMsg }, "Failed to refresh macro regime candles");

      if (this.current && nowMs - this.current.updatedAtMs <= this.cacheMaxAgeMs) {
        const cached: MacroRegimeSnapshot = {
          ...this.current,
          source: "cache",
          stale: true,
          reason: `using_cached_regime (${Math.round((nowMs - this.current.updatedAtMs) / 3_600_000)}h old)`,
        };
        return cached;
      }

      // Conservative fail-safe after 48h without refresh: BEAR mode
      const failsafe: MacroRegimeSnapshot = {
        regime: "BEAR",
        sma200: this.current?.sma200 ?? 0,
        lastClose: this.current?.lastClose ?? 0,
        lastCandleTimeMs: this.current?.lastCandleTimeMs ?? 0,
        updatedAtMs: this.current?.updatedAtMs ?? nowMs - DAY_MS,
        source: "failsafe",
        stale: true,
        reason: "cache_expired_failsafe_bear",
      };
      this.current = failsafe;
      this.db.setState(REGIME_STATE_KEY, failsafe);
      return failsafe;
    }
  }
}
