import type {
  BalanceEntry,
  BotMode,
  OrderRecord,
  OrderSide,
  TradingFees,
} from "../domain/types.js";

export interface PlaceLimitOrderParams {
  externalId: string;
  pair: string;
  side: OrderSide;
  amount: number;
  price: number;
  postOnly: boolean;
  rungIndex: number;
}

export interface ExecutionGateway {
  readonly mode: BotMode;
  getBalances(): Promise<BalanceEntry[]>;
  getOpenBotOrders(pair: string): Promise<OrderRecord[]>;
  getOrderByExternalId(externalId: string): Promise<OrderRecord | null>;
  placeLimitOrder(params: PlaceLimitOrderParams): Promise<OrderRecord>;
  cancelBotOrder(order: OrderRecord): Promise<void>;
  cancelAllBotOrders(pair: string): Promise<number>;
  getFees(): Promise<TradingFees>;
}
