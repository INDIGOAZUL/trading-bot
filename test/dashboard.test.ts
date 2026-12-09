import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDashboard, loadBots } from '../src/dashboard/server.js';
import { parseLedger, parseLedgerName, summarize } from '../src/dashboard/summary.js';
import type { LedgerEvent } from '../src/trader/ledger.js';
import type { Order, Side } from '../src/broker/types.js';

const FILE = 'ledger-alpaca-BTCUSD-1m-buy-and-hold.jsonl';
const order = (id: string, side: Side, filledQty: number, avgPrice: number, over: Partial<Order> = {}): Order => ({ clientOrderId: id, brokerOrderId: `b-${id}`, symbol: 'BTCUSD', side, status: 'filled', filledQty, avgPrice, fee: 0, submittedAt: 1, ...over });
const signal = (t: number, close: number): LedgerEvent => ({ type: 'signal', t, candleOpenTime: t - 60_000, close, signal: 'buy' });
const submit = (t: number, id: string, side: Side): LedgerEvent => ({ type: 'order_submitted', t, req: { clientOrderId: id, symbol: 'BTC/USD', side } });
const result = (t: number, o: Order): LedgerEvent => ({ type: 'order_result', t, order: o });

describe('dashboard summary', () => {
  it('reads venue, symbol, interval and strategy from the file name', () => {
    expect(parseLedgerName(FILE)).toMatchObject({ venue: 'alpaca', symbol: 'BTCUSD', interval: '1m', strategy: 'buy-and-hold' });
    expect(parseLedgerName('ledger-onchain-sepolia-33bc87f3-WETHUSDC-1m-sma-cross-5-20.jsonl')).toMatchObject({ venue: 'sepolia', symbol: 'WETHUSDC', strategy: 'sma-cross-5-20' });
    expect(parseLedgerName('ledger-onchain-7defcfd4-WETHUSDC-1h-buy-and-hold.jsonl')).toMatchObject({ venue: 'anvil', interval: '1h' });
    expect(parseLedgerName('ledger-odd.jsonl')).toMatchObject({ venue: 'unknown' });
  });

  it('computes open and closed profit by average cost, fees included', () => {
    const ev = [signal(1, 100), submit(2, 'a', 'buy'), result(3, order('a', 'buy', 2, 100, { fee: 2 })), signal(4, 110), submit(5, 'b', 'sell'), result(6, order('b', 'sell', 1, 110, { fee: 1 }))];
    const s = summarize(FILE, ev, 10);
    expect(s).toMatchObject({ symbol: 'BTC/USD', state: 'holding', position: 1, avgCost: 101 });
    expect(s.realizedPnl).toBeCloseTo(110 - 1 - 101);
    expect(s.unrealizedPnl).toBeCloseTo(110 - 101);
  });

  it('a fee taken in the asset raises the average cost: same money, fewer units', () => {
    const s = summarize(FILE, [signal(1, 100), submit(2, 'a', 'buy'), result(3, order('a', 'buy', 1, 100)), { type: 'adjust', t: 4, from: 1, to: 0.9975, reason: 'fee' }], 10);
    expect(s.position).toBe(0.9975);
    expect(s.avgCost).toBeCloseTo(100 / 0.9975);
    expect(s.unrealizedPnl).toBeCloseTo(-0.25);
  });

  it('counts a result written twice only once, like the trader', () => {
    const r = result(3, order('a', 'buy', 1, 100));
    const s = summarize(FILE, [signal(1, 100), submit(2, 'a', 'buy'), r, r], 10);
    expect(s.trades).toHaveLength(1);
    expect(s.avgCost).toBe(100);
  });

  it('hides profit and loss when fills come from an unrelated market (testnet pool)', () => {
    const s = summarize(FILE, [signal(1, 1436), submit(2, 'a', 'buy'), result(3, order('a', 'buy', 0.0004, 45_809))], 10);
    expect(s.priceMismatch).toBe(true);
    expect(s.unrealizedPnl).toBeNull();
  });

  it('shows halted, working and stopped states', () => {
    const base = [signal(1_000, 100), submit(2_000, 'a', 'buy')];
    expect(summarize(FILE, base, 3_000)).toMatchObject({ state: 'working', live: true });
    expect(summarize(FILE, base, 10 * 60_000).live).toBe(false);
    const halted: LedgerEvent[] = [...base, { type: 'halt', t: 3_000, reason: 'mismatch' }];
    expect(summarize(FILE, halted, 4_000)).toMatchObject({ state: 'halted', haltReason: 'mismatch' });
    expect(summarize(FILE, [...halted, { type: 'resume', t: 4_000, note: 'ok' }], 5_000).haltReason).toBeNull();
  });

  it('tolerates a half-written last line but not corruption in the middle', () => {
    const line = JSON.stringify(signal(1, 100));
    expect(parseLedger(`${line}\n{"type":"sig`)).toHaveLength(1);
    expect(() => parseLedger(`${line}\n{"type":"sig\n${line}\n`)).toThrow(/line 2/);
  });
});

describe('dashboard server', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dash-'));
  const server = createDashboard(dir);
  let port = 0;
  beforeAll(async () => {
    writeFileSync(join(dir, FILE), `${JSON.stringify(signal(1, 100))}\n`);
    writeFileSync(join(dir, 'ledger-local-BAD-1m-x.jsonl'), 'nope\n{}\n');
    writeFileSync(join(dir, '.env'), 'SECRET=1');
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => {
    server.close();
    rmSync(dir, { recursive: true });
  });
  // Raw http: fetch() would normalize "../" and forbid changing Host.
  const call = (path: string, opts: { method?: string; host?: string } = {}) =>
    new Promise<{ status: number; body: string }>((ok, fail) => {
      const r = request({ host: '127.0.0.1', port, path, method: opts.method ?? 'GET', headers: { host: opts.host ?? `localhost:${port}` } }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => ok({ status: res.statusCode ?? 0, body }));
      });
      r.on('error', fail);
      r.end();
    });

  it('serves the page and the bots; one corrupt ledger does not hide the rest', async () => {
    expect((await call('/')).body).toContain('<title>Trading bot dashboard</title>');
    const res = JSON.parse((await call('/api/bots')).body) as Awaited<ReturnType<typeof loadBots>>;
    expect(res.bots).toHaveLength(1);
    expect(res.errors[0]).toMatch(/BAD.*line 1/);
  });

  it('is read-only, localhost-only, and serves nothing else from disk', async () => {
    expect((await call('/api/bots', { method: 'POST' })).status).toBe(405);
    expect((await call('/api/bots', { host: 'evil.example' })).status).toBe(403);
    for (const p of ['/.env', '/../.env', '/%2e%2e/.env', '/data/.env', '/constructor']) expect((await call(p)).status).toBe(404);
  });
});
