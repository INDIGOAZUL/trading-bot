import type { Candle, Signal, Strategy } from '../src/types.js';

/** Build hourly candles where open = previous close (or given opens). */
export function candlesFromCloses(closes: number[], opens?: number[]): Candle[] {
  const H = 3_600_000;
  return closes.map((close, i) => {
    const open = opens?.[i] ?? (i === 0 ? close : closes[i - 1]!);
    return { openTime: i * H, closeTime: (i + 1) * H - 1, open, high: Math.max(open, close), low: Math.min(open, close), close, volume: 1 };
  });
}

/** Strategy that replays a fixed list of signals, one per call. */
export function scripted(signals: Signal[], warmup = 1): Strategy & { calls: number[] } {
  const calls: number[] = [];
  return {
    name: 'scripted',
    warmup,
    calls,
    onCandle(history) {
      calls.push(history.length);
      return signals[history.length - 1] ?? 'hold';
    },
  };
}
