/**
 * Place one matched trade between two sandbox accounts through the matching
 * engine, then wait for the batcher to settle it on Amoy and print the receipt.
 *
 *   node services/test-trade.ts <buyerUserId> <sellerUserId> <marketId> [price] [quantity]
 */
import WebSocket from 'ws';
import { openDb } from './shared/db.ts';

const [buyerUserId, sellerUserId, marketId, priceArg, qtyArg] = process.argv.slice(2);
if (!buyerUserId || !sellerUserId || !marketId) {
  console.error('usage: node services/test-trade.ts <buyerUserId> <sellerUserId> <marketId> [price] [quantity]');
  process.exit(2);
}
const price = Number(priceArg || 0.62);
const quantity = Number(qtyArg || 10);
const SME_URL = process.env.SME_URL || `ws://127.0.0.1:${process.env.SME_PORT || 8085}`;

const ws = new WebSocket(SME_URL);
let tradeId: string | null = null;

const order = (side: 'buy' | 'sell', userId: string) => ({
  type: 'PLACE_ORDER',
  order: {
    id: `ord-${side}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    user_id: userId,
    market_id: marketId,
    outcome_token_id: '0',
    side,
    price,
    quantity,
    remaining_quantity: quantity,
  },
});

ws.on('open', () => {
  console.log(`connected to ${SME_URL}; buyer ${buyerUserId} / seller ${sellerUserId}`);
  ws.send(JSON.stringify(order('buy', buyerUserId)));
  ws.send(JSON.stringify(order('sell', sellerUserId)));
});

ws.on('message', (data) => {
  const msg = JSON.parse(data.toString());
  if (msg.type === 'TRADE') {
    tradeId = msg.trade.id;
    console.log('matched trade', tradeId, `${msg.trade.quantity} @ ${msg.trade.price}`);
    ws.close();
    waitForReceipt(tradeId!);
  }
});

ws.on('error', (err) => {
  console.error('engine error:', err.message);
  process.exit(1);
});

async function waitForReceipt(id: string) {
  const db = openDb();
  for (let i = 0; i < 90; i++) {
    const row = db
      .prepare('SELECT id, status, batch_id, tx_hash, block_number, last_error FROM sandbox_trades WHERE id = ?')
      .get(id) as any;
    if (row?.status === 'settled' && row.tx_hash) {
      console.log(JSON.stringify(row, null, 2));
      console.log(`https://amoy.polygonscan.com/tx/${row.tx_hash}`);
      process.exit(0);
    }
    if (i % 10 === 0) console.log('status:', row?.status ?? 'not recorded', row?.last_error ?? '');
    await new Promise((r) => setTimeout(r, 1000));
  }
  console.error('trade did not settle in time');
  process.exit(1);
}
