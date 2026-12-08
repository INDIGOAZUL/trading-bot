import type { ParamSet } from './walkForward.js';
import { smaCross } from '../strategies/smaCross.js';

/** Every (fast, slow) pair with fast < slow. */
export function smaCrossGrid(fasts: readonly number[], slows: readonly number[]): ParamSet[] {
  const out: ParamSet[] = [];
  for (const f of fasts) for (const s of slows) if (f < s) out.push({ label: `${f}/${s}`, make: () => smaCross(f, s) });
  return out;
}
