import type { Candle, Signal, Strategy } from '../types.js';
import { sma } from './indicators.js';

export interface RiskOffParams {
  /** Trend filter length in candles. 0 = off. */
  trendLen: number;
  /**
   * Band around the moving average, as a fraction (0.03 = 3%). Exit only when the
   * close is this far BELOW the average, re-enter only when it is this far ABOVE.
   * Inside the band nothing changes, which stops whipsaw trades around the line.
   */
  band: number;
  /** "Overheated" exit: Fear & Greed at or above this. Infinity = off. */
  greedAbove: number;
  /**
   * Overheated also requires the futures funding rate at or above this
   * (crowd paying to stay long). -Infinity = greed alone is enough.
   */
  fundingMin: number;
}

/**
 * "Invested unless there is danger": the inverse of waiting for a perfect entry.
 *
 * - sell when the trend breaks (close below the average minus the band), or when
 *   the market is overheated (extreme greed, optionally with crowded longs);
 * - buy back as soon as neither danger is present;
 * - otherwise hold, so with every filter off this IS buy-and-hold.
 *
 * It is stateless: the engine ignores "buy" while invested and "sell" while out,
 * and the band gives hysteresis for free.
 */
export function riskOff(p: RiskOffParams): Strategy {
  const { trendLen, band, greedAbove, fundingMin } = p;
  if (!(Number.isInteger(trendLen) && trendLen >= 0)) throw new Error('trendLen must be an integer >= 0');
  if (!(band >= 0 && band < 1)) throw new Error('band must be in [0, 1)');
  const tags = [`t${trendLen}`, band ? `b${band}` : '', Number.isFinite(greedAbove) ? `g${greedAbove}` : '', Number.isFinite(fundingMin) ? `f${fundingMin}` : '']
    .filter(Boolean)
    .join('-');
  return {
    name: `risk-off-${tags}`,
    warmup: Math.max(1, trendLen),
    lookback: Math.max(1, trendLen),
    onCandle(history: readonly Candle[]): Signal {
      const last = history[history.length - 1];
      if (!last) return 'hold';

      let trend: 'up' | 'down' | 'unclear' = 'up';
      if (trendLen > 0) {
        const avg = sma(history.map((c) => c.close), trendLen);
        if (avg === undefined) return 'hold';
        trend = last.close < avg * (1 - band) ? 'down' : last.close > avg * (1 + band) ? 'up' : 'unclear';
      }

      const fng = last.features?.['fng'];
      const funding = last.features?.['funding'];
      const greedy = fng !== undefined && fng >= greedAbove;
      const crowded = !Number.isFinite(fundingMin) || (funding !== undefined && funding >= fundingMin);
      const overheated = greedy && crowded;

      if (trend === 'down' || overheated) return 'sell';
      if (trend === 'up') return 'buy';
      return 'hold';
    },
  };
}
