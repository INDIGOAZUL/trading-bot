import { describe, expect, it } from 'vitest';
import { runBacktest } from '../src/backtest/engine.js';
import { buyAndHold } from '../src/strategies/buyAndHold.js';
import { candlesFromCloses, scripted } from './helpers.js';

const H = 3_600_000;
const noCosts = { initialCash: 1000, feeRate: 0, slippageBps: 0, intervalMs: H };

describe('runBacktest', () => {
  it('fills at the NEXT open, never at the signal candle (no look-ahead)', () => {
    // signal "buy" on candle 0 (close 100) -> filled at open of candle 1 (= 110)
    const c = candlesFromCloses([100, 120, 130], [100, 110, 125]);
    const r = runBacktest(c, scripted(['buy']), noCosts);
    const qty = 1000 / 110;
    expect(r.equity[1]!.equity).toBeCloseTo(qty * 120);
    expect(r.metrics.totalReturn).toBeCloseTo((qty * 130) / 1000 - 1);
  });

  it('the strategy only ever sees closed candles up to the current one', () => {
    const s = scripted([], 3);
    runBacktest(candlesFromCloses([1, 2, 3, 4, 5]), s, noCosts);
    // warmup 3 -> first call with 3 candles; never called on the last candle (no next open to fill)
    expect(s.calls).toEqual([3, 4]);
  });

  it('records a round trip with fees and slippage on both sides', () => {
    const c = candlesFromCloses([100, 100, 100, 100], [100, 100, 100, 100]);
    const r = runBacktest(c, scripted(['buy', 'sell']), { initialCash: 1000, feeRate: 0.001, slippageBps: 10, intervalMs: H });
    expect(r.trades).toHaveLength(1);
    const t = r.trades[0]!;
    expect(t.entryPrice).toBeCloseTo(100.1);
    expect(t.exitPrice).toBeCloseTo(99.9);
    const qty = 999 / 100.1;
    const proceeds = qty * 99.9 * 0.999;
    expect(t.pnl).toBeCloseTo(proceeds - 1000);
    expect(t.pnl).toBeLessThan(0); // flat market + costs = loss
    expect(r.metrics.feesPaid).toBeCloseTo(1 + qty * 99.9 * 0.001);
  });

  it('ignores buy while in a position and sell while flat', () => {
    const c = candlesFromCloses([10, 10, 10, 10, 10]);
    const r = runBacktest(c, scripted(['sell', 'buy', 'buy', 'sell']), noCosts);
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0]!.entryTime).toBe(2 * H);
    expect(r.trades[0]!.exitTime).toBe(4 * H);
  });

  it('computes max drawdown from the equity peak', () => {
    const c = candlesFromCloses([100, 100, 200, 100, 150]);
    const r = runBacktest(c, buyAndHold, noCosts);
    expect(r.metrics.maxDrawdown).toBeCloseTo(0.5);
  });

  it('buy-and-hold with no costs matches the market return after entry', () => {
    const c = candlesFromCloses([100, 100, 80, 120]);
    const r = runBacktest(c, buyAndHold, noCosts);
    expect(r.metrics.totalReturn).toBeCloseTo(0.2);
    expect(r.metrics.buyAndHoldReturn).toBeCloseTo(0.2);
    expect(r.metrics.exposure).toBeCloseTo(3 / 4);
  });

  it('rejects unsorted or duplicated candles', () => {
    const c = candlesFromCloses([1, 2, 3]);
    expect(() => runBacktest([c[0]!, c[0]!, c[1]!], buyAndHold, noCosts)).toThrow(/sorted/);
  });
});
