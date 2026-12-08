import { describe, expect, it } from 'vitest';
import { PaperBroker } from '../src/broker/paperBroker.js';
import { MemoryLedger, replay } from '../src/trader/ledger.js';
import { Trader } from '../src/trader/trader.js';
import type { Notifier } from '../src/notify/notifier.js';
import type { Broker } from '../src/broker/types.js';
import type { Signal, Strategy } from '../src/types.js';
import { candlesFromCloses } from './helpers.js';

/** Strategy whose next answer we set by hand. */
function manual(): Strategy & { next: Signal } {
  const s = { name: 'manual', warmup: 1, next: 'hold' as Signal, onCandle: () => s.next };
  return s;
}

function setup(opts: { broker?: Broker; ledger?: MemoryLedger } = {}) {
  let price = 100;
  const broker = opts.broker ?? new PaperBroker({ initialCash: 1000, feeRate: 0.001, slippageBps: 0, priceOf: () => price });
  const ledger = opts.ledger ?? new MemoryLedger();
  const alerts: string[] = [];
  const notifier: Notifier = { send: async (t) => void alerts.push(t) };
  const strategy = manual();
  const trader = new Trader({ symbol: 'BTCUSDT', strategy, broker, ledger, notifier, positionFraction: 1, maxOrdersPerDay: 10, sleep: async () => {} });
  return { trader, broker, ledger, alerts, strategy, setPrice: (p: number) => (price = p) };
}

const candles = candlesFromCloses([100, 100, 110, 120, 90]);
const upTo = (i: number) => candles.slice(0, i + 1);

describe('Trader', () => {
  it('buys on a buy signal, sells on a sell signal, and reconciles', async () => {
    const t = setup();
    await t.trader.start();
    t.strategy.next = 'buy';
    await t.trader.onCandle(upTo(0));
    expect(t.trader.position).toBeCloseTo(999 / 100);
    t.strategy.next = 'sell';
    t.setPrice(110);
    await t.trader.onCandle(upTo(1));
    expect(t.trader.position).toBe(0);
    const acct = await t.broker.getAccount();
    expect(acct.cash).toBeCloseTo((999 / 100) * 110 * 0.999);
    expect(t.trader.halted).toBeNull();
    expect(t.alerts.filter((a) => a.includes('BUY') || a.includes('SELL'))).toHaveLength(2);
  });

  it('the same candle never trades twice', async () => {
    const t = setup();
    await t.trader.start();
    t.strategy.next = 'buy';
    await t.trader.onCandle(upTo(0));
    t.strategy.next = 'sell';
    await t.trader.onCandle(upTo(0)); // duplicate delivery of the same candle
    expect(t.trader.position).toBeGreaterThan(0);
    expect(t.ledger.events().filter((e) => e.type === 'order_submitted')).toHaveLength(1);
  });

  it('a lost reply does not create a second order: it asks the broker', async () => {
    const t = setup();
    const broker = t.broker as PaperBroker;
    await t.trader.start();
    broker.failNext(1); // order executes, reply is lost
    t.strategy.next = 'buy';
    await t.trader.onCandle(upTo(0));
    const acct = await broker.getAccount();
    expect(acct.cash).toBe(0); // spent once, not twice (twice would be rejected or negative)
    expect(t.trader.position).toBeCloseTo(acct.positions['BTCUSDT']!);
    expect(t.ledger.events().some((e) => e.type === 'order_error')).toBe(true);
    expect(t.trader.halted).toBeNull();
  });

  it('after a restart, state comes back from the ledger and nothing is re-traded', async () => {
    const t = setup();
    await t.trader.start();
    t.strategy.next = 'buy';
    await t.trader.onCandle(upTo(0));

    // "restart": a new Trader over the same ledger and the same broker
    const t2 = setup({ broker: t.broker, ledger: t.ledger });
    await t2.trader.start();
    expect(t2.trader.position).toBeCloseTo(t.trader.position);
    t2.strategy.next = 'buy';
    await t2.trader.onCandle(upTo(0)); // old candle: ignored
    await t2.trader.onCandle(upTo(1)); // new candle, already holding: no order
    expect(t.ledger.events().filter((e) => e.type === 'order_submitted')).toHaveLength(1);
  });

  it('settles an order left in flight by a crash, using the broker', async () => {
    const t = setup();
    // simulate a crash between write-ahead and the reply being recorded
    const req = { clientOrderId: 'manual:BTCUSDT:0:buy', symbol: 'BTCUSDT', side: 'buy' as const, notional: 500 };
    t.ledger.append({ type: 'order_submitted', t: 0, req });
    await t.broker.submitOrder(req);
    await t.trader.start();
    expect(replay(t.ledger.events(), 'BTCUSDT').inFlight.size).toBe(0);
    expect(t.trader.position).toBeCloseTo(499.5 / 100);
    expect(t.trader.halted).toBeNull();
  });

  it('halts and alerts when the broker disagrees with the ledger', async () => {
    const t = setup();
    await t.trader.start();
    t.strategy.next = 'buy';
    await t.trader.onCandle(upTo(0));
    // someone trades manually on the same account behind the bot's back
    await t.broker.submitOrder({ clientOrderId: 'manual-by-hand', symbol: 'BTCUSDT', side: 'sell', qty: 1 });
    expect(await t.trader.reconcile()).toBe(false);
    expect(t.trader.halted).toMatch(/mismatch/);
    expect(t.alerts.some((a) => a.includes('HALTED'))).toBe(true);
    t.strategy.next = 'sell';
    await t.trader.onCandle(upTo(1));
    expect(t.ledger.events().filter((e) => e.type === 'order_submitted')).toHaveLength(1); // no trading while halted
  });

  it('enforces the daily order limit', async () => {
    const t = setup();
    const trader = new Trader({ symbol: 'BTCUSDT', strategy: t.strategy, broker: t.broker, ledger: t.ledger, notifier: { send: async () => {} }, positionFraction: 1, maxOrdersPerDay: 1, sleep: async () => {} });
    await trader.start();
    t.strategy.next = 'buy';
    await trader.onCandle(upTo(0));
    t.strategy.next = 'sell';
    await trader.onCandle(upTo(1));
    expect(trader.halted).toMatch(/daily order limit/);
    expect(trader.position).toBeGreaterThan(0);
  });
});

describe('PaperBroker', () => {
  it('is idempotent by clientOrderId', async () => {
    const b = new PaperBroker({ initialCash: 1000, feeRate: 0, slippageBps: 0, priceOf: () => 10 });
    const r = { clientOrderId: 'x', symbol: 'A', side: 'buy' as const, notional: 100 };
    const o1 = await b.submitOrder(r);
    const o2 = await b.submitOrder(r);
    expect(o2.brokerOrderId).toBe(o1.brokerOrderId);
    expect((await b.getAccount()).cash).toBe(900);
  });
  it('rejects instead of going negative', async () => {
    const b = new PaperBroker({ initialCash: 50, feeRate: 0, slippageBps: 0, priceOf: () => 10 });
    expect((await b.submitOrder({ clientOrderId: 'y', symbol: 'A', side: 'buy', notional: 100 })).status).toBe('rejected');
    expect((await b.submitOrder({ clientOrderId: 'z', symbol: 'A', side: 'sell', qty: 1 })).status).toBe('rejected');
  });
});

describe('Trader with orders that are not filled immediately', () => {
  it('waits for an accepted order, does not stack new orders, then records the fill', async () => {
    const t = setup();
    const broker = t.broker as PaperBroker;
    await t.trader.start();
    broker.holdNext();
    t.strategy.next = 'buy';
    await t.trader.onCandle(upTo(0));
    expect(t.trader.pending).toBe(1);
    expect(t.trader.position).toBe(0);
    expect(t.trader.halted).toBeNull(); // no false reconciliation alarm while pending

    await t.trader.onCandle(upTo(1)); // still pending: no new decision
    expect(t.ledger.events().filter((e) => e.type === 'order_submitted')).toHaveLength(1);

    broker.fillPending();
    await t.trader.onCandle(upTo(2));
    expect(t.trader.pending).toBe(0);
    const last = [...t.ledger.events()].reverse().find((e) => e.type === 'reconcile');
    expect(last).toMatchObject({ ok: true }); // reconciled right after the late fill
    expect((last as { expectedQty: number }).expectedQty).toBeGreaterThan(0);
    expect(t.trader.position).toBeCloseTo((await broker.getAccount()).positions['BTCUSDT']!);
    expect(await t.trader.reconcile()).toBe(true);
  });

  it('a partial fill followed by a cancel still updates the position correctly', async () => {
    const t = setup();
    const broker = t.broker as PaperBroker;
    await t.trader.start();
    broker.holdNext();
    t.strategy.next = 'buy';
    await t.trader.onCandle(upTo(0));
    broker.fillPending(0.4);
    t.strategy.next = 'hold';
    await t.trader.onCandle(upTo(1));
    const held = (await broker.getAccount()).positions['BTCUSDT']!;
    expect(held).toBeGreaterThan(0);
    expect(t.trader.position).toBeCloseTo(held);
    expect(await t.trader.reconcile()).toBe(true);
  });

  it('a pending order survives a restart and is settled afterwards', async () => {
    const t = setup();
    const broker = t.broker as PaperBroker;
    await t.trader.start();
    broker.holdNext();
    t.strategy.next = 'buy';
    await t.trader.onCandle(upTo(0));

    const t2 = setup({ broker, ledger: t.ledger });
    await t2.trader.start();
    expect(t2.trader.pending).toBe(1);
    broker.fillPending();
    await t2.trader.onCandle(upTo(1));
    expect(t2.trader.pending).toBe(0);
    expect(t2.trader.position).toBeGreaterThan(0);
    expect(t2.trader.halted).toBeNull();
  });
});

describe('symbol normalization', () => {
  it('a trader on "BTC/USD" reconciles against positions keyed "BTCUSD"', async () => {
    const broker = new PaperBroker({ initialCash: 1000, feeRate: 0, slippageBps: 0, priceOf: () => 100 });
    const ledger = new MemoryLedger();
    const strategy = manual();
    const trader = new Trader({ symbol: 'BTC/USD', strategy, broker, ledger, notifier: { send: async () => {} }, positionFraction: 0.5, maxOrdersPerDay: 5, sleep: async () => {} });
    await trader.start();
    strategy.next = 'buy';
    await trader.onCandle(upTo(0));
    expect((await broker.getAccount()).positions).toEqual({ BTCUSD: 5 });
    expect(trader.position).toBe(5);
    expect(await trader.reconcile()).toBe(true);
  });
});

describe('fees taken in the asset, and human resume', () => {
  function shrinkPosition(broker: PaperBroker, symbol: string, factor: number) {
    const snap = broker.snapshot();
    snap.positions[symbol] = snap.positions[symbol]! * factor;
    broker.restore(snap);
  }

  it('a small shortfall is adjusted as a fee when feeTolerance allows it', async () => {
    const t = setup();
    const broker = t.broker as PaperBroker;
    const trader = new Trader({ symbol: 'BTCUSDT', strategy: t.strategy, broker, ledger: t.ledger, notifier: { send: async (m) => void t.alerts.push(m) }, positionFraction: 1, maxOrdersPerDay: 5, feeTolerance: 0.005, sleep: async () => {} });
    await trader.start();
    t.strategy.next = 'buy';
    await trader.onCandle(upTo(0));
    shrinkPosition(broker, 'BTCUSDT', 0.9975); // 0.25% fee in the asset
    expect(await trader.reconcile()).toBe(true);
    expect(trader.halted).toBeNull();
    expect(trader.position).toBeCloseTo((await broker.getAccount()).positions['BTCUSDT']!);
    expect(t.ledger.events().some((e) => e.type === 'adjust')).toBe(true);
    expect(replay(t.ledger.events(), 'BTCUSDT').qty).toBeCloseTo(trader.position); // survives restart
  });

  it('a shortfall above the tolerance still halts', async () => {
    const t = setup();
    const broker = t.broker as PaperBroker;
    const trader = new Trader({ symbol: 'BTCUSDT', strategy: t.strategy, broker, ledger: t.ledger, notifier: { send: async () => {} }, positionFraction: 1, maxOrdersPerDay: 5, feeTolerance: 0.005, sleep: async () => {} });
    await trader.start();
    t.strategy.next = 'buy';
    await trader.onCandle(upTo(0));
    shrinkPosition(broker, 'BTCUSDT', 0.98);
    expect(await trader.reconcile()).toBe(false);
    expect(trader.halted).toMatch(/mismatch/);
  });

  it('a halt survives restarts until a human resumes it, and the resume is recorded', async () => {
    const t = setup();
    await t.trader.start();
    t.strategy.next = 'buy';
    await t.trader.onCandle(upTo(0));
    await t.broker.submitOrder({ clientOrderId: 'by-hand', symbol: 'BTCUSDT', side: 'sell', qty: 1 });
    await t.trader.reconcile();
    const t2 = setup({ broker: t.broker, ledger: t.ledger });
    await t2.trader.start();
    expect(t2.trader.halted).not.toBeNull();
    await t2.trader.resume('checked: manual sale was mine');
    expect(t2.trader.halted).toBeNull();
    expect(replay(t.ledger.events(), 'BTCUSDT').halted).toBeNull();
    expect(t.ledger.events().some((e) => e.type === 'resume')).toBe(true);
  });
});

describe('concurrent candles', () => {
  it('two candles delivered back-to-back never place two buys (calls are serialized)', async () => {
    const paper = new PaperBroker({ initialCash: 1000, feeRate: 0, slippageBps: 0, priceOf: () => 100 });
    // A slow broker, like a blockchain: every call takes a while.
    const slow: Broker = {
      name: 'slow',
      submitOrder: async (r) => (await new Promise((ok) => setTimeout(ok, 20)), paper.submitOrder(r)),
      getOrder: async (id) => (await new Promise((ok) => setTimeout(ok, 20)), paper.getOrder(id)),
      getAccount: async () => (await new Promise((ok) => setTimeout(ok, 20)), paper.getAccount()),
    };
    const ledger = new MemoryLedger();
    const strategy = manual();
    strategy.next = 'buy';
    const trader = new Trader({ symbol: 'BTCUSDT', strategy, broker: slow, ledger, notifier: { send: async () => {} }, positionFraction: 0.5, maxOrdersPerDay: 10, sleep: async () => {} });
    await trader.start();
    const history = [...upTo(0)];
    const first = trader.onCandle(history); // not awaited, like the live stream callback
    history.push(candles[1]!); // the caller keeps mutating its array
    const second = trader.onCandle(history);
    await Promise.all([first, second]);
    expect(ledger.events().filter((e) => e.type === 'order_submitted')).toHaveLength(1);
    expect(ledger.events().filter((e) => e.type === 'signal').map((e) => (e as { candleOpenTime: number }).candleOpenTime)).toEqual([candles[0]!.openTime, candles[1]!.openTime]);
    expect(await trader.reconcile()).toBe(true);
  });
});

describe('nothing to buy with', () => {
  it('a buy signal with no cash places no order and does not use up the daily limit', async () => {
    const broker = new PaperBroker({ initialCash: 0, feeRate: 0, slippageBps: 0, priceOf: () => 100 });
    const ledger = new MemoryLedger();
    const strategy = manual();
    strategy.next = 'buy';
    const trader = new Trader({ symbol: 'BTCUSDT', strategy, broker, ledger, notifier: { send: async () => {} }, positionFraction: 1, maxOrdersPerDay: 2, sleep: async () => {} });
    await trader.start();
    for (let i = 0; i < 4; i++) await trader.onCandle(upTo(i));
    expect(ledger.events().filter((e) => e.type === 'order_submitted')).toHaveLength(0);
    expect(trader.halted).toBeNull();
  });
});
