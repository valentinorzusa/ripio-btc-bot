import {
  buildBacktestParamsFromConfig,
  formatBacktestTable,
  runBuyAndHoldBenchmark,
  runDipLadderBacktest,
} from "../backtest/backtester.js";
import { loadConfig } from "../config/env.js";
import { BotEngine } from "../engine/bot-engine.js";
import { LiveGateway } from "../execution/live-gateway.js";
import { PaperGateway } from "../execution/paper-gateway.js";
import { WalletLiveGateway } from "../execution/wallet-live-gateway.js";
import { createLogger } from "../logger.js";
import { fetchClosedDailyCandles, MacroRegimeService } from "../regime/macro-regime.js";
import { RipioRestClient } from "../ripio/rest-client.js";
import { RipioWalletClient } from "../ripio/wallet-client.js";
import { RiskManager } from "../risk/risk-manager.js";
import { BotDatabase } from "../storage/database.js";

export async function cmdDoctor(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger("warn");
  const rest = new RipioRestClient({
    baseUrl: config.ripioRestUrl,
    apiKey: config.ripioApiKey,
    apiSecret: config.ripioApiSecret,
    rateLimitRps: config.restRateLimitRps,
    logger,
  });

  console.log("=== bot_btc doctor (solo lectura) ===");
  console.log(`Modo configurado : ${config.mode.toUpperCase()} (LIVE_TRADING=${config.liveTrading})`);
  console.log(`Par              : ${config.pair}`);
  console.log(`Presupuesto max  : ${config.maxCapitalUsdc} USDC`);
  console.log(`Regimen macro    : ${config.regimeFilterEnabled ? `ON (SMA ${config.regimeSmaPeriod}, +/-${config.regimeHysteresisPct}%)` : "OFF"}`);

  const clock = await rest.syncClock();
  console.log(`[OK] Reloj Ripio : offset ${clock.offsetMs} ms`);

  const rules = await rest.getPairRules(config.pair);
  const ticker = await rest.getPublicTicker(config.pair);
  const spreadPct = ticker.bid > 0 ? ((ticker.ask - ticker.bid) / ticker.bid) * 100 : 0;
  console.log(
    `[OK] Par ${rules.symbol} : enabled=${rules.enabled}, minValue=${rules.minValue} ${rules.quote}, minAmount=${rules.minAmount} ${rules.base}`,
  );
  console.log(
    `[OK] Mercado     : bid=${ticker.bid} | ask=${ticker.ask} | spread=${spreadPct.toFixed(2)}% | last=${ticker.last}`,
  );

  if (config.ripioApiKey && config.ripioApiSecret) {
    if (config.ripioVenue === "wallet") {
      const wallet = new RipioWalletClient({
        baseUrl: config.ripioRestUrl,
        apiKey: config.ripioApiKey,
        apiSecret: config.ripioApiSecret,
        rateLimitRps: config.restRateLimitRps,
        logger,
      });
      wallet.setClockOffsetMs(clock.offsetMs);

      try {
        const acct = await wallet.getAccount();
        console.log(`[OK] Wallet Acct : id=${acct.id}, country=${acct.country}, level=${acct.validationLevel}`);
      } catch (err) {
        console.log(`[WARN] Wallet Acct: ${err instanceof Error ? err.message : String(err)}`);
      }

      try {
        const balances = await wallet.getBalances();
        const usdc = balances.find((b) => b.currency === "USDC");
        const btc = balances.find((b) => b.currency === "BTC");
        const wars = balances.find((b) => b.currency === "WARS");
        console.log(
          `[OK] Saldos      : USDC=${usdc?.available ?? 0} | BTC=${btc?.available ?? 0} | WARS=${wars?.available ?? 0}`,
        );
      } catch (err) {
        console.log(`[WARN] Saldos    : ${err instanceof Error ? err.message : String(err)}`);
      }

      try {
        const qBuy = await wallet.createSwapQuote({
          fromCurrency: "USDC",
          toCurrency: "BTC",
          amountCurrency: "USDC",
          amount: "15",
        });
        const qSell = await wallet.createSwapQuote({
          fromCurrency: "BTC",
          toCurrency: "USDC",
          amountCurrency: "BTC",
          amount: "0.0005",
        });
        const rtPct =
          qBuy.invertedRate > 0 ? ((qBuy.invertedRate - qSell.rate) / qBuy.invertedRate) * 100 : 1.6;
        console.log(
          `[OK] Swap Quote  : buy=${qBuy.invertedRate.toFixed(2)} | sell=${qSell.rate.toFixed(2)} | spread ida+vuelta=${rtPct.toFixed(2)}%`,
        );
        const risk = new RiskManager();
        const fees = {
          buyMakerPct: rtPct / 2,
          buyTakerPct: rtPct / 2,
          sellMakerPct: rtPct / 2,
          sellTakerPct: rtPct / 2,
        };
        risk.validateStartup(config.dipRungs, rules, fees, config.maxCapitalUsdc);
        console.log("[OK] Fee-floor   : todos los tramos DIP_RUNGS superan el spread de Ripio Wallet");
      } catch (err) {
        console.log(`[WARN] Swap/Risk : ${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      try {
        const balances = await rest.getBalances();
        const usdc = balances.find((b) => b.currency === "USDC");
        const btc = balances.find((b) => b.currency === "BTC");
        console.log(
          `[OK] Auth/Saldos : USDC=${usdc?.available ?? 0} disp (${usdc?.locked ?? 0} bloq) | BTC=${btc?.available ?? 0} disp`,
        );
      } catch (err) {
        console.log(`[WARN] Balances  : ${err instanceof Error ? err.message : String(err)}`);
      }

      try {
        const fees = await rest.getTradingFees();
        console.log(
          `[OK] Fees reales : buyMaker=${fees.buyMakerPct}% sellMaker=${fees.sellMakerPct}% (ida+vuelta=${(fees.buyMakerPct + fees.sellMakerPct).toFixed(2)}%)`,
        );
        const risk = new RiskManager();
        risk.validateStartup(config.dipRungs, rules, fees, config.maxCapitalUsdc);
        console.log("[OK] Fee-floor   : todos los tramos DIP_RUNGS superan el minimo de comisiones");
      } catch (err) {
        console.log(`[WARN] Fees/Risk : ${err instanceof Error ? err.message : String(err)}`);
      }

      try {
        const open = await rest.getOpenOrders(config.pair);
        console.log(`[OK] Ordenes     : ${open.length} abiertas en ${config.pair}`);
      } catch (err) {
        console.log(`[WARN] Ordenes   : ${err instanceof Error ? err.message : String(err)}`);
      }

      try {
        const ticket = await rest.createWsTicket();
        console.log(`[OK] WS Ticket   : obtenido (${ticket.slice(0, 8)}...)`);
      } catch (err) {
        console.log(`[WARN] WS Ticket : ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } else {
    console.log("[INFO] Sin API keys configuradas en .env (modo solo lectura publico)");
  }

  if (config.regimeFilterEnabled) {
    const db = new BotDatabase(config.dbPath);
    try {
      const regimeService = new MacroRegimeService({
        enabled: true,
        smaPeriod: config.regimeSmaPeriod,
        hysteresisPct: config.regimeHysteresisPct,
        refreshHours: config.regimeRefreshHours,
        cacheMaxAgeHours: config.regimeCacheMaxAgeHours,
        db,
        logger,
      });
      const snap = await regimeService.refreshIfNeeded(true);
      console.log(
        `[OK] Regimen     : ${snap.regime} (cierre=${snap.lastClose.toFixed(2)}, SMA${config.regimeSmaPeriod}=${snap.sma200.toFixed(2)}, fuente=${snap.source})`,
      );
    } catch (err) {
      console.log(`[WARN] Regimen   : ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      db.close();
    }
  }
}

export async function cmdStatus(): Promise<void> {
  const config = loadConfig();
  const db = new BotDatabase(config.dbPath);
  try {
    const status = db.getState<string>("bot_status") ?? "unknown";
    const rolling = db.getState<{ rollingHigh: number; updatedAtMs: number }>("rolling_high");
    const regime = db.getState<{ regime: string; sma200: number; lastClose: number }>(
      "macro_regime_snapshot",
    );
    const open = db.getOpenOrders(config.mode, config.pair);
    const rungs = db.getRungStates(config.mode);
    const pnl = db.getTotalRealizedPnl(config.mode);

    const profileLabel = config.regimeBearMinDropPct <= 3 ? "AGRESIVO" : "CONSERVADOR";

    console.log(`=== bot_btc status (${config.mode.toUpperCase()}) ===`);
    console.log(`Estado       : ${status}`);
    console.log(`Perfil       : ${profileLabel} (min BEAR -${config.regimeBearMinDropPct}%)`);
    console.log(`Presupuesto  : ${config.maxCapitalUsdc} USDC`);
    console.log(`Par          : ${config.pair}`);
    console.log(`Rolling High : ${rolling ? rolling.rollingHigh.toFixed(2) : "N/A"}`);
    console.log(
      `Regimen      : ${regime ? `${regime.regime} (close=${regime.lastClose.toFixed(2)}, SMA=${regime.sma200.toFixed(2)})` : "N/A"}`,
    );
    console.log(`PnL realizado: ${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)} USDC`);
    console.log(`Ordenes bot  : ${open.length} abiertas`);
    if (config.mode === "paper") {
      const bals = db.getPaperBalances();
      console.log(
        `Saldos paper : ${bals.map((b) => `${b.currency}=${b.available.toFixed(6)} (${b.locked.toFixed(6)} bloq)`).join(" | ")}`,
      );
    }
    if (rungs.length > 0) {
      console.log("Tramos:");
      for (const r of rungs) {
        console.log(
          `  #${r.rungIndex} [${r.status}] entry=${r.entryPrice ?? "-"} buy=${r.buyExternalId ?? "-"} tp=${r.tpExternalId ?? "-"}`,
        );
      }
    }
  } finally {
    db.close();
  }
}

export async function cmdCancelBotOrders(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const db = new BotDatabase(config.dbPath);
  const rest = new RipioRestClient({
    baseUrl: config.ripioRestUrl,
    apiKey: config.ripioApiKey,
    apiSecret: config.ripioApiSecret,
    rateLimitRps: config.restRateLimitRps,
    logger,
  });

  try {
    const gateway = config.liveTrading
      ? config.ripioVenue === "wallet"
        ? new WalletLiveGateway({
            liveTrading: true,
            db,
            walletClient: new RipioWalletClient({
              baseUrl: config.ripioRestUrl,
              apiKey: config.ripioApiKey,
              apiSecret: config.ripioApiSecret,
              rateLimitRps: config.restRateLimitRps,
              logger,
            }),
            botIdPrefix: config.botIdPrefix,
            maxSlippagePct: config.walletMaxSlippagePct,
            logger,
          })
        : new LiveGateway({ liveTrading: true, restClient: rest, botIdPrefix: config.botIdPrefix })
      : new PaperGateway({
          db,
          botIdPrefix: config.botIdPrefix,
          initialUsdc: config.paperInitialUsdc,
          initialBtc: config.paperInitialBtc,
          makerFeePct: config.paperMakerFeePct,
        });

    const canceled = await gateway.cancelAllBotOrders(config.pair);
    console.log(`Canceladas ${canceled} ordenes del bot en modo ${config.mode}.`);
  } finally {
    db.close();
  }
}

export async function cmdBacktest(): Promise<void> {
  const config = loadConfig();
  console.log("=== bot_btc backtest (velas diarias reales Kraken/Coinbase) ===");
  const { candles, source } = await fetchClosedDailyCandles(config.regimeSmaPeriod + 30);
  console.log(`Fuente: ${source} | Velas cerradas: ${candles.length}`);

  const base = buildBacktestParamsFromConfig(config);
  const withRegime = runDipLadderBacktest({
    ...base,
    candles,
    useRegimeFilter: true,
    label: "DipLadder + SMA200",
  });
  const withoutRegime = runDipLadderBacktest({
    ...base,
    candles,
    useRegimeFilter: false,
    label: "DipLadder (sin filtro)",
  });
  const benchmark = runBuyAndHoldBenchmark(
    candles,
    base.initialUsdc,
    Math.min(base.smaPeriod, candles.length - 1),
  );

  console.log("");
  console.log(formatBacktestTable([withRegime, withoutRegime, benchmark]));
}

export async function cmdRun(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const db = new BotDatabase(config.dbPath);
  const restClient = new RipioRestClient({
    baseUrl: config.ripioRestUrl,
    apiKey: config.ripioApiKey,
    apiSecret: config.ripioApiSecret,
    rateLimitRps: config.restRateLimitRps,
    logger,
  });

  const engine = new BotEngine({
    config,
    db,
    restClient,
    logger,
    onRestartRequested: async () => {
      logger.info("Restart requested (mode switch); shutting down cleanly with exit code 42");
      await engine.shutdown();
      db.close();
      process.exit(42);
    },
  });

  let shuttingDown = false;
  const handleSignal = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "Received shutdown signal");
    await engine.shutdown();
    db.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void handleSignal("SIGINT"));
  process.on("SIGTERM", () => void handleSignal("SIGTERM"));

  await engine.start();
}
