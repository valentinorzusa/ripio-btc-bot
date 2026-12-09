import type {
  DipRungState,
  MacroRegime,
  MarketSnapshot,
  OrderRecord,
  PairRules,
  StrategyAction,
} from "../domain/types.js";

export interface StrategyTickContext {
  nowMs: number;
  market: MarketSnapshot;
  rollingHigh: number;
  regime: MacroRegime;
  regimeFilterEnabled: boolean;
  pairRules: PairRules;
  openOrders: OrderRecord[];
  rungStates: DipRungState[];
  availableUsdc: number;
}

export interface StrategyFillInput {
  order: OrderRecord;
  executedAmount: number;
  avgPrice: number;
  fee: number;
  feeCurrency: string;
  pairRules: PairRules;
  nowMs: number;
}

export interface Strategy {
  readonly name: string;
  evaluateMarket(ctx: StrategyTickContext): StrategyAction[];
  onOrderFilled(
    input: StrategyFillInput,
    rungStates: DipRungState[],
  ): {
    actions: StrategyAction[];
    updatedRung?: DipRungState;
    realizedPnlUsdc?: number;
  };
}
