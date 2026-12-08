import type { Candle, Signal, Strategy } from '../types.js';
import { sma } from './indicators.js';

export interface FearGreedParams {
  /** Buy when the Fear & Greed index is at or below this (extreme fear). */
  buyBelow: number;
  /** Sell when it is at or above this (greed). */
  sellAbove: number;
  /**
   * Trend filter, in candles. 0 = off. When on, only buy if the close is above
   * its moving average of this length, and also sell if it falls below it.
   * The idea: buy fear inside an uptrend, avoid "catching a falling knife".
   */
  trendLen: number;
  /**
   * Optional crowding filter: only buy if the latest futures funding rate is at
   * or below this (e.g. 0 = shorts are paying or neutral). Infinity = off.
   */
  fundingMax: number;
}

/** Contrarian sentiment strategy. Needs candles with features.fng (and features.funding if used). */
export function fearGreed(p: FearGreedParams): Strategy {
  const { buyBelow, sellAbove, trendLen, fundingMax } = p;
  if (!(buyBelow < sellAbove)) throw new Error('buyBelow must be < sellAbove');
  if (!(Number.isInteger(trendLen) && trendLen >= 0)) throw new Error('trendLen must be an integer >= 0');
  const fundingTag = Number.isFinite(fundingMax) ? `-f${fundingMax}` : '';
  return {
    name: `fear-greed-${buyBelow}-${sellAbove}-t${trendLen}${fundingTag}`,
    warmup: Math.max(1, trendLen),
    lookback: Math.max(1, trendLen),
    onCandle(history: readonly Candle[]): Signal {
      const last = history[history.length - 1];
      const fng = last?.features?.['fng'];
      if (!last || fng === undefined) return 'hold';

      let trendUp = true;
      if (trendLen > 0) {
        const avg = sma(history.map((c) => c.close), trendLen);
        if (avg === undefined) return 'hold';
        trendUp = last.close > avg;
      }

      if (fng >= sellAbove || !trendUp) return 'sell';

      const funding = last.features?.['funding'];
      const fundingOk = !Number.isFinite(fundingMax) || (funding !== undefined && funding <= fundingMax);
      if (fng <= buyBelow && fundingOk) return 'buy';
      return 'hold';
    },
  };
}
