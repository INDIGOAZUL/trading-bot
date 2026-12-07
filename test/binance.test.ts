import { describe, expect, it } from 'vitest';
import { dedupeSorted, parseKline } from '../src/data/binance.js';
import { parseKlineMessage } from '../src/live/klineStream.js';

describe('binance parsing', () => {
  it('parses a REST kline row', () => {
    const c = parseKline([1, '10.5', '11', '10', '10.8', '3.2', 59_999, 'x', 0, '0', '0', '0']);
    expect(c).toEqual({ openTime: 1, open: 10.5, high: 11, low: 10, close: 10.8, volume: 3.2, closeTime: 59_999 });
  });

  it('rejects malformed rows', () => {
    expect(() => parseKline(['a'])).toThrow();
    expect(() => parseKline([1, 'NaN?', '1', '1', '1', '1', 2])).toThrow(/open/);
  });

  it('dedupes by openTime and sorts', () => {
    const mk = (t: number, close: number) => ({ openTime: t, closeTime: t + 1, open: 1, high: 1, low: 1, close, volume: 1 });
    expect(dedupeSorted([mk(2, 1), mk(1, 1), mk(2, 9)]).map((c) => [c.openTime, c.close])).toEqual([[1, 1], [2, 9]]);
  });

  it('only accepts CLOSED kline messages from the stream', () => {
    const msg = (x: boolean) => JSON.stringify({ e: 'kline', k: { t: 0, T: 59_999, o: '1', h: '2', l: '0.5', c: '1.5', v: '9', x } });
    expect(parseKlineMessage(msg(false))).toBeNull();
    expect(parseKlineMessage(msg(true))?.close).toBe(1.5);
    expect(parseKlineMessage('not json')).toBeNull();
    expect(parseKlineMessage(JSON.stringify({ e: 'trade' }))).toBeNull();
  });
});
