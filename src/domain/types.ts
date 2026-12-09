export type BotMode = "paper" | "live";

export type BotStatus = "running" | "paused" | "halted_risk" | "stopped";

export type OrderSide = "buy" | "sell";

export type OrderType = "limit" | "market";

export type OrderStatus =
  | "open"
  | "executed_partially"
  | "executed_completely"
  | "canceled";

export type MacroRegime = "BULL" | "BEAR";

export type RungStatus = "IDLE" | "BUY_OPEN" | "TP_OPEN";

export interface PairRules {
  symbol: string;
  base: string;
  quote: string;
  minAmount: number;
  minValue: number;
  priceTick: number;
  amountTick: number;
  enabled: boolean;
}

export interface MarketSnapshot {
  pair: string;
  bid: number;
  ask: number;
  last: number;
  high24h: number;
  low24h: number;
  timestampMs: number;
}

export interface PublicTradeEvent {
  id: string;
  pair: string;
  price: number;
  amount: number;
  takerSide: OrderSide;
  timestampMs: number;
}

export interface OrderRecord {
  externalId: string;
  exchangeId: string | null;
  mode: BotMode;
  pair: string;
  side: OrderSide;
  type: OrderType;
  price: number;
  amount: number;
  executedAmount: number;
  remainingAmount: number;
  status: OrderStatus;
  gridLevelIndex: number | null;
  postOnly: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface FillRecord {
  id: string;
  exchangeTradeId: string | null;
  externalId: string;
  exchangeOrderId: string | null;
  mode: BotMode;
  pair: string;
  side: OrderSide;
  price: number;
  amount: number;
  quoteValue: number;
  fee: number;
  feeCurrency: string;
  realizedPnlUsdc: number | null;
  executedAt: string;
}

export interface BalanceEntry {
  currency: string;
  available: number;
  locked: number;
}

export interface TradingFees {
  buyMakerPct: number;
  buyTakerPct: number;
  sellMakerPct: number;
  sellTakerPct: number;
}

export interface DipRungConfig {
  index: number;
  dropPct: number;
  weightPct: number;
  takeProfitPct: number;
}

export interface DipRungState {
  rungIndex: number;
  status: RungStatus;
  buyExternalId: string | null;
  tpExternalId: string | null;
  entryPrice: number | null;
  entryAmountBtc: number | null;
  entryQuoteCost: number | null;
  lastRepriceAtMs: number;
  updatedAt: string;
}

export interface DailyCandle {
  openTimeMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface MacroRegimeSnapshot {
  regime: MacroRegime;
  sma200: number;
  lastClose: number;
  lastCandleTimeMs: number;
  updatedAtMs: number;
  source: "kraken" | "coinbase" | "cache" | "failsafe";
  stale: boolean;
  reason: string;
}

export type StrategyAction =
  | {
      type: "place_limit_buy";
      rungIndex: number;
      price: number;
      amount: number;
      reason: string;
    }
  | {
      type: "place_limit_sell";
      rungIndex: number;
      price: number;
      amount: number;
      reason: string;
    }
  | {
      type: "cancel_order";
      externalId: string;
      rungIndex: number;
      reason: string;
    }
  | {
      type: "alert";
      key: string;
      level: "info" | "warn" | "error";
      message: string;
    };
