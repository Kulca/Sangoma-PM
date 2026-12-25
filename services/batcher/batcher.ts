/**
 * Sangoma settlement batcher.
 *
 * Takes fills the matching engine wrote to `sandbox_trades` (status 'pending'),
 * closes a batch when BATCH_MAX_TRADES fills are waiting or the oldest fill has
 * waited BATCH_INTERVAL_MS, signs ONE transaction to SangomaSettlement on
 * Polygon Amoy (`settleBatch(batchId, trades)`), and writes the tx hash, batch
 * id and block back onto every trade row.
 *
 * Idempotent retry: the batch id is derived from the set of trade ids, so a
 * retried batch always reuses the same batch id. SangomaSettlement rejects a
 * batch id it has already settled, and the batcher checks `batchSettled`
 * before sending — nothing is lost and no trade settles twice.
 *
 * Env:
 *   SANDBOX_DB_PATH          SQLite file (default /home/team/shared/sandbox.db)
 *   SANGOMA_SETTLEMENT_ADDRESS  default the live Amoy contract
 *   AMOY_RPC_URL             RPC (else the contract workspace .env, else public)
 *   SETTLEMENT_PRIVATE_KEY   owner key (else PRIVATE_KEY in the contract .env)
 *   BATCH_INTERVAL_MS        max wait for the oldest pending fill (default 5000)
 *   BATCH_MAX_TRADES         close a batch at N fills (default 8)
 */
import * as fs from 'node:fs';
import { ethers } from 'ethers';
import { nowIso, openDb } from '../shared/db.ts';

const SETTLEMENT_ADDRESS =
  process.env.SANGOMA_SETTLEMENT_ADDRESS ||
  '0x85aC76057274a4ffdc19e3C2Ce02845502BD894A';

const CONTRACT_ENV_FILE =
  process.env.SANGOMA_CONTRACT_ENV_FILE ||
  '/home/agent-devops-engineer/sangoma-contracts/.env';

const PUBLIC_RPC = 'https://polygon-amoy-bor-rpc.publicnode.com';
const CHAIN_ID = 80002;

const BATCH_INTERVAL_MS = Number(process.env.BATCH_INTERVAL_MS || 5000);
const BATCH_MAX_TRADES = Number(process.env.BATCH_MAX_TRADES || 8);
const RETRY_DELAY_MS = Number(process.env.BATCH_RETRY_DELAY_MS || 8000);
const TICK_MS = Number(process.env.BATCHER_TICK_MS || 1000);
const TX_TIMEOUT_MS = Number(process.env.BATCH_TX_TIMEOUT_MS || 90_000);

const ABI = [
  'function settleBatch(bytes32 batchId, tuple(bytes32 marketId, address buyer, address seller, uint256 priceMicro, uint256 sizeMicro, uint256 feeMicro)[] trades)',
  'function batchSettled(bytes32) view returns (bool)',
  'function batchCount() view returns (uint256)',
  'event BatchSettled(bytes32 indexed batchId, uint256 count)',
  'event TradeSettled(bytes32 indexed batchId, uint256 index, bytes32 indexed marketId, address buyer, address seller, uint256 priceMicro, uint256 sizeMicro, uint256 feeMicro)',
];

const log = (...args: unknown[]) => console.log(`[batcher ${nowIso()}]`, ...args);

/** Read KEY=value from the devops contract workspace .env (never logged). */
function envFromContractFile(name: string): string {
  try {
    const raw = fs.readFileSync(CONTRACT_ENV_FILE, 'utf8');
    for (const line of raw.split('\n')) {
      const match = line.match(new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=\\s*(.+)\\s*$`));
      if (match) return match[1].trim().replace(/^["']|["']$/g, '');
    }
  } catch {
    // no file: fall back to the caller's default
  }
  return '';
}

const RPC_URL = process.env.AMOY_RPC_URL || envFromContractFile('AMOY_RPC_URL') || PUBLIC_RPC;

const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID, { staticNetwork: true });
const contract = new ethers.Contract(SETTLEMENT_ADDRESS, ABI, provider);

const privateKey =
  process.env.SETTLEMENT_PRIVATE_KEY || envFromContractFile('PRIVATE_KEY');
if (!privateKey) {
  console.error('[batcher] no settlement signer key: set SETTLEMENT_PRIVATE_KEY');
  process.exit(1);
}
const signer = new ethers.Wallet(privateKey, provider);
const settlement = contract.connect(signer) as ethers.Contract;

// ---------------------------------------------------------------------------
// Trade rows
// ---------------------------------------------------------------------------

interface TradeRow {
  id: string;
  market_id: string;
  market_name: string | null;
  outcome_label: string | null;
  buyer_user_id: string;
  seller_user_id: string;
  buyer_address: string | null;
  seller_address: string | null;
  price_micro: number;
  size_micro: number;
  fee_micro: number;
  executed_at: string;
  status: string;
  batch_id: string | null;
  tx_hash: string | null;
  block_number: number | null;
}

interface BatchRow {
  batch_id: string;
  trade_ids: string;
  status: string;
  tx_hash: string | null;
  block_number: number | null;
  attempts: number;
  last_error: string | null;
  created_at: string;
  next_try_at: string | null;
  settled_at: string | null;
}

/** Market names from the deployments record, so receipts show a real name. */
function marketNames(): Record<string, string> {
  try {
    const file = process.env.SANGOMA_DEPLOYMENTS_FILE || '/home/team/shared/smart_contracts/deployments.json';
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const markets = parsed?.factoryDeployment?.markets ?? {};
    const names: Record<string, string> = {};
    for (const [id, m] of Object.entries<any>(markets)) {
      if (m?.name) names[id.toLowerCase()] = m.name;
    }
    return names;
  } catch {
    return {};
  }
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;

/** Resolve a user id to an Amoy address: sandbox wallet first, else an address. */
function addressForUser(db: ReturnType<typeof openDb>, userId: string): string | null {
  if (ADDRESS_RE.test(userId)) return ethers.getAddress(userId);
  const row = db
    .prepare('SELECT chain_address FROM sandbox_wallets WHERE user_id = ?')
    .get(userId) as { chain_address?: string | null } | undefined;
  const addr = row?.chain_address;
  return addr && ADDRESS_RE.test(addr) ? ethers.getAddress(addr) : null;
}

/**
 * Resolve addresses and market names on pending trades. A trade whose parties
 * or market cannot be resolved is parked with a last_error (never batched) so
 * it cannot block the queue forever.
 */
function resolvePendingTrades(db: ReturnType<typeof openDb>) {
  const names = marketNames();
  const pending = db
    .prepare("SELECT * FROM sandbox_trades WHERE status = 'pending' AND last_error IS NULL")
    .all() as unknown as TradeRow[];

  for (const t of pending) {
    const marketId = t.market_id?.toLowerCase();
    if (!marketId || !BYTES32_RE.test(marketId)) {
      db.prepare(
        "UPDATE sandbox_trades SET last_error = ? WHERE id = ?",
      ).run(`market_id is not a bytes32 on-chain market id: ${t.market_id}`, t.id);
      log('parked trade (bad market id)', t.id, t.market_id);
      continue;
    }
    const buyer = addressForUser(db, t.buyer_user_id);
    const seller = addressForUser(db, t.seller_user_id);
    if (!buyer || !seller) {
      db.prepare('UPDATE sandbox_trades SET last_error = ? WHERE id = ?').run(
        `no Amoy address for ${!buyer ? `buyer ${t.buyer_user_id}` : `seller ${t.seller_user_id}`}`,
        t.id,
      );
      log('parked trade (unresolved party)', t.id);
      continue;
    }
    db.prepare(
      'UPDATE sandbox_trades SET market_id = ?, market_name = ?, buyer_address = ?, seller_address = ? WHERE id = ?',
    ).run(marketId, t.market_name ?? names[marketId] ?? null, buyer, seller, t.id);
  }
}

// ---------------------------------------------------------------------------
// Batching
// ---------------------------------------------------------------------------

/** Deterministic batch id: same set of trades → same id, every retry. */
function batchIdFor(tradeIds: string[]): string {
  const sorted = [...tradeIds].sort();
  return ethers.keccak256(ethers.toUtf8Bytes(`sangoma-batch:${sorted.join(',')}`));
}

function createBatch(db: ReturnType<typeof openDb>): BatchRow | null {
  const pending = db
    .prepare(
      "SELECT id, executed_at FROM sandbox_trades WHERE status = 'pending' AND last_error IS NULL ORDER BY executed_at ASC, id ASC",
    )
    .all() as unknown as Array<{ id: string; executed_at: string }>;
  if (pending.length === 0) return null;

  const oldestAge = Date.now() - Date.parse(pending[0].executed_at);
  const due = pending.length >= BATCH_MAX_TRADES || oldestAge >= BATCH_INTERVAL_MS;
  if (!due) return null;

  const tradeIds = pending.slice(0, BATCH_MAX_TRADES).map((r) => r.id);
  const batchId = batchIdFor(tradeIds);
  const existing = db.prepare('SELECT * FROM sandbox_batches WHERE batch_id = ?').get(batchId) as
    | BatchRow
    | undefined;
  if (existing) return existing;

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `INSERT INTO sandbox_batches (batch_id, trade_ids, status, attempts, created_at)
       VALUES (?, ?, 'submitted', 0, ?)`,
    ).run(batchId, JSON.stringify(tradeIds), nowIso());
    const mark = db.prepare(
      "UPDATE sandbox_trades SET status = 'settling', batch_id = ? WHERE id = ? AND status = 'pending'",
    );
    for (const id of tradeIds) mark.run(batchId, id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  log(`batch ${batchId} opened with ${tradeIds.length} trade(s)`);
  return db.prepare('SELECT * FROM sandbox_batches WHERE batch_id = ?').get(batchId) as BatchRow;
}

function markSettled(
  db: ReturnType<typeof openDb>,
  batchId: string,
  txHash: string,
  blockNumber: number,
) {
  const now = nowIso();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      "UPDATE sandbox_batches SET status = 'settled', tx_hash = ?, block_number = ?, settled_at = ?, last_error = NULL, next_try_at = NULL WHERE batch_id = ?",
    ).run(txHash, blockNumber, now, batchId);
    db.prepare(
      "UPDATE sandbox_trades SET status = 'settled', tx_hash = ?, block_number = ?, settled_at = ?, last_error = NULL WHERE batch_id = ?",
    ).run(txHash, blockNumber, now, batchId);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  log(`batch ${batchId} settled in tx ${txHash} block ${blockNumber}`);
}

function markFailed(db: ReturnType<typeof openDb>, batchId: string, error: string) {
  const retryAt = new Date(Date.now() + RETRY_DELAY_MS).toISOString();
  db.prepare(
    "UPDATE sandbox_batches SET status = 'failed', attempts = attempts + 1, last_error = ?, next_try_at = ? WHERE batch_id = ?",
  ).run(error.slice(0, 500), retryAt, batchId);
  db.prepare(
    "UPDATE sandbox_trades SET attempts = attempts + 1, last_error = ? WHERE batch_id = ? AND status != 'settled'",
  ).run(error.slice(0, 500), batchId);
  log(`batch ${batchId} failed, will retry with the same id: ${error.slice(0, 200)}`);
}

async function waitWithTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function settleBatchRow(db: ReturnType<typeof openDb>, batch: BatchRow) {
  const tradeIds: string[] = JSON.parse(batch.trade_ids);
  const trades = db
    .prepare(
      `SELECT * FROM sandbox_trades WHERE id IN (${tradeIds.map(() => '?').join(',')}) ORDER BY executed_at ASC, id ASC`,
    )
    .all(...tradeIds) as unknown as TradeRow[];

  if (trades.length !== tradeIds.length) {
    throw new Error(`batch ${batch.batch_id} is missing trade rows`);
  }
  for (const t of trades) {
    if (!t.buyer_address || !t.seller_address) {
      throw new Error(`trade ${t.id} has no resolved party address`);
    }
  }

  // Already on chain (a previous attempt landed but the write-back was lost)?
  // The contract rejects a duplicate batch id, so this is the idempotency gate.
  if (await settlement.batchSettled(batch.batch_id)) {
    let txHash = batch.tx_hash || '';
    let blockNumber = batch.block_number ?? 0;
    if (txHash) {
      const prior = await provider.getTransactionReceipt(txHash).catch(() => null);
      if (!prior || prior.status !== 1) {
        // That hash belongs to a reverted retry, not the tx that settled it.
        txHash = '';
        blockNumber = 0;
      } else {
        blockNumber = prior.blockNumber;
      }
    }
    if (!txHash) {
      // Ask the chain which transaction actually settled this batch id.
      const current = await provider.getBlockNumber();
      const from = Math.max(0, current - 50_000);
      const events = await contract.queryFilter(
        contract.filters.BatchSettled(batch.batch_id),
        from,
        current,
      );
      const ev = events[events.length - 1];
      if (ev) {
        txHash = ev.transactionHash;
        blockNumber = ev.blockNumber;
      }
    }
    if (txHash) {
      markSettled(db, batch.batch_id, txHash, blockNumber);
      return;
    }
    throw new Error('batch is settled on-chain but its transaction hash could not be found');
  }

  const records = trades.map((t) => ({
    marketId: t.market_id,
    buyer: t.buyer_address,
    seller: t.seller_address,
    priceMicro: BigInt(t.price_micro),
    sizeMicro: BigInt(t.size_micro),
    feeMicro: BigInt(t.fee_micro),
  }));

  const tx = await settlement.settleBatch(batch.batch_id, records);
  // Store the hash straight away: if we crash while waiting, the retry finds
  // this hash and the on-chain batchSettled check above closes the batch out.
  db.prepare("UPDATE sandbox_batches SET status = 'submitted', tx_hash = ? WHERE batch_id = ?").run(
    tx.hash,
    batch.batch_id,
  );
  log(`batch ${batch.batch_id} sent: ${tx.hash}`);

  const receipt = await waitWithTimeout(tx.wait(1), TX_TIMEOUT_MS, `tx ${tx.hash}`);
  if (!receipt || receipt.status !== 1) {
    throw new Error(`tx ${tx.hash} reverted`);
  }
  markSettled(db, batch.batch_id, tx.hash, receipt.blockNumber);
}

async function tick(db: ReturnType<typeof openDb>) {
  resolvePendingTrades(db);

  // Retry any batch that failed or was left in flight, with the SAME batch id.
  const retry = db
    .prepare(
      "SELECT * FROM sandbox_batches WHERE status IN ('failed', 'submitted') AND (next_try_at IS NULL OR next_try_at <= ?) ORDER BY created_at ASC LIMIT 1",
    )
    .get(nowIso()) as BatchRow | undefined;
  if (retry) {
    try {
      await settleBatchRow(db, retry);
    } catch (err) {
      markFailed(db, retry.batch_id, (err as Error)?.message ?? String(err));
    }
    return;
  }

  const fresh = createBatch(db);
  if (fresh) {
    try {
      await settleBatchRow(db, fresh);
    } catch (err) {
      markFailed(db, fresh.batch_id, (err as Error)?.message ?? String(err));
    }
  }
}

async function main() {
  const db = openDb();
  log(
    `settlement batcher up — contract ${SETTLEMENT_ADDRESS}, signer ${signer.address}, ` +
      `interval ${BATCH_INTERVAL_MS}ms, max ${BATCH_MAX_TRADES} trades/batch`,
  );
  for (;;) {
    try {
      await tick(db);
    } catch (err) {
      console.error('[batcher] tick error', err);
    }
    await new Promise((r) => setTimeout(r, TICK_MS));
  }
}

main().catch((err) => {
  console.error('[batcher] fatal', err);
  process.exit(1);
});
