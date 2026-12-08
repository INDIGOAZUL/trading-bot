import type { Candle, Strategy } from '../types.js';
import { runBacktest, type BacktestConfig, type BacktestMetrics } from '../backtest/engine.js';

/**
 * Walk-forward analysis: the honest way to test a strategy with parameters.
 *
 *   |--- train ---|-- test --|
 *              |--- train ---|-- test --|
 *                         |--- train ---|-- test --|
 *
 * For each fold, every parameter set is backtested on the TRAIN window and the
 * best one (by `objective`) is picked. That choice is then run, unchanged, on the
 * TEST window that comes right after, which the selection never saw.
 * Stitching the test windows together gives an out-of-sample equity curve:
 * what the strategy would have earned if you had re-tuned it on a schedule.
 *
 * Known simplification: each test window starts flat with fresh cash, and a
 * position still open at its end is marked to the last close without paying the
 * exit fee. With windows of weeks this is a small, slightly optimistic bias.
 */

export interface ParamSet {
  readonly label: string;
  readonly make: () => Strategy;
}

export type Objective = 'totalReturn' | 'sharpe';

export interface WalkForwardConfig {
  trainCandles: number;
  testCandles: number;
  objective: Objective;
  backtest: BacktestConfig;
}

export interface Fold {
  trainFrom: number;
  trainTo: number; // exclusive
  testFrom: number;
  testTo: number; // exclusive
  chosen: string;
  trainScore: number;
  test: BacktestMetrics;
}

export interface WalkForwardResult {
  folds: Fold[];
  /** Compounded return over all test windows (out of sample). */
  oosReturn: number;
  /** Buy & hold over exactly the same test windows. */
  oosBuyAndHold: number;
  /** Max drawdown of the stitched out-of-sample equity curve. */
  oosMaxDrawdown: number;
  /** How often each parameter set was chosen: a stable winner is a good sign. */
  picks: Record<string, number>;
}

export function score(m: BacktestMetrics, objective: Objective): number {
  const v = objective === 'sharpe' ? m.sharpe : m.totalReturn;
  return Number.isNaN(v) ? -Infinity : v;
}

/** Fold boundaries only; exported so the split can be tested on its own. */
export function makeFolds(n: number, train: number, test: number): Array<Pick<Fold, 'trainFrom' | 'trainTo' | 'testFrom' | 'testTo'>> {
  if (!(Number.isInteger(train) && Number.isInteger(test) && train > 0 && test > 1)) throw new Error('train/test must be positive integers (test >= 2)');
  const folds = [];
  for (let trainFrom = 0; trainFrom + train + test <= n; trainFrom += test) {
    folds.push({ trainFrom, trainTo: trainFrom + train, testFrom: trainFrom + train, testTo: trainFrom + train + test });
  }
  return folds;
}

export function walkForward(candles: readonly Candle[], params: readonly ParamSet[], cfg: WalkForwardConfig): WalkForwardResult {
  if (params.length === 0) throw new Error('Need at least one parameter set');
  const folds: Fold[] = [];
  const picks: Record<string, number> = {};
  let equity = 1;
  let peak = 1;
  let maxDd = 0;
  let bh = 1;

  for (const f of makeFolds(candles.length, cfg.trainCandles, cfg.testCandles)) {
    // 1) Choose on the training window only.
    const train = candles.slice(f.trainFrom, f.trainTo);
    let best: { p: ParamSet; s: number } | null = null;
    for (const p of params) {
      const strategy = p.make();
      if (strategy.warmup >= train.length) continue;
      const s = score(runBacktest(train, strategy, cfg.backtest).metrics, cfg.objective);
      if (!best || s > best.s) best = { p, s };
    }
    if (!best) throw new Error('No parameter set fits in the training window (warmup too long)');

    // 2) Run the choice on the unseen test window. The candles just before it are
    //    passed as read-only history so the strategy starts warmed up, but nothing
    //    is traded or measured there (startIndex).
    const chosen = best.p.make();
    const historyFrom = Math.max(0, f.testFrom - chosen.warmup);
    const window = candles.slice(historyFrom, f.testTo);
    const r = runBacktest(window, chosen, { ...cfg.backtest, startIndex: f.testFrom - historyFrom });

    // 3) Stitch: scale this window's equity curve onto the running total.
    const startEq = cfg.backtest.initialCash;
    for (const p of r.equity) {
      const e = (equity * p.equity) / startEq;
      peak = Math.max(peak, e);
      maxDd = Math.max(maxDd, (peak - e) / peak);
    }
    equity *= 1 + r.metrics.totalReturn;
    bh *= 1 + r.metrics.buyAndHoldReturn;
    picks[best.p.label] = (picks[best.p.label] ?? 0) + 1;
    folds.push({ ...f, chosen: best.p.label, trainScore: best.s, test: r.metrics });
  }
  if (folds.length === 0) throw new Error(`Not enough candles: need train + test = ${cfg.trainCandles + cfg.testCandles}, have ${candles.length}`);

  return { folds, oosReturn: equity - 1, oosBuyAndHold: bh - 1, oosMaxDrawdown: maxDd, picks };
}
