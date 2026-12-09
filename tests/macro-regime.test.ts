import { describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import {
  computeSma,
  evaluateRegimeTransition,
  filterClosedDailyCandles,
  MacroRegimeService,
} from "../src/regime/macro-regime.js";
import { BotDatabase } from "../src/storage/database.js";

describe("MacroRegimeService", () => {
  it("drops unclosed current-day UTC candles", () => {
    const nowMs = Date.UTC(2026, 5, 10, 14, 0, 0);
    const closed = filterClosedDailyCandles(
      [
        { openTimeMs: Date.UTC(2026, 5, 8), open: 1, high: 2, low: 1, close: 100, volume: 1 },
        { openTimeMs: Date.UTC(2026, 5, 9), open: 1, high: 2, low: 1, close: 105, volume: 1 },
        { openTimeMs: Date.UTC(2026, 5, 10), open: 1, high: 2, low: 1, close: 999, volume: 1 },
      ],
      nowMs,
    );
    expect(closed).toHaveLength(2);
    expect(closed[1]?.close).toBe(105);
  });

  it("applies +/-2% hysteresis to prevent whipsaw", () => {
    const sma = 100;
    // Staying BULL inside +/-2% band
    expect(evaluateRegimeTransition(98.5, sma, "BULL", 2)).toBe("BULL");
    // Crossing below 98 -> BEAR
    expect(evaluateRegimeTransition(97.9, sma, "BULL", 2)).toBe("BEAR");
    // Staying BEAR inside +/-2% band
    expect(evaluateRegimeTransition(101.5, sma, "BEAR", 2)).toBe("BEAR");
    // Crossing above 102 -> BULL
    expect(evaluateRegimeTransition(102.1, sma, "BEAR", 2)).toBe("BULL");
  });

  it("computes SMA accurately", () => {
    expect(computeSma([10, 20, 30, 40], 2)).toBe(35);
  });

  it("falls back to cached regime within 48h and fails safe to BEAR after 48h", async () => {
    const db = new BotDatabase(":memory:");
    const logger = createLogger("silent");
    const nowMs = Date.UTC(2026, 5, 10, 12, 0, 0);

    db.setState("macro_regime_snapshot", {
      regime: "BULL",
      sma200: 40000,
      lastClose: 45000,
      lastCandleTimeMs: nowMs - 86_400_000,
      updatedAtMs: nowMs - 10 * 3_600_000, // 10h old
      source: "kraken",
      stale: false,
      reason: "ok",
    });

    const failingFetch = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;

    const svc = new MacroRegimeService({
      enabled: true,
      smaPeriod: 200,
      hysteresisPct: 2,
      refreshHours: 6,
      cacheMaxAgeHours: 48,
      db,
      logger,
      fetchFn: failingFetch,
    });

    const cached = await svc.refreshIfNeeded(true, nowMs);
    expect(cached.regime).toBe("BULL");
    expect(cached.stale).toBe(true);

    // Advance 60h -> exceeds 48h cacheMaxAgeHours -> failsafe BEAR
    const failsafe = await svc.refreshIfNeeded(true, nowMs + 60 * 3_600_000);
    expect(failsafe.regime).toBe("BEAR");
    expect(failsafe.source).toBe("failsafe");
    db.close();
  });
});
