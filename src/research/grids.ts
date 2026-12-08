import type { ParamSet } from './walkForward.js';
import { smaCross } from '../strategies/smaCross.js';
import { fearGreed } from '../strategies/fearGreed.js';
import { riskOff } from '../strategies/riskOff.js';

/** Every (fast, slow) pair with fast < slow. */
export function smaCrossGrid(fasts: readonly number[], slows: readonly number[]): ParamSet[] {
  const out: ParamSet[] = [];
  for (const f of fasts) for (const s of slows) if (f < s) out.push({ label: `${f}/${s}`, make: () => smaCross(f, s) });
  return out;
}

/** Every combination of the fear & greed parameters. */
export function fearGreedGrid(buyBelow: readonly number[], sellAbove: readonly number[], trendLen: readonly number[], fundingMax: readonly number[]): ParamSet[] {
  const out: ParamSet[] = [];
  for (const b of buyBelow) for (const s of sellAbove) for (const t of trendLen) for (const f of fundingMax) {
    if (b >= s) continue;
    const label = `fg ${b}/${s} t${t}${Number.isFinite(f) ? ` f<=${f}` : ''}`;
    out.push({ label, make: () => fearGreed({ buyBelow: b, sellAbove: s, trendLen: t, fundingMax: f }) });
  }
  return out;
}

/** Risk-off grid. Includes trendLen 0 with every filter off, i.e. plain buy-and-hold. */
export function riskOffGrid(trendLen: readonly number[], band: readonly number[], greed: ReadonlyArray<readonly [number, number]>): ParamSet[] {
  const out: ParamSet[] = [];
  for (const t of trendLen) for (const b of t === 0 ? [0] : band) for (const [g, f] of greed) {
    const label = `ro t${t}${b ? ` b${b}` : ''}${Number.isFinite(g) ? ` g>=${g}` : ''}${Number.isFinite(f) ? ` f>=${f}` : ''}`;
    out.push({ label, make: () => riskOff({ trendLen: t, band: b, greedAbove: g, fundingMin: f }) });
  }
  return out;
}
