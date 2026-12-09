import dotenv from "dotenv";
import { z } from "zod";
import type { BotMode, DipRungConfig } from "../domain/types.js";

export interface AppConfig {
  ripioApiKey: string;
  ripioApiSecret: string;
  ripioRestUrl: string;
  ripioWsUrl: string;
  ripioVenue: "wallet" | "trade";
  walletMaxSlippagePct: number;
  liveTrading: boolean;
  mode: BotMode;
  pair: string;
  botIdPrefix: string;
  maxCapitalUsdc: number;
  maxOpenOrders: number;
  maxDailyLossPct: number;
  cancelOnShutdown: boolean;
  rollingHighWindowHours: number;
  repriceThresholdPct: number;
  repriceCooldownMinutes: number;
  minEntryBelowBidPct: number;
  dipRungs: DipRungConfig[];
  regimeFilterEnabled: boolean;
  regimeSmaPeriod: number;
  regimeHysteresisPct: number;
  regimeBearMinDropPct: number;
  regimeRefreshHours: number;
  regimeCacheMaxAgeHours: number;
  paperInitialUsdc: number;
  paperInitialBtc: number;
  paperMakerFeePct: number;
  restRateLimitRps: number;
  dbPath: string;
  logLevel: string;
  telegramBotToken: string | null;
  telegramChatId: string | null;
}

export function parseDipRungs(raw: string): DipRungConfig[] {
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  if (parts.length < 1) {
    throw new Error("DIP_RUNGS must contain at least one rung");
  }

  const rungs: DipRungConfig[] = parts.map((part, index) => {
    const pieces = part.split(":").map((p) => p.trim());
    if (pieces.length !== 3) {
      throw new Error(`Invalid DIP_RUNGS entry "${part}". Expected <dropPct>:<weightPct>:<tpPct>`);
    }
    const rawDrop = Number(pieces[0]);
    const weightPct = Number(pieces[1]);
    const takeProfitPct = Number(pieces[2]);

    const dropPct = Math.abs(rawDrop);
    if (!Number.isFinite(dropPct) || dropPct <= 0 || dropPct >= 95) {
      throw new Error(`Invalid dropPct in rung "${part}"`);
    }
    if (!Number.isFinite(weightPct) || weightPct <= 0 || weightPct > 100) {
      throw new Error(`Invalid weightPct in rung "${part}"`);
    }
    if (!Number.isFinite(takeProfitPct) || takeProfitPct <= 0 || takeProfitPct > 100) {
      throw new Error(`Invalid takeProfitPct in rung "${part}"`);
    }
    return { index, dropPct, weightPct, takeProfitPct };
  });

  let prevDrop = 0;
  let totalWeight = 0;
  for (const r of rungs) {
    if (r.dropPct <= prevDrop) {
      throw new Error("DIP_RUNGS dropPct values must be strictly increasing in magnitude");
    }
    prevDrop = r.dropPct;
    totalWeight += r.weightPct;
  }

  if (totalWeight > 100.0001) {
    throw new Error(`DIP_RUNGS total weightPct (${totalWeight}%) cannot exceed 100%`);
  }

  return rungs;
}

const envSchema = z.object({
  RIPIO_API_KEY: z.string().optional().default(""),
  RIPIO_API_SECRET: z.string().optional().default(""),
  RIPIO_REST_URL: z.string().url().default("https://api.ripio.com"),
  RIPIO_WS_URL: z.string().url().default("wss://ws-stream.ripio.com"),
  RIPIO_VENUE: z.enum(["wallet", "trade"]).default("wallet"),
  WALLET_MAX_SLIPPAGE_PCT: z.coerce.number().nonnegative().max(5).default(0.8),
  LIVE_TRADING: z.string().optional().default("false"),
  PAIR: z.string().min(3).default("BTC_USDC"),
  BOT_ID_PREFIX: z
    .string()
    .regex(/^[a-zA-Z0-9_]{2,12}$/, "BOT_ID_PREFIX must be 2-12 alphanumeric/underscore chars")
    .default("botbtc"),
  MAX_CAPITAL_USDC: z.coerce.number().positive().min(2).default(100),
  MAX_OPEN_ORDERS: z.coerce.number().int().min(2).max(100).default(20),
  MAX_DAILY_LOSS_PCT: z.coerce.number().positive().max(50).default(3),
  CANCEL_ON_SHUTDOWN: z.string().optional().default("false"),
  ROLLING_HIGH_WINDOW_HOURS: z.coerce.number().positive().max(720).default(168),
  REPRICE_THRESHOLD_PCT: z.coerce.number().positive().max(10).default(0.5),
  REPRICE_COOLDOWN_MINUTES: z.coerce.number().nonnegative().max(1440).default(5),
  MIN_ENTRY_BELOW_BID_PCT: z.coerce.number().nonnegative().max(20).default(0.5),
  DIP_RUNGS: z.string().default("-3:15:2.5,-6:20:3.0,-10:30:4.0,-15:35:5.5"),
  REGIME_FILTER_ENABLED: z.string().optional().default("true"),
  REGIME_SMA_PERIOD: z.coerce.number().int().min(20).max(300).default(200),
  REGIME_HYSTERESIS_PCT: z.coerce.number().nonnegative().max(15).default(2),
  REGIME_BEAR_MIN_DROP_PCT: z.coerce.number().nonnegative().max(50).default(10),
  REGIME_REFRESH_HOURS: z.coerce.number().positive().max(48).default(6),
  REGIME_CACHE_MAX_AGE_HOURS: z.coerce.number().positive().max(168).default(48),
  PAPER_INITIAL_USDC: z.coerce.number().nonnegative().default(100),
  PAPER_INITIAL_BTC: z.coerce.number().nonnegative().default(0),
  PAPER_MAKER_FEE_PCT: z.coerce.number().nonnegative().max(5).default(0.25),
  REST_RATE_LIMIT_RPS: z.coerce.number().positive().max(10).default(0.9),
  DB_PATH: z.string().min(1).default("./data/bot.db"),
  LOG_LEVEL: z.string().default("info"),
  TELEGRAM_BOT_TOKEN: z.string().optional().default(""),
  TELEGRAM_CHAT_ID: z.string().optional().default(""),
});

export function parseConfig(rawEnv: Record<string, string | undefined>): AppConfig {
  const parsed = envSchema.parse(rawEnv);
  const liveTrading = parsed.LIVE_TRADING.trim().toLowerCase() === "true";
  const cancelOnShutdown = parsed.CANCEL_ON_SHUTDOWN.trim().toLowerCase() === "true";
  const regimeFilterEnabled = parsed.REGIME_FILTER_ENABLED.trim().toLowerCase() !== "false";

  if (liveTrading && (!parsed.RIPIO_API_KEY.trim() || !parsed.RIPIO_API_SECRET.trim())) {
    throw new Error("LIVE_TRADING=true requires non-empty RIPIO_API_KEY and RIPIO_API_SECRET");
  }

  const dipRungs = parseDipRungs(parsed.DIP_RUNGS);

  const tgToken = parsed.TELEGRAM_BOT_TOKEN.trim();
  const tgChatId = parsed.TELEGRAM_CHAT_ID.trim();

  return {
    ripioApiKey: parsed.RIPIO_API_KEY.trim(),
    ripioApiSecret: parsed.RIPIO_API_SECRET.trim(),
    ripioRestUrl: parsed.RIPIO_REST_URL.replace(/\/+$/, ""),
    ripioWsUrl: parsed.RIPIO_WS_URL,
    ripioVenue: parsed.RIPIO_VENUE,
    walletMaxSlippagePct: parsed.WALLET_MAX_SLIPPAGE_PCT,
    liveTrading,
    mode: liveTrading ? "live" : "paper",
    pair: parsed.PAIR.trim().toUpperCase(),
    botIdPrefix: parsed.BOT_ID_PREFIX,
    maxCapitalUsdc: parsed.MAX_CAPITAL_USDC,
    maxOpenOrders: parsed.MAX_OPEN_ORDERS,
    maxDailyLossPct: parsed.MAX_DAILY_LOSS_PCT,
    cancelOnShutdown,
    rollingHighWindowHours: parsed.ROLLING_HIGH_WINDOW_HOURS,
    repriceThresholdPct: parsed.REPRICE_THRESHOLD_PCT,
    repriceCooldownMinutes: parsed.REPRICE_COOLDOWN_MINUTES,
    minEntryBelowBidPct: parsed.MIN_ENTRY_BELOW_BID_PCT,
    dipRungs,
    regimeFilterEnabled,
    regimeSmaPeriod: parsed.REGIME_SMA_PERIOD,
    regimeHysteresisPct: parsed.REGIME_HYSTERESIS_PCT,
    regimeBearMinDropPct: parsed.REGIME_BEAR_MIN_DROP_PCT,
    regimeRefreshHours: parsed.REGIME_REFRESH_HOURS,
    regimeCacheMaxAgeHours: parsed.REGIME_CACHE_MAX_AGE_HOURS,
    paperInitialUsdc: parsed.PAPER_INITIAL_USDC,
    paperInitialBtc: parsed.PAPER_INITIAL_BTC,
    paperMakerFeePct: parsed.PAPER_MAKER_FEE_PCT,
    restRateLimitRps: parsed.REST_RATE_LIMIT_RPS,
    dbPath: parsed.DB_PATH,
    logLevel: parsed.LOG_LEVEL,
    telegramBotToken: tgToken && tgChatId ? tgToken : null,
    telegramChatId: tgToken && tgChatId ? tgChatId : null,
  };
}

export function loadConfig(): AppConfig {
  dotenv.config({ quiet: true });
  return parseConfig(process.env);
}
