import type { RiskConfig } from '../src/backtest/engine.js';

/** --fraction=0.5 --stop=0.05 --halt=0.25 */
export function riskFromArgs(a: Record<string, string>): RiskConfig {
  const r: RiskConfig = {};
  if (a['fraction'] !== undefined) r.positionFraction = Number(a['fraction']);
  if (a['stop'] !== undefined) r.stopLossPct = Number(a['stop']);
  if (a['halt'] !== undefined) r.maxDrawdownHalt = Number(a['halt']);
  return r;
}
