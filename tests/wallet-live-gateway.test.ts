import { describe, expect, it, vi } from "vitest";
import { WalletLiveGateway } from "../src/execution/wallet-live-gateway.js";
import { createLogger } from "../src/logger.js";
import type { RipioWalletClient } from "../src/ripio/wallet-client.js";
import { BotDatabase } from "../src/storage/database.js";

describe("WalletLiveGateway", () => {
  const logger = createLogger("silent");

  it("throws if liveTrading is not true", () => {
    const db = new BotDatabase(":memory:");
    expect(
      () =>
        new WalletLiveGateway({
          liveTrading: false,
          db,
          walletClient: {} as RipioWalletClient,
          botIdPrefix: "botbtc",
          maxSlippagePct: 0.8,
          logger,
        }),
    ).toThrow(/LIVE_TRADING is not true/);
    db.close();
  });

  it("reserves local open orders against wallet balance and executes buy within slippage", async () => {
    const db = new BotDatabase(":memory:");
    const executeSwap = vi.fn(async () => ({
      id: "tx-99",
      status: "PRO",
      fromCurrency: "USDC",
      toCurrency: "BTC",
    }));
    const createSwapQuote = vi.fn(async () => ({
      uuid: "jwt-1",
      fromCurrency: "USDC",
      toCurrency: "BTC",
      rate: 0.000025,
      invertedRate: 40000,
      amountFrom: 30,
      amountTo: 0.00075,
      amountUsd: 30,
      expiresAt: "2026-12-07T05:00:00Z",
      expiresInSec: 30,
    }));

    const mockWallet = {
      getBalances: async () => [{ currency: "USDC", available: 100, locked: 0 }],
      createSwapQuote,
      executeSwap,
    } as unknown as RipioWalletClient;

    const gw = new WalletLiveGateway({
      liveTrading: true,
      db,
      walletClient: mockWallet,
      botIdPrefix: "botbtc",
      maxSlippagePct: 0.8,
      logger,
    });

    const onFill = vi.fn();
    gw.setOnFill(onFill);

    await gw.placeLimitOrder({
      externalId: "botbtc-w1",
      pair: "BTC_USDC",
      side: "buy",
      amount: 0.00075,
      price: 40000,
      postOnly: true,
      rungIndex: 2,
    });

    const balsAfterReserve = await gw.getBalances();
    expect(balsAfterReserve.find((b) => b.currency === "USDC")?.available).toBeCloseTo(70, 6);

    await gw.processMarketTick({
      pair: "BTC_USDC",
      bid: 39800,
      ask: 39950,
      last: 39950,
      high24h: 45000,
      low24h: 39800,
      timestampMs: Date.now(),
    });

    expect(createSwapQuote).toHaveBeenCalledTimes(1);
    expect(executeSwap).toHaveBeenCalledWith("jwt-1");
    expect(onFill).toHaveBeenCalledTimes(1);
    db.close();
  });

  it("refuses to execute TP sell if quote is below entryQuoteCost (no loss-selling)", async () => {
    const db = new BotDatabase(":memory:");
    db.upsertRungState("live", {
      rungIndex: 2,
      status: "TP_OPEN",
      buyExternalId: null,
      tpExternalId: "botbtc-tp2",
      entryPrice: 40000,
      entryAmountBtc: 0.00075,
      entryQuoteCost: 30,
      lastRepriceAtMs: 0,
      updatedAt: new Date().toISOString(),
    });

    const executeSwap = vi.fn();
    const mockWallet = {
      getBalances: async () => [{ currency: "BTC", available: 0.00075, locked: 0 }],
      createSwapQuote: async () => ({
        uuid: "jwt-bad-tp",
        fromCurrency: "BTC",
        toCurrency: "USDC",
        rate: 39800,
        invertedRate: 0.0000251,
        amountFrom: 0.00075,
        amountTo: 29.85, // < 30 entryQuoteCost
        amountUsd: 29.85,
        expiresAt: "2026-12-07T05:00:00Z",
        expiresInSec: 30,
      }),
      executeSwap,
    } as unknown as RipioWalletClient;

    const gw = new WalletLiveGateway({
      liveTrading: true,
      db,
      walletClient: mockWallet,
      botIdPrefix: "botbtc",
      maxSlippagePct: 0.8,
      logger,
    });

    await gw.placeLimitOrder({
      externalId: "botbtc-tp2",
      pair: "BTC_USDC",
      side: "sell",
      amount: 0.00075,
      price: 41600,
      postOnly: true,
      rungIndex: 2,
    });

    await gw.processMarketTick({
      pair: "BTC_USDC",
      bid: 41650,
      ask: 41800,
      last: 41650,
      high24h: 42000,
      low24h: 40000,
      timestampMs: Date.now(),
    });

    expect(executeSwap).not.toHaveBeenCalled();
    db.close();
  });
});
