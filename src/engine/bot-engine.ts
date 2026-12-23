import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import type { AppConfig } from "../config/env.js";
import { updateEnvFile } from "../config/env-file.js";
import { generateBotExternalId } from "../domain/precision.js";
import type {
  BotStatus,
  DipRungState,
  FillRecord,
  MacroRegimeSnapshot,
  MarketSnapshot,
  OrderRecord,
  PairRules,
  PublicTradeEvent,
  StrategyAction,
  TradingFees,
} from "../domain/types.js";
import type { ExecutionGateway } from "../execution/gateway.js";
import { LiveGateway } from "../execution/live-gateway.js";
import { PaperGateway } from "../execution/paper-gateway.js";
import { WalletLiveGateway } from "../execution/wallet-live-gateway.js";
import type { Logger } from "../logger.js";
import { MacroRegimeService } from "../regime/macro-regime.js";
import type { RipioRestClient } from "../ripio/rest-client.js";
import { RipioWalletClient } from "../ripio/wallet-client.js";
import { RipioWsClient, type WsOrderStatusEvent, type WsUserTradeEvent } from "../ripio/ws-client.js";
import {
  computeIsolatedBotEquityUsdc,
  MANUAL_LOT_RUNG_INDEX,
  RiskManager,
} from "../risk/risk-manager.js";
import type { BotDatabase } from "../storage/database.js";
import { DipLadderStrategy } from "../strategy/dip-ladder-strategy.js";
import { TelegramBot } from "../telegram/telegram-bot.js";
import { Reconciler } from "./reconciler.js";

export class BotEngine {
  private readonly config: AppConfig;
  private readonly db: BotDatabase;
  private readonly rest: RipioRestClient;
  private readonly walletClient: RipioWalletClient;
  private readonly logger: Logger;
  private readonly risk: RiskManager;
  private readonly strategy: DipLadderStrategy;
  private readonly regimeService: MacroRegimeService;
  private readonly gateway: ExecutionGateway;
  private readonly paperGateway: PaperGateway | null;
  private readonly walletLiveGateway: WalletLiveGateway | null;
  private readonly reconciler: Reconciler;
  private readonly ws: RipioWsClient;
  private readonly telegram: TelegramBot | null = null;

  private status: BotStatus = "stopped";
  private pairRules: PairRules | null = null;
  private fees: TradingFees | null = null;
  private latestMarket: MarketSnapshot | null = null;
  private regimeSnapshot: MacroRegimeSnapshot | null = null;
  private actionQueue: Promise<void> = Promise.resolve();
  private regimeTimer: NodeJS.Timeout | null = null;
  private alertCooldowns = new Map<string, number>();
  private pendingLiveCode: { code: string; expiresAtMs: number } | null = null;
  private readonly onRestartRequested: (() => Promise<void>) | undefined;

  constructor(params: {
    config: AppConfig;
    db: BotDatabase;
    restClient: RipioRestClient;
    logger: Logger;
    onRestartRequested?: () => Promise<void>;
  }) {
    this.config = params.config;
    this.db = params.db;
    this.rest = params.restClient;
    this.logger = params.logger;
    this.onRestartRequested = params.onRestartRequested;
    this.risk = new RiskManager();
    this.walletClient = new RipioWalletClient({
      baseUrl: this.config.ripioRestUrl,
      apiKey: this.config.ripioApiKey,
      apiSecret: this.config.ripioApiSecret,
      rateLimitRps: this.config.restRateLimitRps,
      logger: this.logger,
    });

    this.regimeService = new MacroRegimeService({
      enabled: this.config.regimeFilterEnabled,
      smaPeriod: this.config.regimeSmaPeriod,
      hysteresisPct: this.config.regimeHysteresisPct,
      refreshHours: this.config.regimeRefreshHours,
      cacheMaxAgeHours: this.config.regimeCacheMaxAgeHours,
      db: this.db,
      logger: this.logger,
    });

    if (this.config.liveTrading) {
      this.paperGateway = null;
      if (this.config.ripioVenue === "wallet") {
        this.walletLiveGateway = new WalletLiveGateway({
          liveTrading: true,
          db: this.db,
          walletClient: this.walletClient,
          botIdPrefix: this.config.botIdPrefix,
          maxSlippagePct: this.config.walletMaxSlippagePct,
          logger: this.logger,
        });
        this.gateway = this.walletLiveGateway;
      } else {
        this.walletLiveGateway = null;
        this.gateway = new LiveGateway({
          liveTrading: true,
          restClient: this.rest,
          botIdPrefix: this.config.botIdPrefix,
        });
      }
    } else {
      this.walletLiveGateway = null;
      this.paperGateway = new PaperGateway({
        db: this.db,
        botIdPrefix: this.config.botIdPrefix,
        initialUsdc: this.config.paperInitialUsdc,
        initialBtc: this.config.paperInitialBtc,
        makerFeePct: this.config.paperMakerFeePct,
      });
      this.gateway = this.paperGateway;
    }

    this.strategy = new DipLadderStrategy({
      rungs: this.config.dipRungs,
      maxCapitalUsdc: this.config.maxCapitalUsdc,
      repriceThresholdPct: this.config.repriceThresholdPct,
      repriceCooldownMinutes: this.config.repriceCooldownMinutes,
      minEntryBelowBidPct: this.config.minEntryBelowBidPct,
      bearMinDropPct: this.config.regimeBearMinDropPct,
      makerFeePct: this.config.paperMakerFeePct,
    });

    this.reconciler = new Reconciler({
      db: this.db,
      gateway: this.gateway,
      botIdPrefix: this.config.botIdPrefix,
      logger: this.logger,
    });

    this.ws = new RipioWsClient({
      wsUrl: this.config.ripioWsUrl,
      pair: this.config.pair,
      subscribePrivate: this.config.liveTrading && this.config.ripioVenue === "trade",
      restClient: this.rest,
      logger: this.logger,
    });

    if (this.config.telegramBotToken && this.config.telegramChatId) {
      this.telegram = new TelegramBot({
        token: this.config.telegramBotToken,
        chatId: this.config.telegramChatId,
        logger: this.logger,
        handlers: {
          onStatus: () => Promise.resolve(this.formatStatusText()),
          onBalance: () => this.formatBalanceText(),
          onOrders: () => this.formatOrdersText(),
          onPause: () => this.pause("Telegram /pause"),
          onResume: () => this.resume("Telegram /resume"),
          onCancelBotOrders: () => this.cancelBotOrdersCommand(),
          onRequestLive: () => this.requestLiveMode(),
          onConfirmLive: (code: string) => this.confirmLiveMode(code),
          onSwitchPaper: () => this.switchToPaperMode(),
          onSetTp: (priceArg: string) => this.setManualTpPrice(priceArg),
          onSetConservative: () => this.setRiskProfile("conservative"),
          onSetAggressive: () => this.setRiskProfile("aggressive"),
        },
      });
    }
  }

  private enqueue(fn: () => Promise<void>): Promise<void> {
    const task = this.actionQueue.then(fn).catch((err) => {
      this.logger.error({ err }, "Error in serialized engine task");
    });
    this.actionQueue = task;
    return task;
  }

  async start(): Promise<void> {
    this.logger.info(
      { mode: this.config.mode, pair: this.config.pair },
      "Starting bot_btc engine",
    );

    const clock = await this.rest.syncClock();
    this.walletClient.setClockOffsetMs(clock.offsetMs);
    this.pairRules = await this.rest.getPairRules(this.config.pair);
    this.fees = await this.gateway.getFees();
    this.risk.validateStartup(
      this.config.dipRungs,
      this.pairRules,
      this.fees,
      this.config.maxCapitalUsdc,
    );

    const ticker = await this.rest.getPublicTicker(this.config.pair);
    this.latestMarket = ticker;
    this.db.recordPriceSample(this.config.pair, ticker.high24h, Date.now() - 60_000);
    this.db.recordPriceSample(this.config.pair, ticker.last, Date.now());
    this.paperGateway?.updateMarket(ticker);

    this.regimeSnapshot = await this.regimeService.refreshIfNeeded(true);
    this.logger.info({ regime: this.regimeSnapshot }, "Macro regime initialized");

    await this.reconcileAndRecover();

    this.status = "running";
    this.db.setState("bot_status", this.status);
    this.db.recordEvent("info", "lifecycle", `Bot started in ${this.config.mode} mode`, {
      pair: this.config.pair,
      regime: this.regimeSnapshot.regime,
    });

    this.wireEvents();
    this.ws.start();
    this.telegram?.start();

    this.regimeTimer = setInterval(() => {
      void this.enqueue(async () => {
        try {
          const clock = await this.rest.syncClock();
          this.walletClient.setClockOffsetMs(clock.offsetMs);
        } catch (err) {
          this.logger.warn(
            { err: err instanceof Error ? err.message : String(err) },
            "Periodic clock sync failed",
          );
        }
        this.db.pruneOldPriceSamples(this.config.pair, this.config.rollingHighWindowHours + 24);
        const prev = this.regimeSnapshot?.regime;
        this.regimeSnapshot = await this.regimeService.refreshIfNeeded(false);
        if (prev && prev !== this.regimeSnapshot.regime) {
          await this.notify(
            `Cambio de regimen macro: ${prev} -> ${this.regimeSnapshot.regime} (cierre: ${this.regimeSnapshot.lastClose.toFixed(2)}, SMA200: ${this.regimeSnapshot.sma200.toFixed(2)})`,
          );
        }
      });
    }, 30 * 60_000);

    // Run initial evaluation
    await this.enqueue(() => this.evaluateTick());

    await this.notify(
      `bot_btc iniciado [${this.config.mode.toUpperCase()}] en ${this.config.pair} | Regimen: ${this.regimeSnapshot.regime} | Precio: ${ticker.last.toFixed(2)}`,
    );
  }

  async shutdown(): Promise<void> {
    this.logger.info("Shutting down bot_btc engine...");
    if (this.regimeTimer) {
      clearInterval(this.regimeTimer);
      this.regimeTimer = null;
    }
    this.ws.stop();
    this.telegram?.stop();

    await this.enqueue(async () => {
      if (this.config.cancelOnShutdown) {
        const canceled = await this.gateway.cancelAllBotOrders(this.config.pair);
        this.logger.info({ canceled }, "Canceled bot orders on shutdown");
      }
      this.status = "stopped";
      this.db.setState("bot_status", this.status);
    });
  }

  private wireEvents(): void {
    this.paperGateway?.setOnFill((notif) => {
      void this.enqueue(() =>
        this.handleFill({
          order: notif.order,
          executedAmount: notif.fill.amount,
          avgPrice: notif.fill.price,
          fee: notif.fill.fee,
          feeCurrency: notif.fill.feeCurrency,
          tradeId: notif.fill.id,
          nowMs: Date.now(),
        }),
      );
    });

    this.walletLiveGateway?.setOnFill((notif) => {
      void this.enqueue(() =>
        this.handleFill({
          order: notif.order,
          executedAmount: notif.executedAmount,
          avgPrice: notif.avgPrice,
          fee: notif.fee,
          feeCurrency: notif.feeCurrency,
          tradeId: notif.tradeId,
          nowMs: Date.now(),
        }),
      );
    });

    this.ws.on("ticker", (snapshot: MarketSnapshot) => {
      void this.enqueue(async () => {
        this.latestMarket = snapshot;
        this.db.recordPriceSample(snapshot.pair, snapshot.last, snapshot.timestampMs);
        this.paperGateway?.processMarketTick(snapshot);
        await this.walletLiveGateway?.processMarketTick(snapshot);
        await this.evaluateTick();
      });
    });

    this.ws.on("trade", (trade: PublicTradeEvent) => {
      void this.enqueue(async () => {
        this.db.recordPriceSample(trade.pair, trade.price, trade.timestampMs);
        this.paperGateway?.processPublicTrade(trade);
        await this.walletLiveGateway?.processPublicTrade(trade);
      });
    });

    this.ws.on("orderStatus", (evt: WsOrderStatusEvent) => {
      if (evt.status === "executed_completely") {
        void this.enqueue(async () => {
          const local =
            (evt.externalId ? this.db.getOrderByExternalId(evt.externalId) : null) ??
            this.db.getOrderByExchangeId(evt.exchangeId);
          if (!local || local.status === "executed_completely") return;

          const updated: OrderRecord = {
            ...local,
            status: "executed_completely",
            executedAmount: evt.executedAmount || local.amount,
            remainingAmount: 0,
            updatedAt: new Date().toISOString(),
          };
          this.db.upsertOrder(updated);

          const feeRate = (this.fees?.buyMakerPct ?? 0.25) / 100;
          const avgPrice = evt.avgPrice || local.price;
          const fee =
            local.side === "buy"
              ? updated.executedAmount * feeRate
              : updated.executedAmount * avgPrice * feeRate;
          const feeCurrency = local.side === "buy" ? "BTC" : "USDC";

          await this.handleFill({
            order: updated,
            executedAmount: updated.executedAmount,
            avgPrice,
            fee,
            feeCurrency,
            tradeId: `ws-${evt.exchangeId}`,
            nowMs: Date.now(),
          });
        });
      }
    });

    this.ws.on("userTrade", (evt: WsUserTradeEvent) => {
      this.logger.info({ trade: evt }, "Live user_trade received");
    });

    this.ws.on("reconnected", () => {
      void this.enqueue(async () => {
        this.logger.info("WS reconnected; running reconciliation");
        await this.reconcileAndRecover();
        await this.evaluateTick();
      });
    });
  }

  private async reconcileAndRecover(): Promise<void> {
    const res = await this.reconciler.reconcile(this.config.pair);
    for (const filled of res.filledOffline) {
      const feeRate = (this.fees?.buyMakerPct ?? 0.25) / 100;
      const fee =
        filled.side === "buy"
          ? filled.executedAmount * feeRate
          : filled.executedAmount * filled.price * feeRate;
      await this.handleFill({
        order: filled,
        executedAmount: filled.executedAmount || filled.amount,
        avgPrice: filled.price,
        fee,
        feeCurrency: filled.side === "buy" ? "BTC" : "USDC",
        tradeId: `reconcile-${filled.externalId}`,
        nowMs: Date.now(),
      });
    }
  }

  private async evaluateTick(): Promise<void> {
    if (this.status !== "running" || !this.latestMarket || !this.pairRules) {
      return;
    }

    const nowMs = Date.now();
    const rollingHigh =
      this.db.getRollingHigh(this.config.pair, this.config.rollingHighWindowHours, nowMs) ??
      Math.max(this.latestMarket.high24h, this.latestMarket.last);
    this.db.setState("rolling_high", { pair: this.config.pair, rollingHigh, updatedAtMs: nowMs });

    const openOrders = await this.gateway.getOpenBotOrders(this.config.pair);
    const rungStates = this.db.getRungStates(this.config.mode);
    const balances = await this.gateway.getBalances();
    const availableUsdc = balances.find((b) => b.currency === "USDC")?.available ?? 0;

    // Daily kill-switch check (strictly isolated to bot budget + bot TP_OPEN lots)
    const todayKey = new Date(nowMs).toISOString().slice(0, 10);
    const dayStartKey = `day_start_equity_${this.config.mode}_${todayKey}`;
    const currentEquity = computeIsolatedBotEquityUsdc(
      this.config.maxCapitalUsdc,
      rungStates,
      this.latestMarket.last,
    );

    const dayStartBudgetKey = `day_start_budget_${this.config.mode}_${todayKey}`;
    let dayStartEquity = this.db.getState<number>(dayStartKey);
    const storedBudget = this.db.getState<number>(dayStartBudgetKey);
    if (dayStartEquity === null || storedBudget !== this.config.maxCapitalUsdc) {
      dayStartEquity = currentEquity;
      this.db.setState(dayStartKey, dayStartEquity);
      this.db.setState(dayStartBudgetKey, this.config.maxCapitalUsdc);
    }

    const kill = this.risk.evaluateDailyKillSwitch({
      currentEquityUsdc: currentEquity,
      dayStartEquityUsdc: dayStartEquity,
      maxDailyLossPct: this.config.maxDailyLossPct,
    });

    if (kill.triggered) {
      this.status = "halted_risk";
      this.db.setState("bot_status", this.status);
      // Cancel ONLY unfilled BUY orders; NEVER cancel TP_OPEN sell orders
      for (const o of openOrders) {
        if (o.side === "buy") {
          await this.gateway.cancelBotOrder(o);
          this.db.upsertOrder({
            ...o,
            status: "canceled",
            updatedAt: new Date().toISOString(),
          });
          if (o.gridLevelIndex !== null) {
            const existingRung = rungStates.find((r) => r.rungIndex === o.gridLevelIndex);
            if (existingRung && existingRung.status === "BUY_OPEN") {
              this.db.upsertRungState(this.config.mode, {
                ...existingRung,
                status: "IDLE",
                buyExternalId: null,
                updatedAt: new Date().toISOString(),
              });
            }
          }
        }
      }
      await this.notify(
        `KILL-SWITCH diario activado (-${kill.drawdownPct.toFixed(2)}% >= ${this.config.maxDailyLossPct}%). Compras canceladas; ventas TP abiertas se mantienen.`,
      );
      return;
    }

    const actions = this.strategy.evaluateMarket({
      nowMs,
      market: this.latestMarket,
      rollingHigh,
      regime: this.regimeSnapshot?.regime ?? "BULL",
      regimeFilterEnabled: this.config.regimeFilterEnabled,
      pairRules: this.pairRules,
      openOrders,
      rungStates,
      availableUsdc,
    });

    await this.executeActions(actions, openOrders, rungStates, availableUsdc);
  }

  private async executeActions(
    actions: StrategyAction[],
    openOrders: OrderRecord[],
    rungStates: DipRungState[],
    availableUsdc: number,
  ): Promise<void> {
    if (!this.pairRules) return;

    for (const action of actions) {
      if (action.type === "alert") {
        const lastAt = this.alertCooldowns.get(action.key) ?? 0;
        if (Date.now() - lastAt > 6 * 3_600_000) {
          this.alertCooldowns.set(action.key, Date.now());
          this.logger.warn({ key: action.key }, action.message);
          await this.notify(action.message);
        }
        continue;
      }

      if (action.type === "cancel_order") {
        const target = openOrders.find((o) => o.externalId === action.externalId);
        if (target) {
          await this.gateway.cancelBotOrder(target);
          this.db.upsertOrder({
            ...target,
            status: "canceled",
            updatedAt: new Date().toISOString(),
          });
          const existingRung = rungStates.find((r) => r.rungIndex === action.rungIndex);
          if (existingRung && existingRung.status === "BUY_OPEN") {
            this.db.upsertRungState(this.config.mode, {
              ...existingRung,
              status: "IDLE",
              buyExternalId: null,
              lastRepriceAtMs: Date.now(),
              updatedAt: new Date().toISOString(),
            });
          }
          this.logger.info({ externalId: target.externalId, reason: action.reason }, "Order canceled");
        }
        continue;
      }

      if (action.type === "place_limit_buy") {
        const check = this.risk.canPlaceBuy(action.price, action.amount, {
          maxCapitalUsdc: this.config.maxCapitalUsdc,
          maxOpenOrders: this.config.maxOpenOrders,
          maxDailyLossPct: this.config.maxDailyLossPct,
          pairRules: this.pairRules,
          openOrders,
          rungStates,
          availableUsdc,
        });
        if (!check.allowed) {
          this.logger.debug({ reason: check.reason, rung: action.rungIndex }, "Buy blocked by RiskManager");
          continue;
        }

        const externalId = generateBotExternalId(this.config.botIdPrefix);
        const placed = await this.gateway.placeLimitOrder({
          externalId,
          pair: this.config.pair,
          side: "buy",
          amount: action.amount,
          price: action.price,
          postOnly: true,
          rungIndex: action.rungIndex,
        });
        this.db.upsertOrder(placed);
        this.db.upsertRungState(this.config.mode, {
          rungIndex: action.rungIndex,
          status: "BUY_OPEN",
          buyExternalId: placed.externalId,
          tpExternalId: null,
          entryPrice: null,
          entryAmountBtc: null,
          entryQuoteCost: null,
          lastRepriceAtMs: Date.now(),
          updatedAt: new Date().toISOString(),
        });
        this.logger.info(
          { rung: action.rungIndex, price: action.price, amount: action.amount, externalId },
          action.reason,
        );
        continue;
      }

      if (action.type === "place_limit_sell") {
        const externalId = generateBotExternalId(this.config.botIdPrefix);
        const placed = await this.gateway.placeLimitOrder({
          externalId,
          pair: this.config.pair,
          side: "sell",
          amount: action.amount,
          price: action.price,
          postOnly: true,
          rungIndex: action.rungIndex,
        });
        this.db.upsertOrder(placed);
        const existingRung = this.db
          .getRungStates(this.config.mode)
          .find((r) => r.rungIndex === action.rungIndex);
        if (existingRung) {
          this.db.upsertRungState(this.config.mode, {
            ...existingRung,
            status: "TP_OPEN",
            tpExternalId: placed.externalId,
            updatedAt: new Date().toISOString(),
          });
        }
        this.logger.info(
          { rung: action.rungIndex, price: action.price, amount: action.amount, externalId },
          action.reason,
        );
      }
    }
  }

  private async handleFill(params: {
    order: OrderRecord;
    executedAmount: number;
    avgPrice: number;
    fee: number;
    feeCurrency: string;
    tradeId: string;
    nowMs: number;
  }): Promise<void> {
    if (!this.pairRules) return;

    const rungStates = this.db.getRungStates(this.config.mode);
    let result: ReturnType<DipLadderStrategy["onOrderFilled"]>;

    if (params.order.gridLevelIndex === MANUAL_LOT_RUNG_INDEX && params.order.side === "sell") {
      const existing = rungStates.find((r) => r.rungIndex === MANUAL_LOT_RUNG_INDEX);
      const entryCost = existing?.entryQuoteCost ?? params.avgPrice * params.executedAmount;
      const netProceeds = params.avgPrice * params.executedAmount - (params.feeCurrency === "USDC" ? params.fee : 0);
      const realizedPnlUsdc = netProceeds - entryCost;
      result = {
        actions: [],
        realizedPnlUsdc,
        updatedRung: {
          rungIndex: MANUAL_LOT_RUNG_INDEX,
          status: "IDLE",
          buyExternalId: null,
          tpExternalId: null,
          entryPrice: null,
          entryAmountBtc: null,
          entryQuoteCost: null,
          lastRepriceAtMs: 0,
          updatedAt: new Date(params.nowMs).toISOString(),
        },
      };
    } else {
      result = this.strategy.onOrderFilled(
        {
          order: params.order,
          executedAmount: params.executedAmount,
          avgPrice: params.avgPrice,
          fee: params.fee,
          feeCurrency: params.feeCurrency,
          pairRules: this.pairRules,
          nowMs: params.nowMs,
        },
        rungStates,
      );
    }

    if (result.updatedRung) {
      this.db.upsertRungState(this.config.mode, result.updatedRung);
    }

    const fillRecord: FillRecord = {
      id: `fill-${params.tradeId}`,
      exchangeTradeId: params.tradeId,
      externalId: params.order.externalId,
      exchangeOrderId: params.order.exchangeId,
      mode: this.config.mode,
      pair: params.order.pair,
      side: params.order.side,
      price: params.avgPrice,
      amount: params.executedAmount,
      quoteValue: params.avgPrice * params.executedAmount,
      fee: params.fee,
      feeCurrency: params.feeCurrency,
      realizedPnlUsdc: result.realizedPnlUsdc ?? null,
      executedAt: new Date(params.nowMs).toISOString(),
    };
    this.db.insertFill(fillRecord);

    const openOrders = await this.gateway.getOpenBotOrders(this.config.pair);
    const balances = await this.gateway.getBalances();
    const availableUsdc = balances.find((b) => b.currency === "USDC")?.available ?? 0;

    await this.executeActions(
      result.actions,
      openOrders,
      this.db.getRungStates(this.config.mode),
      availableUsdc,
    );

    const pnlSuffix =
      result.realizedPnlUsdc !== undefined
        ? ` | PnL neto: ${result.realizedPnlUsdc >= 0 ? "+" : ""}${result.realizedPnlUsdc.toFixed(2)} USDC`
        : "";
    await this.notify(
      `FILL ${params.order.side.toUpperCase()} ${params.order.pair}: ${params.executedAmount} @ ${params.avgPrice.toFixed(2)}${pnlSuffix}`,
    );
  }

  private async pause(reason: string): Promise<string> {
    return this.enqueue(async () => {
      this.status = "paused";
      this.db.setState("bot_status", this.status);
      this.logger.info({ reason }, "Bot paused");
    }).then(() => "Bot pausado: no se abriran nuevas compras (TPs siguen activos).");
  }

  private async resume(reason: string): Promise<string> {
    return this.enqueue(async () => {
      this.status = "running";
      this.db.setState("bot_status", this.status);
      this.logger.info({ reason }, "Bot resumed");
      await this.evaluateTick();
    }).then(() => "Bot reanudado.");
  }

  private async cancelBotOrdersCommand(): Promise<string> {
    let count = 0;
    await this.enqueue(async () => {
      count = await this.gateway.cancelAllBotOrders(this.config.pair);
      for (const r of this.db.getRungStates(this.config.mode)) {
        if (r.status === "BUY_OPEN") {
          this.db.upsertRungState(this.config.mode, {
            ...r,
            status: "IDLE",
            buyExternalId: null,
            updatedAt: new Date().toISOString(),
          });
        }
      }
    });
    return `Se cancelaron ${count} ordenes del bot.`;
  }

  private async requestLiveMode(): Promise<string> {
    if (this.config.mode === "live") {
      return "El bot ya esta operando en modo LIVE.";
    }
    if (!this.config.ripioApiKey || !this.config.ripioApiSecret) {
      return "No se puede activar LIVE: faltan RIPIO_API_KEY o RIPIO_API_SECRET en .env.";
    }

    try {
      const clock = await this.rest.syncClock();
      this.walletClient.setClockOffsetMs(clock.offsetMs);
      const rules = await this.rest.getPairRules(this.config.pair);

      let usdc = 0;
      let btc = 0;
      let feeSummary = "";
      let extraNote = "";

      if (this.config.ripioVenue === "wallet") {
        await this.walletClient.getAccount();
        const balances = await this.walletClient.getBalances();
        usdc = balances.find((b) => b.currency === "USDC")?.available ?? 0;
        btc = balances.find((b) => b.currency === "BTC")?.available ?? 0;

        const qBuy = await this.walletClient.createSwapQuote({
          fromCurrency: "USDC",
          toCurrency: "BTC",
          amountCurrency: "USDC",
          amount: "15",
        });
        const qSell = await this.walletClient.createSwapQuote({
          fromCurrency: "BTC",
          toCurrency: "USDC",
          amountCurrency: "BTC",
          amount: "0.0005",
        });
        const roundTripPct =
          qBuy.invertedRate > 0 ? ((qBuy.invertedRate - qSell.rate) / qBuy.invertedRate) * 100 : 1.6;
        const fees = {
          buyMakerPct: roundTripPct / 2,
          buyTakerPct: roundTripPct / 2,
          sellMakerPct: roundTripPct / 2,
          sellTakerPct: roundTripPct / 2,
        };
        this.risk.validateStartup(this.config.dipRungs, rules, fees, this.config.maxCapitalUsdc);
        feeSummary = `Spread Wallet ida+vuelta: ~${roundTripPct.toFixed(2)}%`;
        if (usdc < 1) {
          extraNote =
            "\nNota: tienes 0 USDC en Ripio Wallet; el bot esperara hasta que conviertas USDC en la app.";
        }
      } else {
        const balances = await this.rest.getBalances();
        const fees = await this.rest.getTradingFees();
        this.risk.validateStartup(this.config.dipRungs, rules, fees, this.config.maxCapitalUsdc);
        await this.rest.getOpenOrders(this.config.pair);
        await this.rest.createWsTicket();
        usdc = balances.find((b) => b.currency === "USDC")?.available ?? 0;
        btc = balances.find((b) => b.currency === "BTC")?.available ?? 0;
        feeSummary = `Fees maker: buy=${fees.buyMakerPct}% sell=${fees.sellMakerPct}%`;
      }

      const code = randomBytes(3).toString("hex").toUpperCase();
      this.pendingLiveCode = { code, expiresAtMs: Date.now() + 60_000 };

      return [
        `Pre-chequeo Ripio (${this.config.ripioVenue.toUpperCase()}) OK para modo LIVE:`,
        `Saldo real: ${usdc.toFixed(2)} USDC | ${btc.toFixed(8)} BTC`,
        `Presupuesto bot: ${this.config.maxCapitalUsdc} USDC`,
        feeSummary + extraNote,
        "",
        "Para activar DINERO REAL envia en los proximos 60s:",
        `/confirm_live ${code}`,
      ].join("\n");
    } catch (err) {
      this.pendingLiveCode = null;
      const msg = err instanceof Error ? err.message : String(err);
      return `No se puede activar LIVE: ${msg}. Verifica tus API keys en .env y prueba con npm run doctor.`;
    }
  }

  private async confirmLiveMode(code: string): Promise<string> {
    const pending = this.pendingLiveCode;
    this.pendingLiveCode = null;

    if (!pending || Date.now() > pending.expiresAtMs) {
      return "Codigo expirado o inexistente. Envia /live para generar uno nuevo.";
    }
    if (code.trim().toUpperCase() !== pending.code) {
      return "Codigo incorrecto. Envia /live para generar un codigo nuevo.";
    }

    updateEnvFile(resolve(process.cwd(), ".env"), "LIVE_TRADING", "true");
    this.db.recordEvent("warn", "mode_switch", "Switched LIVE_TRADING=true via Telegram");

    setTimeout(() => {
      void this.onRestartRequested?.();
    }, 800);

    return "LIVE_TRADING=true guardado en .env. Reiniciando bot en modo LIVE...";
  }

  private async switchToPaperMode(): Promise<string> {
    if (this.config.mode === "paper") {
      return "El bot ya esta operando en modo PAPER.";
    }

    const open = await this.gateway.getOpenBotOrders(this.config.pair).catch(() => []);
    updateEnvFile(resolve(process.cwd(), ".env"), "LIVE_TRADING", "false");
    this.db.recordEvent("info", "mode_switch", "Switched LIVE_TRADING=false via Telegram", {
      openLiveOrders: open.length,
    });

    setTimeout(() => {
      void this.onRestartRequested?.();
    }, 800);

    return `LIVE_TRADING=false guardado en .env (ordenes live abiertas intactas: ${open.length}). Reiniciando en modo PAPER...`;
  }

  private async setManualTpPrice(priceArg: string): Promise<string> {
    const requested = Number(priceArg);
    if (!Number.isFinite(requested) || requested <= 0) {
      return "Uso: /set_tp <PRECIO> (ej: /set_tp 50000)";
    }

    const openOrders = await this.gateway.getOpenBotOrders(this.config.pair);
    const manualOrder = openOrders.find(
      (o) => o.gridLevelIndex === MANUAL_LOT_RUNG_INDEX && o.side === "sell",
    );
    if (!manualOrder) {
      return "No hay un lote manual de BTC abierto para ajustar.";
    }

    const rung = this.db
      .getRungStates(this.config.mode)
      .find((r) => r.rungIndex === MANUAL_LOT_RUNG_INDEX);
    const entryCost = rung?.entryQuoteCost ?? 0;
    const minPrice =
      entryCost > 0 && manualOrder.remainingAmount > 0
        ? Math.ceil((entryCost / manualOrder.remainingAmount) * 1.005)
        : 1;

    if (requested < minPrice) {
      return `Precio rechazado: debe ser >= $${minPrice} para garantizar ganancia neta.`;
    }

    const tick = this.pairRules?.priceTick ?? 0.01;
    const newPrice = Math.round(requested / tick) * tick;
    this.db.upsertOrder({
      ...manualOrder,
      price: newPrice,
      updatedAt: new Date().toISOString(),
    });

    const estUsdc = newPrice * manualOrder.remainingAmount;
    const estProfit = estUsdc - entryCost;
    return `Take-Profit de tu BTC actualizado a $${newPrice.toFixed(2)} (${manualOrder.remainingAmount} BTC -> ~$${estUsdc.toFixed(2)} USDC, ganancia est. +$${estProfit.toFixed(2)}).`;
  }

  private async setRiskProfile(profile: "conservative" | "aggressive"): Promise<string> {
    const targetDrop = profile === "conservative" ? 10 : 3;
    updateEnvFile(resolve(process.cwd(), ".env"), "REGIME_BEAR_MIN_DROP_PCT", String(targetDrop));

    await this.enqueue(async () => {
      this.strategy.setBearMinDropPct(targetDrop);
      this.db.recordEvent(
        "info",
        "profile_switch",
        `Switched risk profile to ${profile} (bearMinDropPct=${targetDrop})`,
      );
      await this.evaluateTick();
    });

    const open = await this.gateway.getOpenBotOrders(this.config.pair).catch(() => []);
    const label = profile === "conservative" ? "CONSERVADOR" : "AGRESIVO";
    const rungsDesc = profile === "conservative" ? "-10% y -15%" : "-3%, -6%, -10% y -15%";
    const maxPct = profile === "conservative" ? "65%" : "100%";

    return [
      `Perfil cambiado a ${label} (guardado en .env).`,
      `Tramos activos en BEAR: ${rungsDesc}`,
      `Presupuesto: ${this.config.maxCapitalUsdc} USDC (max en juego en BEAR: ${maxPct})`,
      `Ordenes abiertas del bot: ${open.length} (ventas TP_OPEN intactas).`,
    ].join("\n");
  }

  private formatStatusText(): string {
    const pnl = this.db.getTotalRealizedPnl(this.config.mode);
    const regime = this.regimeSnapshot?.regime ?? "N/A";
    const price = this.latestMarket?.last.toFixed(2) ?? "N/A";
    const rungs = this.db.getRungStates(this.config.mode);
    const active = rungs.filter((r) => r.status !== "IDLE").length;
    const minDrop = this.strategy.getBearMinDropPct();
    const profileLabel = minDrop <= 3 ? "AGRESIVO" : "CONSERVADOR";
    return `bot_btc [${this.config.mode.toUpperCase()}]\nEstado: ${this.status}\nPerfil: ${profileLabel} (min BEAR -${minDrop}%)\nPresupuesto: ${this.config.maxCapitalUsdc} USDC\nPar: ${this.config.pair} @ ${price}\nRegimen macro: ${regime}\nTramos activos: ${active}/${this.config.dipRungs.length}\nPnL realizado: ${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)} USDC`;
  }

  private async formatBalanceText(): Promise<string> {
    const balances = await this.gateway.getBalances();
    const usdc = balances.find((b) => b.currency === "USDC");
    const btc = balances.find((b) => b.currency === "BTC");
    return `Saldos [${this.config.mode}]:\nUSDC: ${(usdc?.available ?? 0).toFixed(2)} disp / ${(usdc?.locked ?? 0).toFixed(2)} bloq\nBTC: ${(btc?.available ?? 0).toFixed(8)} disp / ${(btc?.locked ?? 0).toFixed(8)} bloq`;
  }

  private async formatOrdersText(): Promise<string> {
    const open = await this.gateway.getOpenBotOrders(this.config.pair);
    if (open.length === 0) return "No hay ordenes abiertas del bot.";
    return open
      .map((o) => `${o.side.toUpperCase()} ${o.amount} @ ${o.price.toFixed(2)} (${o.externalId})`)
      .join("\n");
  }

  private async notify(text: string): Promise<void> {
    if (this.telegram) {
      await this.telegram.sendMessage(text);
    }
  }
}
