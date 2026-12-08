import type { Account, Broker, Order, OrderRequest, OrderStatus } from './types.js';

/**
 * Alpaca adapter (https://docs.alpaca.markets). Paper trading by default.
 *
 * Mapping notes:
 *  - client_order_id is passed through, and Alpaca rejects a duplicate with 422,
 *    so a retried submit is resolved by looking the order up by that id.
 *  - Crypto symbols are "BTC/USD" in orders but "BTCUSD" in positions; both are
 *    normalized by removing the slash.
 *  - Stock orders use time_in_force "day", crypto "gtc".
 *  - Fees: stock trades are commission-free. Crypto fees are taken out of the
 *    purchased asset AFTER the fill: filled_qty is gross, the position ends up
 *    slightly smaller (found in a live paper run: 0.25%). `fee` is reported as 0
 *    and the Trader's feeTolerance reconciles the difference explicitly.
 */

export const ALPACA_PAPER_URL = 'https://paper-api.alpaca.markets';
export const ALPACA_DATA_URL = 'https://data.alpaca.markets';

export interface AlpacaCredentials {
  keyId: string;
  secretKey: string;
  /** Defaults to the PAPER endpoint. A live URL must be passed explicitly. */
  baseUrl?: string;
}

export function credentialsFromEnv(env: NodeJS.ProcessEnv = process.env): AlpacaCredentials {
  const keyId = env['ALPACA_KEY_ID'];
  const secretKey = env['ALPACA_SECRET_KEY'];
  if (!keyId || !secretKey) throw new Error('ALPACA_KEY_ID and ALPACA_SECRET_KEY must be set in .env');
  return { keyId, secretKey, baseUrl: ALPACA_PAPER_URL };
}

const norm = (symbol: string) => symbol.replace('/', '').toUpperCase();
const isCrypto = (symbol: string) => symbol.includes('/');

interface AlpacaOrder {
  id: string;
  client_order_id: string;
  symbol: string;
  side: 'buy' | 'sell';
  status: string;
  filled_qty: string | null;
  filled_avg_price: string | null;
  submitted_at: string | null;
  filled_at: string | null;
}

const FINAL: Record<string, OrderStatus> = {
  filled: 'filled',
  canceled: 'canceled',
  expired: 'canceled',
  done_for_day: 'canceled',
  rejected: 'rejected',
};

export function mapOrder(o: AlpacaOrder): Order {
  const filledQty = Number(o.filled_qty ?? 0);
  const order: Order = {
    clientOrderId: o.client_order_id,
    brokerOrderId: o.id,
    symbol: norm(o.symbol),
    side: o.side,
    status: FINAL[o.status] ?? 'accepted', // new, accepted, pending_new, partially_filled, ...
    filledQty: Number.isFinite(filledQty) ? filledQty : 0,
    avgPrice: Number(o.filled_avg_price ?? 0) || 0,
    fee: 0,
    submittedAt: o.submitted_at ? Date.parse(o.submitted_at) : 0,
  };
  if (o.filled_at) order.filledAt = Date.parse(o.filled_at);
  if (o.status === 'rejected') order.rejectReason = 'rejected by Alpaca';
  return order;
}

export class AlpacaError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export class AlpacaBroker implements Broker {
  readonly name = 'alpaca-paper';
  private readonly base: string;

  constructor(private readonly creds: AlpacaCredentials, private readonly fetchImpl: typeof fetch = fetch) {
    this.base = creds.baseUrl ?? ALPACA_PAPER_URL;
    if (this.base !== ALPACA_PAPER_URL) throw new Error('Refusing to trade outside the Alpaca PAPER endpoint in this project.');
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const init: RequestInit = {
      method,
      headers: {
        'APCA-API-KEY-ID': this.creds.keyId,
        'APCA-API-SECRET-KEY': this.creds.secretKey,
        'content-type': 'application/json',
      },
      signal: AbortSignal.timeout(15_000),
    };
    if (body !== undefined) init.body = JSON.stringify(body);
    const res = await this.fetchImpl(`${this.base}${path}`, init);
    const text = await res.text();
    // Never echo request headers (they hold the keys); only the response.
    if (!res.ok) throw new AlpacaError(res.status, `Alpaca ${method} ${path} → HTTP ${res.status}: ${text.slice(0, 300)}`);
    return (text ? JSON.parse(text) : null) as T;
  }

  async submitOrder(req: OrderRequest): Promise<Order> {
    const body: Record<string, string> = {
      symbol: req.symbol,
      side: req.side,
      type: 'market',
      time_in_force: isCrypto(req.symbol) ? 'gtc' : 'day',
      client_order_id: req.clientOrderId,
    };
    if (req.side === 'buy') {
      if (!(req.notional && req.notional > 0)) throw new Error('buy needs a positive notional');
      body['notional'] = req.notional.toFixed(2);
    } else {
      if (!(req.qty && req.qty > 0)) throw new Error('sell needs a positive qty');
      body['qty'] = String(req.qty);
    }
    try {
      return mapOrder(await this.call<AlpacaOrder>('POST', '/v2/orders', body));
    } catch (err) {
      // Duplicate client_order_id: the order already exists, return it (idempotency).
      if (err instanceof AlpacaError && err.status === 422) {
        const existing = await this.getOrder(req.clientOrderId);
        if (existing) return existing;
      }
      throw err;
    }
  }

  async getOrder(clientOrderId: string): Promise<Order | undefined> {
    try {
      return mapOrder(await this.call<AlpacaOrder>('GET', `/v2/orders:by_client_order_id?client_order_id=${encodeURIComponent(clientOrderId)}`));
    } catch (err) {
      if (err instanceof AlpacaError && err.status === 404) return undefined;
      throw err;
    }
  }

  async getAccount(): Promise<Account> {
    const acct = await this.call<{ cash: string }>('GET', '/v2/account');
    const positions = await this.call<Array<{ symbol: string; qty: string }>>('GET', '/v2/positions');
    const out: Record<string, number> = {};
    for (const p of positions) out[norm(p.symbol)] = Number(p.qty);
    return { cash: Number(acct.cash), positions: out };
  }

  /** Account status for a connectivity check: no keys, no balances beyond what the owner sees. */
  async status(): Promise<{ status: string; currency: string; cash: number; buyingPower: number; cryptoStatus: string | null }> {
    const a = await this.call<{ status: string; currency: string; cash: string; buying_power: string; crypto_status?: string }>('GET', '/v2/account');
    return { status: a.status, currency: a.currency, cash: Number(a.cash), buyingPower: Number(a.buying_power), cryptoStatus: a.crypto_status ?? null };
  }
}

/** Daily stock bars from Alpaca Market Data (split/dividend adjusted). */
export async function fetchStockBars(creds: AlpacaCredentials, symbol: string, start: string, fetchImpl: typeof fetch = fetch) {
  const out: Array<{ openTime: number; closeTime: number; open: number; high: number; low: number; close: number; volume: number }> = [];
  let pageToken: string | undefined;
  const end = new Date(Date.now() - 86_400_000).toISOString(); // free plans cannot query the most recent minutes
  do {
    const qs = new URLSearchParams({ symbols: symbol, timeframe: '1Day', start, end, limit: '10000', adjustment: 'all' });
    if (pageToken) qs.set('page_token', pageToken);
    const res = await fetchImpl(`${ALPACA_DATA_URL}/v2/stocks/bars?${qs}`, {
      headers: { 'APCA-API-KEY-ID': creds.keyId, 'APCA-API-SECRET-KEY': creds.secretKey },
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Alpaca data → HTTP ${res.status}: ${text.slice(0, 300)}`);
    const json = JSON.parse(text) as { bars: Record<string, Array<{ t: string; o: number; h: number; l: number; c: number; v: number }>>; next_page_token: string | null };
    for (const b of json.bars[symbol] ?? []) {
      const t = Date.parse(b.t);
      out.push({ openTime: t, closeTime: t + 86_400_000 - 1, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v });
    }
    pageToken = json.next_page_token ?? undefined;
  } while (pageToken);
  return out;
}
