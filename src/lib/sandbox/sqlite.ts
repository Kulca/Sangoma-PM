/**
 * Minimal SQLite access for the sandbox database.
 *
 * The app already shells out to the `sqlite3` CLI (see src/lib/db.ts); we keep
 * that approach but use execFileSync with an argv array so no shell ever sees
 * the SQL, and quote every value explicitly.
 *
 * The schema is created on first use, so a fresh machine only needs the file to
 * be reachable.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { SANDBOX_DB_PATH } from './config';

const BUSY_TIMEOUT_MS = 5000;

/**
 * The busy timeout is set with the CLI's `.timeout` dot-command, NOT with
 * `PRAGMA busy_timeout=...`. A PRAGMA sent through stdin prints its own result
 * row (`[{"timeout":5000}]`) in `-json` mode, which used to be parsed as the
 * first row of every SELECT — that is what made an empty `sandbox_users` table
 * answer "a sandbox account already exists for that email".
 */
const CLI_ARGS = ['-cmd', `.timeout ${BUSY_TIMEOUT_MS}`, SANDBOX_DB_PATH];

/** Quote a value as a SQL literal. Numbers pass through as-is. */
export function q(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('non-finite number in SQL');
    return String(Math.trunc(value));
  }
  return `'${value.replace(/'/g, "''")}'`;
}

/** Run one or more statements; throws on the first SQL error. */
export function run(sql: string): void {
  execFileSync('sqlite3', CLI_ARGS, {
    input: `${sql}\n`,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

/**
 * Run a SELECT and return rows as objects.
 *
 * `-json` emits one JSON array per statement, and the CLI is free to put
 * newlines between tokens (and between statements). So the output is walked
 * once, at bracket depth 0, and every top-level array is parsed — a newline in
 * the middle of an array is then just whitespace, not a broken row.
 */
export function select<T = Record<string, unknown>>(sql: string): T[] {
  const out = execFileSync('sqlite3', ['-json', ...CLI_ARGS], {
    input: `${sql}\n`,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return parseJsonArrays<T>(out);
}

function parseJsonArrays<T>(text: string): T[] {
  const rows: T[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '[') {
      if (depth === 0) start = i;
      depth += 1;
      continue;
    }
    if (ch === ']') {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        const parsed: unknown = JSON.parse(text.slice(start, i + 1));
        if (Array.isArray(parsed)) rows.push(...(parsed as T[]));
        start = -1;
      }
    }
  }
  return rows;
}

/** Run several statements atomically. */
export function transaction(statements: string[]): void {
  run(['BEGIN IMMEDIATE;', ...statements, 'COMMIT;'].join('\n'));
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sandbox_users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  display_name  TEXT NOT NULL,
  idp           TEXT NOT NULL DEFAULT 'password',   -- 'password' | 'sso'
  external_id   TEXT,                               -- SSO subject, NULL for password accounts
  password_hash TEXT,                               -- NULL for SSO-only accounts
  created_at    TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sandbox_users_identity
  ON sandbox_users (idp, external_id) WHERE external_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS sandbox_wallets (
  user_id            TEXT PRIMARY KEY,
  balance_zar_micro  INTEGER NOT NULL DEFAULT 0,
  balance_sngm_micro INTEGER NOT NULL DEFAULT 0,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sandbox_transactions (
  id                        TEXT PRIMARY KEY,
  user_id                   TEXT NOT NULL,
  type                      TEXT NOT NULL,
  direction                 TEXT NOT NULL DEFAULT 'none', -- credit | debit | none
  amount_zar_micro          INTEGER NOT NULL DEFAULT 0,
  amount_sngm_micro         INTEGER NOT NULL DEFAULT 0,
  balance_zar_micro_after   INTEGER NOT NULL DEFAULT 0,
  balance_sngm_micro_after  INTEGER NOT NULL DEFAULT 0,
  rate_zar_per_sngm         REAL NOT NULL,
  note                      TEXT,
  created_at                TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sandbox_tx_user
  ON sandbox_transactions (user_id, created_at DESC);
`;

let schemaReady: Promise<void> | null = null;

/**
 * Per-account Amoy wallet columns, added after the first sandbox release.
 * `CREATE TABLE IF NOT EXISTS` never touches a table that already exists, so
 * each column is added on first use when it is missing.
 */
const WALLET_CHAIN_COLUMNS: Array<[string, string]> = [
  ['chain_address', 'TEXT'],
  ['key_ciphertext', 'TEXT'],
  ['funding_status', "TEXT NOT NULL DEFAULT 'pending'"],
  ['funding_tx_hash', 'TEXT'],
  ['funding_block', 'INTEGER'],
  ['funding_attempts', 'INTEGER NOT NULL DEFAULT 0'],
  ['funded_at', 'TEXT'],
];

function migrateWalletChainColumns(): void {
  const existing = new Set(
    select<{ name: string }>('PRAGMA table_info(sandbox_wallets);').map((c) => c.name),
  );
  for (const [name, decl] of WALLET_CHAIN_COLUMNS) {
    if (!existing.has(name)) {
      run(`ALTER TABLE sandbox_wallets ADD COLUMN ${name} ${decl};`);
    }
  }
}

/** Create the database file and tables on first use. Idempotent. */
export function ensureSandboxSchema(): Promise<void> {
  if (!schemaReady) {
    schemaReady = (async () => {
      const dir = path.dirname(SANDBOX_DB_PATH);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      run(SCHEMA);
      migrateWalletChainColumns();
    })().catch((err) => {
      schemaReady = null; // let the next request retry
      throw err;
    });
  }
  return schemaReady;
}
