import { describe, expect, it } from 'vitest';
import { makeFolds, walkForward, type ParamSet } from '../src/research/walkForward.js';
import type { Strategy } from '../src/types.js';
import { buyAndHold } from '../src/strategies/buyAndHold.js';
import { candlesFromCloses } from './helpers.js';

const H = 3_600_000;
const bt = { initialCash: 1000, feeRate: 0, slippageBps: 0, intervalMs: H };
const neverTrade: Strategy = { name: 'flat', warmup: 1, onCandle: () => 'hold' };

describe('makeFolds', () => {
  it('rolls forward by the test size; test windows touch but never overlap', () => {
    const f = makeFolds(100, 40, 20);
    expect(f.map((x) => [x.trainFrom, x.testFrom, x.testTo])).toEqual([[0, 40, 60], [20, 60, 80], [40, 80, 100]]);
  });
  it('drops an incomplete last fold', () => {
    expect(makeFolds(99, 40, 20)).toHaveLength(2);
  });
});

describe('walkForward', () => {
  // Up in the first half, down in the second.
  const closes = [...Array.from({ length: 60 }, (_, i) => 100 + i), ...Array.from({ length: 60 }, (_, i) => 160 - i)];
  const candles = candlesFromCloses(closes);
  const params: ParamSet[] = [
    { label: 'long', make: () => buyAndHold },
    { label: 'flat', make: () => neverTrade },
  ];

  it('picks using the TRAIN window only, then applies it to the next TEST window', () => {
    const r = walkForward(candles, params, { trainCandles: 40, testCandles: 20, objective: 'totalReturn', backtest: bt });
    // Rule under test: the choice depends only on the train window
    // (long wins if price rose across it, flat wins otherwise).
    for (const f of r.folds) {
      const trainSlice = candles.slice(f.trainFrom, f.trainTo);
      const longWins = trainSlice[trainSlice.length - 1]!.close > trainSlice[0]!.open;
      expect(f.chosen).toBe(longWins ? 'long' : 'flat');
    }
    expect(r.folds[0]!.chosen).toBe('long');
    expect(r.folds[r.folds.length - 1]!.chosen).toBe('flat');
  });

  it('out-of-sample return compounds the test windows', () => {
    const r = walkForward(candles, params, { trainCandles: 40, testCandles: 20, objective: 'totalReturn', backtest: bt });
    const compounded = r.folds.reduce((acc, f) => acc * (1 + f.test.totalReturn), 1) - 1;
    expect(r.oosReturn).toBeCloseTo(compounded);
    expect(Object.values(r.picks).reduce((a, b) => a + b, 0)).toBe(r.folds.length);
  });

  it('fails clearly when there is not enough data', () => {
    expect(() => walkForward(candles.slice(0, 30), params, { trainCandles: 40, testCandles: 20, objective: 'sharpe', backtest: bt })).toThrow(/Not enough candles/);
  });
});
