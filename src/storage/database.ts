import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  BalanceEntry,
  BotMode,
  DailyCandle,
  DipRungState,
  FillRecord,
  OrderRecord,
  OrderStatus,
  RungStatus,
} from "../domain/types.js";

export interface BotEventRow {
  id: number;
  ts: string;
  level: string;
  category: string;
  message: string;
  payloadJson: string | null;
}

export class BotDatabase {
  private readonly db: DatabaseSync;
  private inTransaction = false;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA busy_timeout = 5000;");
    }
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  withTransaction<T>(fn: () => T): T {
    if (this.inTransaction) {
      return fn();
    }
    this.inTransaction = true;
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn();
      this.db.exec("COMMIT;");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    } finally {
      this.inTransaction = false;
    }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS bot_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS orders (
        external_id TEXT PRIMARY KEY,
        exchange_id TEXT UNIQUE,
        mode TEXT NOT NULL,
        pair TEXT NOT NULL,
        side TEXT NOT NULL,
        type TEXT NOT NULL,
        price REAL NOT NULL,
        amount REAL NOT NULL,
        executed_amount REAL NOT NULL,
        remaining_amount REAL NOT NULL,
        status TEXT NOT NULL,
        grid_level_index INTEGER,
        post_only INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_orders_mode_status ON orders(mode, status);

      CREATE TABLE IF NOT EXISTS fills (
        id TEXT PRIMARY KEY,
        exchange_trade_id TEXT UNIQUE,
        external_id TEXT NOT NULL,
        exchange_order_id TEXT,
        mode TEXT NOT NULL,
        pair TEXT NOT NULL,
        side TEXT NOT NULL,
        price REAL NOT NULL,
        amount REAL NOT NULL,
        quote_value REAL NOT NULL,
        fee REAL NOT NULL,
        fee_currency TEXT NOT NULL,
        realized_pnl_usdc REAL,
        executed_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_fills_mode_ts ON fills(mode, executed_at);

      CREATE TABLE IF NOT EXISTS dip_rungs (
        rung_index INTEGER PRIMARY KEY,
        status TEXT NOT NULL,
        buy_external_id TEXT,
        tp_external_id TEXT,
        entry_price REAL,
        entry_amount_btc REAL,
        entry_quote_cost REAL,
        last_reprice_at_ms INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS price_samples (
        pair TEXT NOT NULL,
        bucket_min INTEGER NOT NULL,
        high REAL NOT NULL,
        low REAL NOT NULL,
        close REAL NOT NULL,
        PRIMARY KEY (pair, bucket_min)
      );

      CREATE TABLE IF NOT EXISTS daily_candles (
        symbol TEXT NOT NULL,
        open_time_ms INTEGER NOT NULL,
        open REAL NOT NULL,
        high REAL NOT NULL,
        low REAL NOT NULL,
        close REAL NOT NULL,
        volume REAL NOT NULL,
        PRIMARY KEY (symbol, open_time_ms)
      );

      CREATE TABLE IF NOT EXISTS paper_balances (
        currency TEXT PRIMARY KEY,
        available REAL NOT NULL,
        locked REAL NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        level TEXT NOT NULL,
        category TEXT NOT NULL,
        message TEXT NOT NULL,
        payload_json TEXT
      );
    `);

    const existsV1 = this.db
      .prepare("SELECT version FROM schema_migrations WHERE version = 1")
      .get() as { version: number } | undefined;
    if (!existsV1) {
      this.db
        .prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)")
        .run(1, new Date().toISOString());
    }

    const existsV2 = this.db
      .prepare("SELECT version FROM schema_migrations WHERE version = 2")
      .get() as { version: number } | undefined;
    if (!existsV2) {
      this.withTransaction(() => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS dip_rungs_v2 (
            mode TEXT NOT NULL,
            rung_index INTEGER NOT NULL,
            status TEXT NOT NULL,
            buy_external_id TEXT,
            tp_external_id TEXT,
            entry_price REAL,
            entry_amount_btc REAL,
            entry_quote_cost REAL,
            last_reprice_at_ms INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (mode, rung_index)
          );
          INSERT OR IGNORE INTO dip_rungs_v2 (
            mode, rung_index, status, buy_external_id, tp_external_id,
            entry_price, entry_amount_btc, entry_quote_cost, last_reprice_at_ms, updated_at
          )
          SELECT
            'paper', rung_index, status, buy_external_id, tp_external_id,
            entry_price, entry_amount_btc, entry_quote_cost, last_reprice_at_ms, updated_at
          FROM dip_rungs;
          DROP TABLE dip_rungs;
          ALTER TABLE dip_rungs_v2 RENAME TO dip_rungs;
        `);
        this.db
          .prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)")
          .run(2, new Date().toISOString());
      });
    }
  }

  getState<T>(key: string): T | null {
    const row = this.db
      .prepare("SELECT value FROM bot_state WHERE key = ?")
      .get(key) as { value: string } | undefined;
    if (!row) return null;
    return JSON.parse(row.value) as T;
  }

  setState(key: string, value: unknown): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO bot_state (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), now);
  }

  upsertOrder(order: OrderRecord): void {
    this.db
      .prepare(
        `INSERT INTO orders (
          external_id, exchange_id, mode, pair, side, type, price, amount,
          executed_amount, remaining_amount, status, grid_level_index, post_only,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(external_id) DO UPDATE SET
          exchange_id = COALESCE(excluded.exchange_id, orders.exchange_id),
          price = excluded.price,
          executed_amount = excluded.executed_amount,
          remaining_amount = excluded.remaining_amount,
          status = excluded.status,
          grid_level_index = COALESCE(excluded.grid_level_index, orders.grid_level_index),
          updated_at = excluded.updated_at`,
      )
      .run(
        order.externalId,
        order.exchangeId,
        order.mode,
        order.pair,
        order.side,
        order.type,
        order.price,
        order.amount,
        order.executedAmount,
        order.remainingAmount,
        order.status,
        order.gridLevelIndex,
        order.postOnly ? 1 : 0,
        order.createdAt,
        order.updatedAt,
      );
  }

  private mapOrderRow(row: Record<string, unknown>): OrderRecord {
    return {
      externalId: String(row.external_id),
      exchangeId: row.exchange_id ? String(row.exchange_id) : null,
      mode: row.mode as BotMode,
      pair: String(row.pair),
      side: row.side as "buy" | "sell",
      type: row.type as "limit" | "market",
      price: Number(row.price),
      amount: Number(row.amount),
      executedAmount: Number(row.executed_amount),
      remainingAmount: Number(row.remaining_amount),
      status: row.status as OrderStatus,
      gridLevelIndex: row.grid_level_index !== null ? Number(row.grid_level_index) : null,
      postOnly: Number(row.post_only) === 1,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  getOrderByExternalId(externalId: string): OrderRecord | null {
    const row = this.db
      .prepare("SELECT * FROM orders WHERE external_id = ?")
      .get(externalId) as Record<string, unknown> | undefined;
    return row ? this.mapOrderRow(row) : null;
  }

  getOrderByExchangeId(exchangeId: string): OrderRecord | null {
    const row = this.db
      .prepare("SELECT * FROM orders WHERE exchange_id = ?")
      .get(exchangeId) as Record<string, unknown> | undefined;
    return row ? this.mapOrderRow(row) : null;
  }

  getOpenOrders(mode: BotMode, pair?: string): OrderRecord[] {
    const rows = pair
      ? (this.db
          .prepare(
            "SELECT * FROM orders WHERE mode = ? AND pair = ? AND status IN ('open', 'executed_partially') ORDER BY created_at ASC",
          )
          .all(mode, pair) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(
            "SELECT * FROM orders WHERE mode = ? AND status IN ('open', 'executed_partially') ORDER BY created_at ASC",
          )
          .all(mode) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapOrderRow(r));
  }

  insertFill(fill: FillRecord): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO fills (
          id, exchange_trade_id, external_id, exchange_order_id, mode, pair, side,
          price, amount, quote_value, fee, fee_currency, realized_pnl_usdc, executed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        fill.id,
        fill.exchangeTradeId,
        fill.externalId,
        fill.exchangeOrderId,
        fill.mode,
        fill.pair,
        fill.side,
        fill.price,
        fill.amount,
        fill.quoteValue,
        fill.fee,
        fill.feeCurrency,
        fill.realizedPnlUsdc,
        fill.executedAt,
      );
  }

  getRecentFills(mode: BotMode, limit = 10): FillRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM fills WHERE mode = ? ORDER BY executed_at DESC LIMIT ?")
      .all(mode, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      exchangeTradeId: r.exchange_trade_id ? String(r.exchange_trade_id) : null,
      externalId: String(r.external_id),
      exchangeOrderId: r.exchange_order_id ? String(r.exchange_order_id) : null,
      mode: r.mode as BotMode,
      pair: String(r.pair),
      side: r.side as "buy" | "sell",
      price: Number(r.price),
      amount: Number(r.amount),
      quoteValue: Number(r.quote_value),
      fee: Number(r.fee),
      feeCurrency: String(r.fee_currency),
      realizedPnlUsdc: r.realized_pnl_usdc !== null ? Number(r.realized_pnl_usdc) : null,
      executedAt: String(r.executed_at),
    }));
  }

  getTotalRealizedPnl(mode: BotMode): number {
    const row = this.db
      .prepare("SELECT COALESCE(SUM(realized_pnl_usdc), 0) AS total FROM fills WHERE mode = ?")
      .get(mode) as { total: number };
    return Number(row.total ?? 0);
  }

  getRungStates(mode: BotMode): DipRungState[] {
    const rows = this.db
      .prepare("SELECT * FROM dip_rungs WHERE mode = ? ORDER BY rung_index ASC")
      .all(mode) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      rungIndex: Number(r.rung_index),
      status: String(r.status) as RungStatus,
      buyExternalId: r.buy_external_id ? String(r.buy_external_id) : null,
      tpExternalId: r.tp_external_id ? String(r.tp_external_id) : null,
      entryPrice: r.entry_price !== null ? Number(r.entry_price) : null,
      entryAmountBtc: r.entry_amount_btc !== null ? Number(r.entry_amount_btc) : null,
      entryQuoteCost: r.entry_quote_cost !== null ? Number(r.entry_quote_cost) : null,
      lastRepriceAtMs: Number(r.last_reprice_at_ms ?? 0),
      updatedAt: String(r.updated_at),
    }));
  }

  upsertRungState(mode: BotMode, state: DipRungState): void {
    this.db
      .prepare(
        `INSERT INTO dip_rungs (
          mode, rung_index, status, buy_external_id, tp_external_id, entry_price,
          entry_amount_btc, entry_quote_cost, last_reprice_at_ms, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(mode, rung_index) DO UPDATE SET
          status = excluded.status,
          buy_external_id = excluded.buy_external_id,
          tp_external_id = excluded.tp_external_id,
          entry_price = excluded.entry_price,
          entry_amount_btc = excluded.entry_amount_btc,
          entry_quote_cost = excluded.entry_quote_cost,
          last_reprice_at_ms = excluded.last_reprice_at_ms,
          updated_at = excluded.updated_at`,
      )
      .run(
        mode,
        state.rungIndex,
        state.status,
        state.buyExternalId,
        state.tpExternalId,
        state.entryPrice,
        state.entryAmountBtc,
        state.entryQuoteCost,
        state.lastRepriceAtMs,
        state.updatedAt,
      );
  }

  recordPriceSample(pair: string, price: number, timestampMs: number): void {
    const bucketMin = Math.floor(timestampMs / 60_000);
    this.db
      .prepare(
        `INSERT INTO price_samples (pair, bucket_min, high, low, close) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(pair, bucket_min) DO UPDATE SET
           high = MAX(price_samples.high, excluded.high),
           low = MIN(price_samples.low, excluded.low),
           close = excluded.close`,
      )
      .run(pair, bucketMin, price, price, price);
  }

  getRollingHigh(pair: string, windowHours: number, nowMs = Date.now()): number | null {
    const minBucket = Math.floor((nowMs - windowHours * 3_600_000) / 60_000);
    const row = this.db
      .prepare("SELECT MAX(high) AS max_high FROM price_samples WHERE pair = ? AND bucket_min >= ?")
      .get(pair, minBucket) as { max_high: number | null } | undefined;
    return row && row.max_high !== null ? Number(row.max_high) : null;
  }

  pruneOldPriceSamples(pair: string, keepHours: number, nowMs = Date.now()): void {
    const cutoffBucket = Math.floor((nowMs - keepHours * 3_600_000) / 60_000);
    this.db
      .prepare("DELETE FROM price_samples WHERE pair = ? AND bucket_min < ?")
      .run(pair, cutoffBucket);
  }

  upsertDailyCandles(symbol: string, candles: DailyCandle[]): void {
    const stmt = this.db.prepare(
      `INSERT INTO daily_candles (symbol, open_time_ms, open, high, low, close, volume)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(symbol, open_time_ms) DO UPDATE SET
         open = excluded.open,
         high = excluded.high,
         low = excluded.low,
         close = excluded.close,
         volume = excluded.volume`,
    );
    this.withTransaction(() => {
      for (const c of candles) {
        stmt.run(symbol, c.openTimeMs, c.open, c.high, c.low, c.close, c.volume);
      }
    });
  }

  getDailyCandles(symbol: string, limit = 300): DailyCandle[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM (
          SELECT * FROM daily_candles WHERE symbol = ? ORDER BY open_time_ms DESC LIMIT ?
        ) ORDER BY open_time_ms ASC`,
      )
      .all(symbol, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      openTimeMs: Number(r.open_time_ms),
      open: Number(r.open),
      high: Number(r.high),
      low: Number(r.low),
      close: Number(r.close),
      volume: Number(r.volume),
    }));
  }

  initPaperBalancesIfEmpty(initialUsdc: number, initialBtc: number): void {
    const countRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM paper_balances")
      .get() as { cnt: number };
    if (countRow.cnt > 0) return;

    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      "INSERT INTO paper_balances (currency, available, locked, updated_at) VALUES (?, ?, 0, ?)",
    );
    this.withTransaction(() => {
      stmt.run("USDC", initialUsdc, now);
      stmt.run("BTC", initialBtc, now);
    });
  }

  getPaperBalances(): BalanceEntry[] {
    const rows = this.db
      .prepare("SELECT currency, available, locked FROM paper_balances ORDER BY currency ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      currency: String(r.currency),
      available: Number(r.available),
      locked: Number(r.locked),
    }));
  }

  setPaperBalance(currency: string, available: number, locked: number): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO paper_balances (currency, available, locked, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(currency) DO UPDATE SET
           available = excluded.available,
           locked = excluded.locked,
           updated_at = excluded.updated_at`,
      )
      .run(currency, Math.max(0, available), Math.max(0, locked), now);
  }

  recordEvent(level: string, category: string, message: string, payload?: unknown): void {
    this.db
      .prepare(
        "INSERT INTO events (ts, level, category, message, payload_json) VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        new Date().toISOString(),
        level,
        category,
        message,
        payload !== undefined ? JSON.stringify(payload) : null,
      );
  }

  getRecentEvents(limit = 20): BotEventRow[] {
    const rows = this.db
      .prepare("SELECT * FROM events ORDER BY id DESC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      ts: String(r.ts),
      level: String(r.level),
      category: String(r.category),
      message: String(r.message),
      payloadJson: r.payload_json ? String(r.payload_json) : null,
    }));
  }
}
