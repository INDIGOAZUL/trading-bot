import { describe, expect, it } from 'vitest';
import { smaCross } from '../../src/strategies/smaCross.js';
import { candlesFromCloses } from '../helpers.js';
import { runBacktest } from '../../src/backtest/engine.js';

// fast=2, slow=3 para poder calcular a mano.
const s = smaCross(2, 3);
const signalAt = (closes: number[]) => s.onCandle(candlesFromCloses(closes));

describe('TAREA 2: smaCross', () => {
  it('warmup = slow + 1', () => {
    expect(s.warmup).toBe(4);
  });
  it('"hold" si no hay datos suficientes', () => {
    expect(signalAt([1, 2, 3])).toBe('hold');
  });
  it('"buy" cuando la rápida cruza hacia arriba', () => {
    // vela anterior: rápida (5+5)/2=5, lenta (5+5+5)/3=5 -> rápida <= lenta
    // vela actual:   rápida (5+8)/2=6.5, lenta (5+5+8)/3=6 -> rápida > lenta
    expect(signalAt([5, 5, 5, 8])).toBe('buy');
  });
  it('"sell" cuando la rápida cruza hacia abajo', () => {
    expect(signalAt([5, 5, 5, 2])).toBe('sell');
  });
  it('"hold" si ya estaba arriba (no hay cruce nuevo)', () => {
    // anterior: rápida 2.5 > lenta 2; actual: rápida 3.5 > lenta 3
    expect(signalAt([1, 2, 3, 4])).toBe('hold');
  });
  it('"hold" si ya estaba abajo', () => {
    expect(signalAt([4, 3, 2, 1])).toBe('hold');
  });
  it('mira solo el final del historial', () => {
    expect(signalAt([100, 1, 50, 9, 5, 5, 5, 8])).toBe('buy');
  });
  it('corre de punta a punta en el backtest', () => {
    const closes = [10, 10, 10, 10, 12, 14, 16, 14, 12, 10, 8, 8, 9, 12, 15];
    const r = runBacktest(candlesFromCloses(closes), s, { initialCash: 1000, feeRate: 0, slippageBps: 0, intervalMs: 3_600_000 });
    expect(r.trades.length).toBeGreaterThanOrEqual(1);
  });
});
