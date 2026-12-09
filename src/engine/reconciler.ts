import { isBotExternalId } from "../domain/precision.js";
import type { OrderRecord } from "../domain/types.js";
import type { ExecutionGateway } from "../execution/gateway.js";
import type { Logger } from "../logger.js";
import type { BotDatabase } from "../storage/database.js";

export interface ReconcileResult {
  openBotOrders: OrderRecord[];
  filledOffline: OrderRecord[];
  canceledOffline: OrderRecord[];
}

export class Reconciler {
  private readonly db: BotDatabase;
  private readonly gateway: ExecutionGateway;
  private readonly botPrefix: string;
  private readonly logger: Logger;

  constructor(params: {
    db: BotDatabase;
    gateway: ExecutionGateway;
    botIdPrefix: string;
    logger: Logger;
  }) {
    this.db = params.db;
    this.gateway = params.gateway;
    this.botPrefix = params.botIdPrefix;
    this.logger = params.logger;
  }

  async reconcile(pair: string): Promise<ReconcileResult> {
    const remoteOpen = await this.gateway.getOpenBotOrders(pair);
    const remoteByExt = new Map<string, OrderRecord>();
    for (const o of remoteOpen) {
      if (isBotExternalId(o.externalId, this.botPrefix)) {
        remoteByExt.set(o.externalId, o);
      }
    }

    const localOpen = this.db
      .getOpenOrders(this.gateway.mode, pair)
      .filter((o) => isBotExternalId(o.externalId, this.botPrefix));

    const filledOffline: OrderRecord[] = [];
    const canceledOffline: OrderRecord[] = [];

    for (const local of localOpen) {
      const stillOpen = remoteByExt.get(local.externalId);
      if (stillOpen) {
        this.db.upsertOrder({
          ...stillOpen,
          gridLevelIndex: local.gridLevelIndex,
        });
        continue;
      }

      // Not open remotely -> query by external_id to see if filled or canceled
      const remoteOrder = await this.gateway.getOrderByExternalId(local.externalId);
      if (!remoteOrder) {
        this.logger.warn(
          { externalId: local.externalId },
          "Local open order not found remotely; marking canceled",
        );
        const canceled: OrderRecord = {
          ...local,
          status: "canceled",
          updatedAt: new Date().toISOString(),
        };
        this.db.upsertOrder(canceled);
        canceledOffline.push(canceled);
        continue;
      }

      const merged: OrderRecord = {
        ...remoteOrder,
        gridLevelIndex: local.gridLevelIndex,
      };
      this.db.upsertOrder(merged);

      if (merged.status === "executed_completely") {
        filledOffline.push(merged);
      } else if (merged.status === "canceled") {
        canceledOffline.push(merged);
      }
    }

    // Ensure any remote bot order not in local DB is tracked
    for (const remote of remoteByExt.values()) {
      const existing = this.db.getOrderByExternalId(remote.externalId);
      if (!existing) {
        this.db.upsertOrder(remote);
      }
    }

    return {
      openBotOrders: Array.from(remoteByExt.values()),
      filledOffline,
      canceledOffline,
    };
  }
}
