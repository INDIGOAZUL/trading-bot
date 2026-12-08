import { describe, expect, it } from 'vitest';
import { attachFeatures, parseFearGreed, parseFunding } from '../src/data/altData.js';
import { fearGreed } from '../src/strategies/fearGreed.js';
import { candlesFromCloses } from './helpers.js';
import type { Candle } from '../src/types.js';

const H = 3_600_000;
const DAY = 24 * H;

describe('alt data parsing', () => {
  it('fear & greed is only available at the END of the day it describes', () => {
    const obs = parseFearGreed({ data: [{ value: '30', timestamp: String(DAY / 1000) }, { value: '10', timestamp: '0' }] });
    expect(obs).toEqual([{ availableAt: DAY, value: 10 }, { availableAt: 2 * DAY, value: 30 }]);
  });
  it('funding is available at its funding time', () => {
    expect(parseFunding([{ fundingTime: 5, fundingRate: '-0.0001' }])).toEqual([{ availableAt: 5, value: -0.0001 }]);
  });
  it('rejects unexpected shapes', () => {
    expect(() => parseFearGreed({})).toThrow();
    expect(() => parseFunding({})).toThrow();
  });
});

describe('attachFeatures (no look-ahead)', () => {
  const candles = candlesFromCloses([1, 2, 3, 4]); // closeTimes: H-1, 2H-1, 3H-1, 4H-1

  it('uses the latest value published at or before each candle close', () => {
    const out = attachFeatures(candles, { x: [{ availableAt: 2 * H - 1, value: 7 }, { availableAt: 3 * H, value: 9 }] });
    expect(out.map((c) => c.features?.['x'])).toEqual([undefined, 7, 7, 9]);
  });
  it('a value published one millisecond after the close is NOT visible to that candle', () => {
    const out = attachFeatures(candles, { x: [{ availableAt: H, value: 1 }] });
    expect(out[0]!.features?.['x']).toBeUndefined();
    expect(out[1]!.features?.['x']).toBe(1);
  });
  it('does not mutate the input candles', () => {
    attachFeatures(candles, { x: [{ availableAt: 0, value: 1 }] });
    expect(candles[0]!.features).toBeUndefined();
  });
});

const withFeatures = (closes: number[], fng: number[], funding?: number[]): Candle[] =>
  candlesFromCloses(closes).map((c, i) => ({ ...c, features: { fng: fng[i]!, ...(funding ? { funding: funding[i]! } : {}) } }));

describe('fearGreed strategy', () => {
  const s = fearGreed({ buyBelow: 20, sellAbove: 75, trendLen: 0, fundingMax: Infinity });

  it('buys on extreme fear and sells on greed', () => {
    expect(s.onCandle(withFeatures([10], [15]))).toBe('buy');
    expect(s.onCandle(withFeatures([10], [80]))).toBe('sell');
    expect(s.onCandle(withFeatures([10], [50]))).toBe('hold');
  });
  it('holds when the feature is missing', () => {
    expect(s.onCandle(candlesFromCloses([10]))).toBe('hold');
  });
  it('trend filter: no buying in a downtrend, and a trend break sells', () => {
    const t = fearGreed({ buyBelow: 20, sellAbove: 75, trendLen: 3, fundingMax: Infinity });
    expect(t.onCandle(withFeatures([10, 9, 8], [10, 10, 10]))).toBe('sell'); // close 8 < avg 9
    expect(t.onCandle(withFeatures([8, 9, 12], [10, 10, 10]))).toBe('buy'); // close 12 > avg 9.67
  });
  it('funding filter: only buys when the crowd is not leaning long', () => {
    const f = fearGreed({ buyBelow: 20, sellAbove: 75, trendLen: 0, fundingMax: 0 });
    expect(f.onCandle(withFeatures([10], [10], [0.0003]))).toBe('hold');
    expect(f.onCandle(withFeatures([10], [10], [-0.0001]))).toBe('buy');
    expect(f.onCandle(withFeatures([10], [10]))).toBe('hold'); // no funding data yet
  });
});
