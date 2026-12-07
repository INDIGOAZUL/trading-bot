import type { Strategy } from '../types.js';
import { buyAndHold } from './buyAndHold.js';
import { smaCross } from './smaCross.js';

/** Name -> factory. Add new strategies here so the CLI scripts can find them. */
export const STRATEGIES: Record<string, (args: number[]) => Strategy> = {
  'buy-and-hold': () => buyAndHold,
  'sma-cross': ([fast, slow]) => smaCross(fast, slow),
};

export function makeStrategy(spec: string): Strategy {
  const [name = '', ...rest] = spec.split(':');
  const factory = STRATEGIES[name];
  if (!factory) throw new Error(`Unknown strategy "${name}". Available: ${Object.keys(STRATEGIES).join(', ')}`);
  return factory(rest.map(Number));
}
