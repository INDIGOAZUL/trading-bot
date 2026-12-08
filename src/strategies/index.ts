import type { Strategy } from '../types.js';
import { buyAndHold } from './buyAndHold.js';
import { smaCross } from './smaCross.js';
import { fearGreed } from './fearGreed.js';
import { riskOff } from './riskOff.js';

/** Name -> factory. Add new strategies here so the CLI scripts can find them. */
export const STRATEGIES: Record<string, (args: number[]) => Strategy> = {
  'buy-and-hold': () => buyAndHold,
  'sma-cross': ([fast, slow]) => smaCross(fast, slow),
  // fear-greed:buyBelow:sellAbove:trendLen[:fundingMax]
  // risk-off:trendLen:band[:greedAbove[:fundingMin]]
  'risk-off': ([t = 200, b = 0.03, g = Infinity, f = -Infinity]) => riskOff({ trendLen: t, band: b, greedAbove: g, fundingMin: f }),
  'fear-greed': ([b = 20, s = 75, t = 0, f = Infinity]) => fearGreed({ buyBelow: b, sellAbove: s, trendLen: t, fundingMax: f }),
};

export function makeStrategy(spec: string): Strategy {
  const [name = '', ...rest] = spec.split(':');
  const factory = STRATEGIES[name];
  if (!factory) throw new Error(`Unknown strategy "${name}". Available: ${Object.keys(STRATEGIES).join(', ')}`);
  return factory(rest.map(Number));
}
