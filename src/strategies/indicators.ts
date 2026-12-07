/**
 * TAREA 1 (tuya): media móvil simple.
 *
 * Devuelve el promedio de los últimos `period` valores de `values`.
 * - Si hay menos de `period` valores, devolvé `undefined`.
 * - Si `period` no es un entero >= 1, lanzá un Error.
 *
 * Ejemplo: sma([1, 2, 3, 4], 2) === 3.5   (promedio de 3 y 4)
 *
 * Los tests que tiene que pasar están en test/tarea/indicators.test.ts
 * Corré: npm run test:tarea
 */
export function sma(values: readonly number[], period: number): number | undefined {
  if (!Number.isInteger(period) || period < 1) {
    throw new Error(`period must be an integer >= 1 (got ${period})`);
  }
  if (values.length < period) return undefined;

  let sum = 0;
  for (let i = values.length - period; i < values.length; i++) {
    sum += values[i]!;
  }
  return sum / period;
}
