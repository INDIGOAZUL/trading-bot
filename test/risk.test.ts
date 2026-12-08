import { describe, expect, it } from 'vitest';
import { runBacktest } from '../src/backtest/engine.js';
import { buyAndHold } from '../src/strategies/buyAndHold.js';
import type { Candle } from '../src/types.js';
import { candlesFromCloses, scripted } from './helpers.js';

const H = 3_600_000;
const base = { initialCash: 1000, feeRate: 0, slippageBps: 0, intervalMs: H };

/** Candle with explicit OHLC, for intrabar stop tests. */
const bar = (i: number, open: number, high: number, low: number, close: number): Candle =>
  ({ openTime: i * H, closeTime: (i + 1) * H - 1, open, high, low, close, volume: 1 });

describe('risk: position sizing', () => {
  it('commits only positionFraction of equity', () => {
    const c = candlesFromCloses([100, 100, 200], [100, 100, 100]);
    const r = runBacktest(c, scripted(['buy']), { ...base, risk: { positionFraction: 0.25 } });
    // 250 invested at 100 -> 2.5 units -> worth 500 at 200; plus 750 cash
    expect(r.equity[2]!.equity).toBeCloseTo(1250);
  });

  it('rejects a fraction outside (0, 1]', () => {
    const c = candlesFromCloses([1, 2]);
    expect(() => runBacktest(c, buyAndHold, { ...base, risk: { positionFraction: 0 } })).toThrow();
    expect(() => runBacktest(c, buyAndHold, { ...base, risk: { positionFraction: 1.5 } })).toThrow();
  });
});

describe('risk: stop-loss', () => {
  it('exits at the stop price when the low touches it', () => {
    const c = [bar(0, 100, 100, 100, 100), bar(1, 100, 101, 99, 100), bar(2, 100, 100, 94, 96), bar(3, 96, 96, 96, 96)];
    const r = runBacktest(c, scripted(['buy']), { ...base, risk: { stopLossPct: 0.05 } });
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0]!.exitReason).toBe('stop');
    expect(r.trades[0]!.exitPrice).toBeCloseTo(95);
    expect(r.trades[0]!.exitTime).toBe(2 * H);
    expect(r.metrics.stopsHit).toBe(1);
    expect(r.metrics.totalReturn).toBeCloseTo(-0.05);
  });

  it('fills at the open when the market gaps below the stop', () => {
    const c = [bar(0, 100, 100, 100, 100), bar(1, 100, 100, 100, 100), bar(2, 80, 85, 78, 82)];
    const r = runBacktest(c, scripted(['buy']), { ...base, risk: { stopLossPct: 0.05 } });
    expect(r.trades[0]!.exitPrice).toBeCloseTo(80); // worse than 95: gaps are real
  });

  it('does not trigger if the low stays above the stop', () => {
    const c = [bar(0, 100, 100, 100, 100), bar(1, 100, 101, 96, 100), bar(2, 100, 110, 99, 110)];
    const r = runBacktest(c, scripted(['buy']), { ...base, risk: { stopLossPct: 0.05 } });
    expect(r.trades).toHaveLength(0);
    expect(r.metrics.totalReturn).toBeCloseTo(0.1);
  });
});

describe('risk: drawdown kill switch', () => {
  it('flattens at the next open and never trades again', () => {
    // equity peaks at 1000, falls 30% -> halt at 25%; later "buy" signals are ignored
    const c = candlesFromCloses([100, 100, 70, 60, 60, 120, 130]);
    const r = runBacktest(c, scripted(['buy', 'hold', 'hold', 'hold', 'buy', 'buy']), { ...base, risk: { maxDrawdownHalt: 0.25 } });
    expect(r.metrics.halted).toBe(true);
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0]!.exitReason).toBe('halt');
    expect(r.trades[0]!.exitPrice).toBeCloseTo(70); // open of the candle after the breach
    expect(r.equity[r.equity.length - 1]!.equity).toBeCloseTo(700);
  });
});

describe('startIndex (history prefix)', () => {
  it('does not trade or measure before startIndex, but the strategy sees the prefix', () => {
    const c = candlesFromCloses([1, 2, 3, 4, 5, 6]);
    const s = scripted([], 3);
    const r = runBacktest(c, s, { ...base, startIndex: 3 });
    expect(r.equity).toHaveLength(3);
    expect(r.equity[0]!.time).toBe(c[3]!.closeTime);
    expect(s.calls).toEqual([3, 4, 5]); // decision at close of index 2 is filled at open of index 3
  });

  it('buy-and-hold over the window matches the window return', () => {
    const c = candlesFromCloses([50, 10, 100, 110, 121], [50, 50, 100, 100, 110]);
    const r = runBacktest(c, buyAndHold, { ...base, startIndex: 2 });
    expect(r.metrics.buyAndHoldReturn).toBeCloseTo(121 / 100 - 1);
    expect(r.metrics.totalReturn).toBeCloseTo(121 / 100 - 1);
  });
});
