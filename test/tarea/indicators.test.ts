import { describe, expect, it } from 'vitest';
import { sma } from '../../src/strategies/indicators.js';

describe('TAREA 1: sma()', () => {
  it('promedia los últimos N valores', () => {
    expect(sma([1, 2, 3, 4], 2)).toBe(3.5);
    expect(sma([1, 2, 3, 4], 4)).toBe(2.5);
    expect(sma([7], 1)).toBe(7);
  });
  it('devuelve undefined si no hay suficientes valores', () => {
    expect(sma([1, 2], 3)).toBeUndefined();
    expect(sma([], 1)).toBeUndefined();
  });
  it('rechaza un período inválido', () => {
    expect(() => sma([1, 2, 3], 0)).toThrow();
    expect(() => sma([1, 2, 3], 1.5)).toThrow();
  });
  it('no modifica el arreglo que recibe', () => {
    const v = [1, 2, 3];
    sma(v, 2);
    expect(v).toEqual([1, 2, 3]);
  });
});
