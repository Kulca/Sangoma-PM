/**
 * SQLite access shared by the matching engine and the settlement batcher.
 *
 * Both services run as plain `node` processes and use the built-in
 * `node:sqlite` driver on the same sandbox database the Next app reads
 * (/home/team/shared/sandbox.db). The tables below are the same DDL the app
 * carries in src/lib/sandbox/sqlite.ts — keep the two in step.
 */
import { DatabaseSync } from 'node:sqlite';

export const SANDBOX_DB_PATH =
  process.env.SANDBOX_DB_PATH || '/home/team/shared/sandbox.db';

/** Fee taken on a settled fill, in basis points (0.10%). */
export const FEE_BPS = 10;

export const TRADES_SCHEMA = `
CREATE TABLE IF NOT EXISTS sandbox_trades (
  id                TEXT PRIMARY KEY,              -- matching-engine trade id
  market_id         TEXT NOT NULL,                 -- bytes32 questionId on Amoy
  market_name       TEXT,
  outcome_token_id  TEXT,
  outcome_label     TEXT,
  buyer_user_id     TEXT NOT NULL,
  seller_user_id    TEXT NOT NULL,
  buyer_address     TEXT,
  seller_address    TEXT,
  price_micro       INTEGER NOT NULL,              -- price per share * 1e6
  size_micro        INTEGER NOT NULL,              -- shares * 1e6
  fee_micro         INTEGER NOT NULL DEFAULT 0,
  executed_at       TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'pending', -- pending | settling | settled | failed
  batch_id          TEXT,
  tx_hash           TEXT,
  block_number      INTEGER,
  settled_at        TEXT,
  attempts          INTEGER NOT NULL DEFAULT 0,
  last_error        TEXT
);
CREATE INDEX IF NOT EXISTS idx_sandbox_trades_buyer
  ON sandbox_trades (buyer_user_id, executed_at DESC);
CREATE INDEX IF NOT EXISTS idx_sandbox_trades_seller
  ON sandbox_trades (seller_user_id, executed_at DESC);
CREATE INDEX IF NOT EXISTS idx_sandbox_trades_status
  ON sandbox_trades (status);

CREATE TABLE IF NOT EXISTS sandbox_batches (
  batch_id     TEXT PRIMARY KEY,
  trade_ids    TEXT NOT NULL,                      -- JSON array of sandbox_trades.id
  status       TEXT NOT NULL,                      -- submitted | failed | settled
  tx_hash      TEXT,
  block_number INTEGER,
  attempts     INTEGER NOT NULL DEFAULT 0,
  last_error   TEXT,
  created_at   TEXT NOT NULL,
  next_try_at  TEXT,
  settled_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_sandbox_batches_status
  ON sandbox_batches (status);
`;

let db: DatabaseSync | null = null;

/** Open (once) the sandbox database, WAL mode, busy timeout, tables ensured. */
export function openDb(): DatabaseSync {
  if (db) return db;
  const conn = new DatabaseSync(SANDBOX_DB_PATH);
  conn.exec('PRAGMA busy_timeout = 5000;');
  conn.exec('PRAGMA journal_mode = WAL;');
  conn.exec(TRADES_SCHEMA);
  db = conn;
  return conn;
}

/** Fee for a fill: 0.10% of price * size, in micro-units. */
export function feeMicroFor(priceMicro: number, sizeMicro: number): number {
  return Math.round((priceMicro * sizeMicro * FEE_BPS) / (1_000_000 * 10_000));
}

export const nowIso = () => new Date().toISOString();
