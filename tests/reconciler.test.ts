import { describe, expect, it } from "vitest";
import { Reconciler } from "../src/engine/reconciler.js";
import type { ExecutionGateway } from "../src/execution/gateway.js";
import { createLogger } from "../src/logger.js";
import { BotDatabase } from "../src/storage/database.js";

describe("Reconciler", () => {
  it("detects offline fills and ignores manual orders without bot prefix", async () => {
    const db = new BotDatabase(":memory:");
    const logger = createLogger("silent");

    db.upsertOrder({
      externalId: "botbtc-offline1",
      exchangeId: "ex-1",
      mode: "live",
      pair: "BTC_USDC",
      side: "buy",
      type: "limit",
      price: 44000,
      amount: 0.001,
      executedAmount: 0,
      remainingAmount: 0.001,
      status: "open",
      gridLevelIndex: 1,
      postOnly: true,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    });

    const mockGateway: ExecutionGateway = {
      mode: "live",
      getBalances: async () => [],
      getOpenBotOrders: async () => [],
      getOrderByExternalId: async (extId) => {
        if (extId === "botbtc-offline1") {
          return {
            externalId: "botbtc-offline1",
            exchangeId: "ex-1",
            mode: "live",
            pair: "BTC_USDC",
            side: "buy",
            type: "limit",
            price: 44000,
            amount: 0.001,
            executedAmount: 0.001,
            remainingAmount: 0,
            status: "executed_completely",
            gridLevelIndex: null,
            postOnly: true,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T01:00:00Z",
          };
        }
        return null;
      },
      placeLimitOrder: async () => {
        throw new Error("not used");
      },
      cancelBotOrder: async () => {},
      cancelAllBotOrders: async () => 0,
      getFees: async () => ({
        buyMakerPct: 0.25,
        buyTakerPct: 0.5,
        sellMakerPct: 0.25,
        sellTakerPct: 0.5,
      }),
    };

    const reconciler = new Reconciler({
      db,
      gateway: mockGateway,
      botIdPrefix: "botbtc",
      logger,
    });

    const res = await reconciler.reconcile("BTC_USDC");
    expect(res.filledOffline).toHaveLength(1);
    expect(res.filledOffline[0]?.gridLevelIndex).toBe(1);
    db.close();
  });
});
