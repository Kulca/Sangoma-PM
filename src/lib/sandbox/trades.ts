/**
 * Sandbox trade history with on-chain receipts.
 *
 * A fill is written by the matching engine (status 'pending'), settled on
 * Polygon Amoy in a batch by services/batcher, and gets its tx hash, batch id
 * and block written back. Until a tx hash exists the trade shows as "settling";
 * once it exists the row links to the Amoy explorer.
 */
import { AMOY_EXPLORER } from './config';
import { ensureSandboxSchema, q, select } from './sqlite';

export interface TradeReceipt {
  id: string;
  marketId: string;
  marketName: string | null;
  outcomeLabel: string | null;
  /** Side this user took in the fill. */
  side: 'buy' | 'sell';
  priceMicro: number;
  sizeMicro: number;
  feeMicro: number;
  executedAt: string;
  /** pending | settling | settled | failed */
  status: string;
  batchId: string | null;
  txHash: string | null;
  blockNumber: number | null;
  txUrl: string | null;
}

interface TradeRow {
  id: string;
  market_id: string;
  market_name: string | null;
  outcome_label: string | null;
  buyer_user_id: string;
  seller_user_id: string;
  price_micro: number;
  size_micro: number;
  fee_micro: number;
  executed_at: string;
  status: string;
  batch_id: string | null;
  tx_hash: string | null;
  block_number: number | null;
}

/** Every fill this user was a party to, newest first. */
export async function listTradesForUser(userId: string): Promise<TradeReceipt[]> {
  await ensureSandboxSchema();
  const rows = select<TradeRow>(
    `SELECT id, market_id, market_name, outcome_label, buyer_user_id, seller_user_id,
            price_micro, size_micro, fee_micro, executed_at, status,
            batch_id, tx_hash, block_number
       FROM sandbox_trades
      WHERE buyer_user_id = ${q(userId)} OR seller_user_id = ${q(userId)}
      ORDER BY executed_at DESC, id DESC
      LIMIT 100;`,
  );
  return rows.map((row) => ({
    id: row.id,
    marketId: row.market_id,
    marketName: row.market_name,
    outcomeLabel: row.outcome_label,
    side: row.buyer_user_id === userId ? 'buy' : 'sell',
    priceMicro: row.price_micro,
    sizeMicro: row.size_micro,
    feeMicro: row.fee_micro,
    executedAt: row.executed_at,
    status: row.status,
    batchId: row.batch_id,
    txHash: row.tx_hash,
    blockNumber: row.block_number,
    txUrl: row.tx_hash ? `${AMOY_EXPLORER}/tx/${row.tx_hash}` : null,
  }));
}

/** 0x1e1490…7257 — a hash short enough for a table cell. */
export function shortHash(hash: string, lead = 6, tail = 4): string {
  if (hash.length <= lead + tail + 1) return hash;
  return `${hash.slice(0, lead)}…${hash.slice(-tail)}`;
}
