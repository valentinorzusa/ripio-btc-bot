import { isBotExternalId } from "../domain/precision.js";
import type {
  BalanceEntry,
  OrderRecord,
  TradingFees,
} from "../domain/types.js";
import type { RipioRestClient } from "../ripio/rest-client.js";
import type { ExecutionGateway, PlaceLimitOrderParams } from "./gateway.js";

export class LiveGateway implements ExecutionGateway {
  readonly mode = "live" as const;
  private readonly rest: RipioRestClient;
  private readonly botPrefix: string;

  constructor(params: {
    liveTrading: boolean;
    restClient: RipioRestClient;
    botIdPrefix: string;
  }) {
    if (params.liveTrading !== true) {
      throw new Error("LiveGateway cannot be instantiated when LIVE_TRADING is not true");
    }
    this.rest = params.restClient;
    this.botPrefix = params.botIdPrefix;
  }

  getBalances(): Promise<BalanceEntry[]> {
    return this.rest.getBalances();
  }

  async getOpenBotOrders(pair: string): Promise<OrderRecord[]> {
    const open = await this.rest.getOpenOrders(pair);
    return open.filter((o) => isBotExternalId(o.externalId, this.botPrefix));
  }

  getOrderByExternalId(externalId: string): Promise<OrderRecord | null> {
    return this.rest.getOrderByExternalId(externalId);
  }

  async placeLimitOrder(params: PlaceLimitOrderParams): Promise<OrderRecord> {
    const order = await this.rest.createLimitOrder({
      externalId: params.externalId,
      pair: params.pair,
      side: params.side,
      amount: params.amount,
      price: params.price,
      postOnly: params.postOnly,
    });
    return {
      ...order,
      gridLevelIndex: params.rungIndex,
    };
  }

  async cancelBotOrder(order: OrderRecord): Promise<void> {
    if (!isBotExternalId(order.externalId, this.botPrefix)) {
      throw new Error(`Refusing to cancel non-bot order: ${order.externalId}`);
    }
    if (!order.exchangeId) {
      return;
    }
    await this.rest.cancelOrderById(order.exchangeId);
  }

  cancelAllBotOrders(pair: string): Promise<number> {
    return this.rest.cancelBotOrdersOnly(pair, this.botPrefix);
  }

  getFees(): Promise<TradingFees> {
    return this.rest.getTradingFees();
  }
}
