import { describe, expect, it } from 'vitest';
import { AlpacaBroker, mapOrder } from '../src/broker/alpaca.js';

const creds = { keyId: 'PK_TEST_KEY', secretKey: 'SECRET_TEST_VALUE' };
const order = (over: Record<string, unknown> = {}) => ({
  id: 'abc', client_order_id: 'c1', symbol: 'BTC/USD', side: 'buy', status: 'filled',
  filled_qty: '0.5', filled_avg_price: '40000', submitted_at: '2026-01-01T00:00:00Z', filled_at: '2026-01-01T00:00:01Z', ...over,
});

/** Fake fetch: routes by "METHOD path" and records calls. */
function fakeFetch(routes: Record<string, { status: number; body: unknown }>) {
  const calls: Array<{ key: string; init: RequestInit | undefined }> = [];
  const f = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const key = `${init?.method ?? 'GET'} ${u.pathname}`;
    calls.push({ key, init });
    const r = routes[key] ?? { status: 404, body: { message: 'not found' } };
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as typeof fetch;
  return { f, calls };
}

describe('Alpaca adapter', () => {
  it('maps statuses: working orders are "accepted", partial + canceled keeps the filled qty', () => {
    expect(mapOrder(order({ status: 'partially_filled', filled_qty: '0.2' }) as never).status).toBe('accepted');
    expect(mapOrder(order({ status: 'new', filled_qty: '0' }) as never).status).toBe('accepted');
    const c = mapOrder(order({ status: 'canceled', filled_qty: '0.2' }) as never);
    expect([c.status, c.filledQty]).toEqual(['canceled', 0.2]);
    expect(mapOrder(order() as never).symbol).toBe('BTCUSD');
  });

  it('sends a market order with client_order_id, notional for buys, gtc for crypto', async () => {
    const { f, calls } = fakeFetch({ 'POST /v2/orders': { status: 200, body: order() } });
    const b = new AlpacaBroker(creds, f);
    const o = await b.submitOrder({ clientOrderId: 'c1', symbol: 'BTC/USD', side: 'buy', notional: 123.456 });
    expect(o.status).toBe('filled');
    const sent = JSON.parse(String(calls[0]!.init!.body));
    expect(sent).toMatchObject({ symbol: 'BTC/USD', side: 'buy', type: 'market', time_in_force: 'gtc', client_order_id: 'c1', notional: '123.46' });
  });

  it('a duplicate client_order_id (422) returns the existing order instead of failing', async () => {
    const { f } = fakeFetch({
      'POST /v2/orders': { status: 422, body: { message: 'client_order_id must be unique' } },
      'GET /v2/orders:by_client_order_id': { status: 200, body: order() },
    });
    const o = await new AlpacaBroker(creds, f).submitOrder({ clientOrderId: 'c1', symbol: 'BTC/USD', side: 'buy', notional: 10 });
    expect(o.brokerOrderId).toBe('abc');
  });

  it('unknown order -> undefined; account normalizes crypto symbols', async () => {
    const { f } = fakeFetch({
      'GET /v2/account': { status: 200, body: { cash: '1000.5' } },
      'GET /v2/positions': { status: 200, body: [{ symbol: 'BTCUSD', qty: '0.25' }, { symbol: 'SPY', qty: '3' }] },
    });
    const b = new AlpacaBroker(creds, f);
    expect(await b.getOrder('nope')).toBeUndefined();
    expect(await b.getAccount()).toEqual({ cash: 1000.5, positions: { BTCUSD: 0.25, SPY: 3 } });
  });

  it('refuses any endpoint other than paper', () => {
    expect(() => new AlpacaBroker({ ...creds, baseUrl: 'https://api.alpaca.markets' })).toThrow(/PAPER/);
  });

  it('errors never contain the keys', async () => {
    const { f } = fakeFetch({ 'GET /v2/account': { status: 401, body: { message: 'unauthorized' } } });
    const err = await new AlpacaBroker(creds, f).getAccount().catch((e: Error) => e);
    expect(String(err)).toMatch(/401/);
    expect(String(err)).not.toMatch(/PK_TEST_KEY|SECRET_TEST_VALUE/);
  });
});
