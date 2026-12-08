import type { Candle, Signal, Strategy } from '../types.js';
import { sma } from './indicators.js';

/**
 * TAREA 2 (tuya): estrategia de cruce de medias móviles.
 *
 * Con los precios de cierre (close) de `history`:
 * - "buy"  cuando la media rápida CRUZA hacia arriba a la lenta:
 *          en la vela anterior rápida <= lenta, y en la vela actual rápida > lenta.
 * - "sell" cuando la media rápida CRUZA hacia abajo:
 *          en la vela anterior rápida >= lenta, y en la vela actual rápida < lenta.
 * - "hold" en cualquier otro caso, incluido cuando todavía no hay datos suficientes.
 *
 * `warmup` = slow + 1, porque para saber si hubo cruce necesitás la media lenta
 * en la vela actual Y en la anterior.
 *
 * Usá la función sma() de la tarea 1. Tests: test/tarea/smaCross.test.ts
 */
export function smaCross(fast = 20, slow = 50): Strategy {
  if (!(fast >= 1 && slow > fast)) throw new Error(`Need 1 <= fast < slow (got ${fast}, ${slow})`);
  return {
    name: `sma-cross-${fast}-${slow}`,
    warmup: slow + 1,
    lookback: slow + 1,
    onCandle(history: readonly Candle[]): Signal {
      if (history.length < slow + 1) return 'hold';

      // Only the last slow+1 closes matter: that is enough for both averages,
      // on the previous candle and on the current one.
      const closes = history.slice(-(slow + 1)).map((c) => c.close);
      const prev = closes.slice(0, -1);

      const fastPrev = sma(prev, fast);
      const slowPrev = sma(prev, slow);
      const fastNow = sma(closes, fast);
      const slowNow = sma(closes, slow);
      if (fastPrev === undefined || slowPrev === undefined || fastNow === undefined || slowNow === undefined) {
        return 'hold';
      }

      if (fastPrev <= slowPrev && fastNow > slowNow) return 'buy';
      if (fastPrev >= slowPrev && fastNow < slowNow) return 'sell';
      return 'hold';
    },
  };
}
