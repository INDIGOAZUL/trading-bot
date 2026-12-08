import { describe, expect, it } from 'vitest';
import { riskOff } from '../src/strategies/riskOff.js';
import { runBacktest } from '../src/backtest/engine.js';
import { buyAndHold } from '../src/strategies/buyAndHold.js';
import { candlesFromCloses } from './helpers.js';
import type { Candle } from '../src/types.js';

const off = { trendLen: 0, band: 0, greedAbove: Infinity, fundingMin: -Infinity };
const withF = (closes: number[], fng: number, funding?: number): Candle[] =>
  candlesFromCloses(closes).map((c) => ({ ...c, features: { fng, ...(funding === undefined ? {} : { funding }) } }));

describe('riskOff', () => {
  it('with every filter off it behaves exactly like buy-and-hold', () => {
    const c = candlesFromCloses([10, 12, 9, 15, 14]);
    const bt = { initialCash: 1000, feeRate: 0.001, slippageBps: 5, intervalMs: 1 };
    expect(runBacktest(c, riskOff(off), bt).metrics.totalReturn).toBeCloseTo(runBacktest(c, buyAndHold, bt).metrics.totalReturn);
  });

  it('trend: sells below the band, buys above it, holds inside it', () => {
    const s = riskOff({ ...off, trendLen: 3, band: 0.05 });
    expect(s.onCandle(candlesFromCloses([100, 100, 85]))).toBe('sell'); // avg 95, close < 90.25
    expect(s.onCandle(candlesFromCloses([100, 100, 115]))).toBe('buy'); // avg 105, close > 110.25
    expect(s.onCandle(candlesFromCloses([100, 100, 103]))).toBe('hold'); // inside the band
  });

  it('overheated: extreme greed sells even in an uptrend', () => {
    const s = riskOff({ ...off, greedAbove: 85 });
    expect(s.onCandle(withF([10], 90))).toBe('sell');
    expect(s.onCandle(withF([10], 60))).toBe('buy');
  });

  it('overheated with funding: needs greed AND crowded longs', () => {
    const s = riskOff({ ...off, greedAbove: 85, fundingMin: 0.0003 });
    expect(s.onCandle(withF([10], 90, 0.0001))).toBe('buy');
    expect(s.onCandle(withF([10], 90, 0.0005))).toBe('sell');
    expect(s.onCandle(withF([10], 90))).toBe('buy'); // no funding data: not proven crowded
  });
});
