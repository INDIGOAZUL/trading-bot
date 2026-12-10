import { describe, expect, it } from 'vitest';
import { PaperBroker } from '../src/broker/paperBroker.js';
import type { Broker, Order, OrderRequest } from '../src/broker/types.js';
import { parseKlinePrice } from '../src/live/klineStream.js';
import { MemoryLedger, replay } from '../src/trader/ledger.js';
import { Trader, type TraderOptions } from '../src/trader/trader.js';
import type { Signal, Strategy } from '../src/types.js';
import { candlesFromCloses } from './helpers.js';

/** A broker that can go offline or reject sales, around a normal PaperBroker. */
class Flaky implements Broker {
  readonly name = 'flaky';
  offline = false;
  rejectSells = false;
  delay = 0;
  sells: string[] = [];
  constructor(readonly paper: PaperBroker) {}
  private active = 0;
  maxActive = 0;
  private async net() {
    this.maxActive = Math.max(this.maxActive, ++this.active);
    if (this.delay) await new Promise((r) => setTimeout(r, this.delay));
    this.active--;
    if (this.offline) throw new Error('ENETDOWN');
  }
  private readonly rejected = new Map<string, Order>();
  async submitOrder(r: OrderRequest) {
    await this.net();
    if (r.side === 'sell') this.sells.push(r.clientOrderId);
    if (r.side === 'sell' && this.rejectSells) {
      const o: Order = { clientOrderId: r.clientOrderId, brokerOrderId: 'r', symbol: r.symbol, side: 'sell', status: 'rejected', filledQty: 0, avgPrice: 0, fee: 0, submittedAt: 0, rejectReason: 'no' };
      this.rejected.set(r.clientOrderId, o);
      return o;
    }
    return this.paper.submitOrder(r);
  }
  async getOrder(id: string) {
    await this.net();
    return this.rejected.get(id) ?? this.paper.getOrder(id);
  }
  async getAccount() {
    await this.net();
    return this.paper.getAccount();
  }
}

function setup(opts: Partial<TraderOptions> = {}) {
  const w = { price: 100, now: 1_000_000 };
  const broker = new Flaky(new PaperBroker({ initialCash: 1000, feeRate: 0, slippageBps: 0, priceOf: () => w.price }));
  const ledger = new MemoryLedger();
  const alerts: string[] = [];
  const strategy: Strategy & { next: Signal } = { name: 'manual', warmup: 1, next: 'hold', onCandle: () => strategy.next };
  const make = (extra: Partial<TraderOptions> = {}) =>
    new Trader({ symbol: 'BTCUSDT', strategy, broker, ledger, notifier: { send: async (m) => void alerts.push(m) }, positionFraction: 1, maxOrdersPerDay: 10, sleep: async () => {}, now: () => w.now, ...opts, ...extra });
  const trader = make();
  const candles = candlesFromCloses([100, 100, 100, 100, 100, 100]);
  let i = 0;
  return {
    w, broker, ledger, alerts, trader, make, strategy,
    candle: async (signal: Signal, t = trader, close = w.price) => {
      strategy.next = signal;
      await t.onCandle([{ ...candles[i++]!, close }]);
    },
    tick: (price: number, t = trader) => {
      w.price = price;
      w.now += 31_000;
      return t.onPrice(price);
    },
    count: (type: string) => ledger.events().filter((e) => e.type === type).length,
  };
}

describe('live stop-loss', () => {
  it('sells between candles at the stop, not before, and only once', async () => {
    const t = setup({ stopLossPct: 0.1 });
    await t.trader.start();
    await t.candle('buy');
    await t.tick(90.01);
    expect(t.trader.position).toBe(10);
    await t.tick(90);
    expect(t.trader.position).toBe(0);
    await t.tick(80);
    expect(t.broker.sells).toHaveLength(1);
    expect(t.trader.halted).toBeNull(); // like the backtest, the strategy may enter again
    expect((await t.broker.getAccount()).cash).toBeCloseTo(900);
    await t.candle('buy');
    expect(t.trader.position).toBeGreaterThan(0);
    await t.tick(79); // measured from the NEW entry (80)
    expect(t.trader.position).toBeGreaterThan(0);
  });

  it('a burst of prices on a slow broker places one sale', async () => {
    const t = setup({ stopLossPct: 0.1 });
    await t.trader.start();
    await t.candle('buy');
    t.broker.delay = 10;
    await Promise.all([t.tick(89), t.tick(88), t.tick(87), t.candle('sell'), t.tick(86)]);
    expect(t.broker.sells).toHaveLength(1);
    expect(t.trader.position).toBe(0);
  });

  it('keeps trying through an outage with the same order id, and sells once', async () => {
    const t = setup({ stopLossPct: 0.1 });
    await t.trader.start();
    await t.candle('buy');
    t.broker.offline = true;
    await t.tick(85);
    expect(t.trader.pending).toBe(1);
    expect(t.alerts.some((a) => a.includes('still trying'))).toBe(true);
    await expect(t.tick(84)).rejects.toThrow('ENETDOWN');
    t.broker.offline = false;
    await t.tick(83);
    expect(t.trader.position).toBe(0);
    expect(t.broker.sells).toHaveLength(1);
    expect(t.count('order_submitted')).toBe(2); // one buy, one sale
    expect(t.trader.halted).toBeNull();
  });

  it('an exit interrupted by a crash continues after restart, even if the price recovered', async () => {
    const t = setup({ stopLossPct: 0.1 });
    await t.trader.start();
    await t.candle('buy');
    t.ledger.append({ type: 'exit', t: 0, price: 89, reason: 'stop-loss' }); // crash right after deciding
    const again = t.make();
    await again.start();
    await t.candle('hold', again);
    await t.tick(95, again);
    expect(again.position).toBe(0);
  });

  it('a rejected sale is retried with a pause, then asks for a human', async () => {
    const t = setup({ stopLossPct: 0.1 });
    await t.trader.start();
    await t.candle('buy');
    t.broker.rejectSells = true;
    await t.tick(85);
    await t.trader.onPrice(85); // too soon: no second attempt
    expect(t.broker.sells).toHaveLength(1);
    for (let i = 0; i < 8; i++) await t.tick(85);
    expect(t.broker.sells).toHaveLength(5);
    expect(new Set(t.broker.sells).size).toBe(5);
    expect(t.trader.halted).toMatch(/by hand/);
  });

  it('still protects after the daily order limit stopped the strategy', async () => {
    const t = setup({ stopLossPct: 0.1, maxOrdersPerDay: 1 });
    await t.trader.start();
    await t.candle('buy');
    await t.candle('sell');
    expect(t.trader.halted).toMatch(/daily order limit/);
    expect(t.trader.position).toBe(10);
    await t.tick(89);
    expect(t.trader.position).toBe(0);
  });

  it('does not sell when the books do not match, but warns once', async () => {
    const t = setup({ stopLossPct: 0.1 });
    await t.trader.start();
    await t.candle('buy');
    await t.broker.paper.submitOrder({ clientOrderId: 'by-hand', symbol: 'BTCUSDT', side: 'sell', qty: 1 });
    await t.trader.reconcile();
    await t.tick(80);
    await t.tick(79);
    expect(t.broker.sells).toHaveLength(0);
    expect(t.alerts.filter((a) => a.includes('by hand'))).toHaveLength(1);
  });
});

describe('brakes and strategy together', () => {
  it('never talk to the broker at the same time', async () => {
    const t = setup({ stopLossPct: 0.1 });
    await t.trader.start();
    t.broker.delay = 10;
    const buy = t.candle('buy');
    await new Promise((r) => setTimeout(r, 15)); // the buy is in flight
    await Promise.all([buy, t.tick(99)]);
    expect(t.broker.maxActive).toBe(1);
  });

  it('the strategy does not send its own order while an exit is being retried', async () => {
    const t = setup({ stopLossPct: 0.1 });
    await t.trader.start();
    await t.candle('buy');
    t.broker.rejectSells = true;
    await t.tick(85);
    await t.candle('sell');
    expect(t.broker.sells).toHaveLength(1);
  });
});

describe('live drawdown kill switch', () => {
  it('turned on later, it counts what the bot already did', async () => {
    const t = setup();
    await t.trader.start();
    await t.candle('buy');
    const later = t.make({ maxDrawdownHalt: 0.2 });
    await later.start();
    expect(replay(t.ledger.events(), 'BTCUSDT').capital).toBe(1000);
  });

  it('a mismatch found after the kill switch becomes the stricter halt', async () => {
    const t = setup({ maxDrawdownHalt: 0.2 });
    await t.trader.start();
    await t.candle('buy');
    await t.tick(75);
    await t.broker.paper.submitOrder({ clientOrderId: 'by-hand', symbol: 'BTCUSDT', side: 'buy', notional: 100 });
    await t.trader.reconcile();
    expect(t.trader.halted).toMatch(/mismatch/);
  });

  it('sells, halts, stays halted after a restart, and a resume measures from the new level', async () => {
    const t = setup({ maxDrawdownHalt: 0.2 });
    await t.trader.start();
    await t.candle('buy');
    t.w.price = 150;
    await t.candle('hold'); // peak equity 1500
    const again = t.make(); // the peak must survive a restart
    await again.start();
    await t.tick(121, again);
    expect(again.position).toBe(10);
    await t.tick(120, again);
    expect(again.position).toBe(0);
    expect(again.halted).toMatch(/drawdown/);

    const third = t.make();
    await third.start();
    expect(third.halted).toMatch(/drawdown/);
    await t.candle('buy', third);
    expect(third.position).toBe(0);
    await third.resume('reviewed');
    await t.tick(120, third);
    expect(third.halted).toBeNull(); // does not fire again at once
    await t.candle('buy', third);
    expect(third.position).toBeGreaterThan(0);
  });

  it('finishes the sale after an outage even though it is halted', async () => {
    const t = setup({ maxDrawdownHalt: 0.2 });
    await t.trader.start();
    await t.candle('buy');
    t.broker.offline = true;
    await t.tick(75);
    t.broker.offline = false;
    await t.tick(74);
    expect(t.trader.position).toBe(0);
    expect(t.trader.halted).toMatch(/drawdown/);
  });

  it('a withdrawal from the account is not mistaken for a loss', async () => {
    const t = setup({ maxDrawdownHalt: 0.2, positionFraction: 0.5 });
    await t.trader.start();
    await t.candle('buy');
    t.broker.paper.restore({ ...t.broker.paper.snapshot(), cash: 0 });
    await t.tick(99);
    expect(t.trader.halted).toBeNull();
  });

  it('a replayed ledger gives the same capital, flow and peak', async () => {
    const t = setup({ maxDrawdownHalt: 0.5 });
    await t.trader.start();
    await t.candle('buy');
    t.w.price = 130;
    await t.candle('hold');
    await t.candle('sell');
    expect(replay(t.ledger.events(), 'BTCUSDT')).toMatchObject({ capital: 1000, cashFlow: 300, peak: 1300, qty: 0, entryPrice: null });
  });
});

describe('price feed', () => {
  it('alerts once when prices stop while holding', async () => {
    const t = setup({ stopLossPct: 0.1 });
    await t.trader.start();
    t.w.now += 600_000;
    await t.trader.checkFeed();
    expect(t.alerts).toHaveLength(0); // nothing held, nothing to protect
    await t.candle('buy');
    const before = t.alerts.length;
    await t.trader.checkFeed();
    await t.trader.checkFeed();
    expect(t.alerts.slice(before)).toEqual([expect.stringContaining('no prices')]);
  });

  it('reads the price of an open candle and ignores bad data', async () => {
    expect(parseKlinePrice(JSON.stringify({ e: 'kline', k: { x: false, c: '101.5' } }))).toBe(101.5);
    for (const bad of ['x', 'null', '{"e":"trade"}', '{"e":"kline","k":{"c":"0"}}', '{"e":"kline"}']) expect(parseKlinePrice(bad)).toBeNull();
    const t = setup({ stopLossPct: 0.1 });
    await t.trader.start();
    await t.candle('buy');
    for (const p of [0, -1, NaN]) await t.trader.onPrice(p);
    expect(t.trader.position).toBe(10);
  });

  it('rejects impossible settings', () => {
    for (const v of [0, 1, 10, NaN]) {
      expect(() => setup({ stopLossPct: v })).toThrow();
      expect(() => setup({ maxDrawdownHalt: v })).toThrow();
    }
  });
});
