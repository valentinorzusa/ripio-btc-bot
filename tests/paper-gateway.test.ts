import { describe, expect, it } from "vitest";
import { PaperGateway } from "../src/execution/paper-gateway.js";
import { BotDatabase } from "../src/storage/database.js";

describe("PaperGateway", () => {
  it("rejects post_only buy crossing the ask and fills conservatively only when ask < price", async () => {
    const db = new BotDatabase(":memory:");
    const gw = new PaperGateway({
      db,
      botIdPrefix: "botbtc",
      initialUsdc: 100,
      initialBtc: 0,
      makerFeePct: 0.25,
    });

    gw.updateMarket({
      pair: "BTC_USDC",
      bid: 46000,
      ask: 46200,
      last: 46100,
      high24h: 47000,
      low24h: 45000,
      timestampMs: 1700000000000,
    });

    await expect(
      gw.placeLimitOrder({
        externalId: "botbtc-bad1",
        pair: "BTC_USDC",
        side: "buy",
        amount: 0.001,
        price: 46200,
        postOnly: true,
        rungIndex: 0,
      }),
    ).rejects.toThrow(/post_only/);

    await gw.placeLimitOrder({
      externalId: "botbtc-good1",
      pair: "BTC_USDC",
      side: "buy",
      amount: 0.001,
      price: 45000,
      postOnly: true,
      rungIndex: 0,
    });

    // Touching 45000 ask does NOT fill (conservative: must cross strictly below)
    const noFill = gw.processMarketTick({
      pair: "BTC_USDC",
      bid: 44900,
      ask: 45000,
      last: 45000,
      high24h: 47000,
      low24h: 44900,
      timestampMs: 1700000005000,
    });
    expect(noFill).toHaveLength(0);

    // Ask < 45000 fills and deducts 0.25% maker fee in BTC
    const fills = gw.processMarketTick({
      pair: "BTC_USDC",
      bid: 44800,
      ask: 44950,
      last: 44950,
      high24h: 47000,
      low24h: 44800,
      timestampMs: 1700000010000,
    });
    expect(fills).toHaveLength(1);
    expect(fills[0]?.fill.fee).toBeCloseTo(0.0000025, 8);

    const bals = await gw.getBalances();
    const usdc = bals.find((b) => b.currency === "USDC");
    const btc = bals.find((b) => b.currency === "BTC");
    expect(usdc?.available).toBeCloseTo(55, 6);
    expect(btc?.available).toBeCloseTo(0.0009975, 8);
    db.close();
  });
});
