import { describe, expect, it } from "vitest";
import { parseConfig, parseDipRungs } from "../src/config/env.js";

describe("Config & DIP_RUNGS parsing", () => {
  it("defaults to paper mode when LIVE_TRADING is not 'true'", () => {
    const cfg = parseConfig({ LIVE_TRADING: "false" });
    expect(cfg.liveTrading).toBe(false);
    expect(cfg.mode).toBe("paper");
    expect(cfg.pair).toBe("BTC_USDC");
    expect(cfg.dipRungs).toHaveLength(4);
  });

  it("requires API credentials when LIVE_TRADING=true", () => {
    expect(() => parseConfig({ LIVE_TRADING: "true" })).toThrow(/RIPIO_API_KEY/);
  });

  it("parses DIP_RUNGS and rejects non-increasing drops or >100% weights", () => {
    const rungs = parseDipRungs("-3:15:2.5,-6:20:3.0");
    expect(rungs[0]).toEqual({ index: 0, dropPct: 3, weightPct: 15, takeProfitPct: 2.5 });
    expect(() => parseDipRungs("-6:50:3,-3:50:3")).toThrow(/strictly increasing/);
    expect(() => parseDipRungs("-3:60:3,-6:60:3")).toThrow(/exceed 100%/);
  });
});
