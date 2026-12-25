/**
 * Sangoma matching engine — sandbox.
 *
 * Trades match instantly here (in memory, price-time priority) and every fill
 * is written to `sandbox_trades` in the sandbox SQLite database with status
 * 'pending'. The settlement batcher (services/batcher) picks pending fills up,
 * settles them on Polygon Amoy in one transaction and writes the receipt back.
 *
 * Port: SME_PORT (default 8080). On this box 8080 is taken by the platform's
 * own API, so the sandbox runs the engine on SME_PORT=8085.
 */
import { WebSocketServer, WebSocket } from 'ws';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { feeMicroFor, nowIso, openDb } from '../shared/db.ts';

const PORT = Number(process.env.SME_PORT || 8080);
const ORDERS_LOG = path.join(import.meta.dirname, 'orders.jsonl');
const TRADES_LOG = path.join(import.meta.dirname, 'trades.jsonl');

interface Order {
  id: string;
  user_id: string;
  market_id: string;
  outcome_token_id: string;
  side: 'buy' | 'sell';
  price: number;
  quantity: number;
  remaining_quantity: number;
  status: 'open' | 'filled' | 'partial' | 'cancelled';
  signature?: string;
  timestamp: number;
}

interface Trade {
  id: string;
  market_id: string;
  outcome_token_id: string;
  buy_order_id: string;
  sell_order_id: string;
  buyer_user_id: string;
  seller_user_id: string;
  price: number;
  quantity: number;
  executed_at: string;
}

class OrderBook {
  buyOrders: Order[] = [];
  sellOrders: Order[] = [];

  addOrder(order: Order) {
    if (order.side === 'buy') {
      this.buyOrders.push(order);
      this.buyOrders.sort((a, b) => b.price - a.price || a.timestamp - b.timestamp);
    } else {
      this.sellOrders.push(order);
      this.sellOrders.sort((a, b) => a.price - b.price || a.timestamp - b.timestamp);
    }
  }

  match(): Trade[] {
    const trades: Trade[] = [];
    while (this.buyOrders.length > 0 && this.sellOrders.length > 0) {
      const bestBuy = this.buyOrders[0];
      const bestSell = this.sellOrders[0];

      if (bestBuy.price >= bestSell.price) {
        const matchPrice = bestSell.price; // Seller's price
        const matchQuantity = Math.min(bestBuy.remaining_quantity, bestSell.remaining_quantity);

        const trade: Trade = {
          id: `0x${randomBytes(16).toString('hex')}`,
          market_id: bestBuy.market_id,
          outcome_token_id: bestBuy.outcome_token_id,
          buy_order_id: bestBuy.id,
          sell_order_id: bestSell.id,
          buyer_user_id: bestBuy.user_id,
          seller_user_id: bestSell.user_id,
          price: matchPrice,
          quantity: matchQuantity,
          executed_at: nowIso(),
        };

        trades.push(trade);

        bestBuy.remaining_quantity -= matchQuantity;
        bestSell.remaining_quantity -= matchQuantity;

        if (bestBuy.remaining_quantity === 0) {
          bestBuy.status = 'filled';
          this.buyOrders.shift();
        } else {
          bestBuy.status = 'partial';
        }

        if (bestSell.remaining_quantity === 0) {
          bestSell.status = 'filled';
          this.sellOrders.shift();
        } else {
          bestSell.status = 'partial';
        }
      } else {
        break;
      }
    }
    return trades;
  }
}

/** Write a matched fill to SQLite so the batcher can settle it on Amoy. */
function recordFill(trade: Trade) {
  const db = openDb();
  const priceMicro = Math.round(trade.price * 1_000_000);
  const sizeMicro = Math.round(trade.quantity * 1_000_000);
  db.prepare(
    `INSERT OR IGNORE INTO sandbox_trades
       (id, market_id, outcome_token_id, buyer_user_id, seller_user_id,
        price_micro, size_micro, fee_micro, executed_at, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
  ).run(
    trade.id,
    trade.market_id,
    trade.outcome_token_id,
    trade.buyer_user_id,
    trade.seller_user_id,
    priceMicro,
    sizeMicro,
    feeMicroFor(priceMicro, sizeMicro),
    trade.executed_at,
  );
}

class MatchingEngine {
  orderBooks: Map<string, OrderBook> = new Map(); // key: market_id:outcome_token_id
  wss: WebSocketServer;

  constructor() {
    this.wss = new WebSocketServer({ port: PORT });
    console.log(`Sangoma Matching Engine listening on port ${PORT}`);

    this.wss.on('connection', (ws) => {
      console.log('New client connected');
      ws.on('message', (data) => this.handleMessage(ws, data));
    });
  }

  async handleMessage(ws: WebSocket, data: any) {
    try {
      const message = JSON.parse(data.toString());
      if (message.type === 'PLACE_ORDER' || message.type === 'place_order') {
        await this.placeOrder(ws, message.order);
      } else if (message.type === 'CANCEL_ORDER') {
        this.cancelOrder(ws, message.orderId);
      } else if (message.type === 'SUBSCRIBE') {
        // Handle subscription to market updates
      }
    } catch (err) {
      console.error('Error handling message:', err);
      ws.send(JSON.stringify({ type: 'ERROR', message: 'Invalid message format' }));
    }
  }

  async placeOrder(ws: WebSocket, orderData: any) {
    const order: Order = {
      ...orderData,
      id: orderData.id || `0x${randomBytes(16).toString('hex')}`,
      remaining_quantity: orderData.quantity,
      status: 'open',
      timestamp: Date.now(),
    };

    const bookKey = `${order.market_id}:${order.outcome_token_id}`;
    if (!this.orderBooks.has(bookKey)) {
      this.orderBooks.set(bookKey, new OrderBook());
    }

    const book = this.orderBooks.get(bookKey)!;
    book.addOrder(order);
    this.logOrder(order);

    const trades = book.match();
    trades.forEach((trade) => {
      this.logTrade(trade);
      try {
        recordFill(trade);
      } catch (err) {
        console.error('Failed to record fill for settlement:', err);
      }
      this.broadcast({ type: 'TRADE', trade });
    });

    ws.send(JSON.stringify({ type: 'ORDER_PLACED', order }));
    this.broadcast({ type: 'BOOK_UPDATE', market_id: order.market_id });
  }

  cancelOrder(ws: WebSocket, orderId: string) {
    ws.send(JSON.stringify({ type: 'ORDER_CANCELLED', orderId }));
  }

  logOrder(order: Order) {
    fs.appendFileSync(ORDERS_LOG, JSON.stringify(order) + '\n');
  }

  logTrade(trade: Trade) {
    fs.appendFileSync(TRADES_LOG, JSON.stringify(trade) + '\n');
  }

  broadcast(message: any) {
    const payload = JSON.stringify(message);
    this.wss.clients.forEach((client) => {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    });
  }
}

new MatchingEngine();
