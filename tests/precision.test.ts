import { describe, expect, it } from "vitest";
import {
  ceilToTick,
  decimalsFromTick,
  floorToTick,
  generateBotExternalId,
  isBotExternalId,
} from "../src/domain/precision.js";

describe("Precision & external_id helpers", () => {
  it("computes decimals from standard and scientific ticks", () => {
    expect(decimalsFromTick(0.01)).toBe(2);
    expect(decimalsFromTick(1e-8)).toBe(8);
    expect(decimalsFromTick(1)).toBe(0);
  });

  it("floors and ceils to price_tick and amount_tick without float drift", () => {
    expect(floorToTick(46340.399, 0.01)).toBe(46340.39);
    expect(ceilToTick(46340.301, 0.01)).toBe(46340.31);
    expect(floorToTick(0.00123456789, 1e-8)).toBe(0.00123456);
    expect(ceilToTick(0.001234561, 1e-8)).toBe(0.00123457);
  });

  it("generates isolated bot external_id <= 36 chars", () => {
    const id = generateBotExternalId("botbtc");
    expect(id.length).toBeLessThanOrEqual(36);
    expect(isBotExternalId(id, "botbtc")).toBe(true);
    expect(isBotExternalId("manual-order-123", "botbtc")).toBe(false);
    expect(isBotExternalId(null, "botbtc")).toBe(false);
  });
});
