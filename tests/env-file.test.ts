import { describe, expect, it } from "vitest";
import { setEnvVarInContent } from "../src/config/env-file.js";
import { BotDatabase } from "../src/storage/database.js";

describe("env-file & mode isolation", () => {
  it("updates LIVE_TRADING in .env content while preserving comments and other keys", () => {
    const raw = "# comment\r\nRIPIO_API_KEY=abc\r\nLIVE_TRADING=false\r\nPAIR=BTC_USDC\r\n";
    const updated = setEnvVarInContent(raw, "LIVE_TRADING", "true");
    expect(updated).toContain("LIVE_TRADING=true\r\n");
    expect(updated).toContain("# comment\r\n");
    expect(updated).toContain("RIPIO_API_KEY=abc\r\n");
  });

  it("appends key if missing", () => {
    const updated = setEnvVarInContent("PAIR=BTC_USDC\n", "LIVE_TRADING", "true");
    expect(updated).toBe("PAIR=BTC_USDC\nLIVE_TRADING=true\n");
  });

  it("isolates dip_rungs by mode in SQLite", () => {
    const db = new BotDatabase(":memory:");
    const now = new Date().toISOString();

    db.upsertRungState("paper", {
      rungIndex: 0,
      status: "BUY_OPEN",
      buyExternalId: "botbtc-paper0",
      tpExternalId: null,
      entryPrice: null,
      entryAmountBtc: null,
      entryQuoteCost: null,
      lastRepriceAtMs: 0,
      updatedAt: now,
    });

    expect(db.getRungStates("paper")).toHaveLength(1);
    expect(db.getRungStates("live")).toHaveLength(0);
    db.close();
  });
});
