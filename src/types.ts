/** One OHLCV bar. Times are Unix milliseconds (UTC). */
export interface Candle {
  openTime: number;
  closeTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /**
   * Extra data known at the close of this candle (e.g. fear & greed, funding
   * rate). Only values that were already PUBLISHED by closeTime are attached,
   * so strategies cannot peek at the future through features either.
   */
  features?: Readonly<Record<string, number>>;
}

export type Signal = 'buy' | 'sell' | 'hold';

/**
 * A strategy only looks at the past: it receives every CLOSED candle up to now
 * (the last element is the candle that just closed) and returns a signal.
 * The same strategy object runs in the backtest and in live mode.
 */
export interface Strategy {
  readonly name: string;
  /** Number of candles needed before the strategy can produce a real signal. */
  readonly warmup: number;
  /**
   * Optional: the most candles the strategy ever looks at. When set, the engine
   * passes only that many trailing candles instead of the whole history, which
   * keeps long backtests O(n) instead of O(n²).
   */
  readonly lookback?: number;
  onCandle(history: readonly Candle[]): Signal;
}
