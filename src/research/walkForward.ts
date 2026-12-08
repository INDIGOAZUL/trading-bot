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
  /** Max drawdown of buy & hold over the same windows. */
  oosBuyAndHoldMaxDrawdown: number;
  /** Annualized Sharpe of the stitched curves (risk-free 0). */
  oosSharpe: number;
  oosBuyAndHoldSharpe: number;
  /** How often each parameter set was chosen: a stable winner is a good sign. */
  picks: Record<string, number>;
}

/** Tracks a stitched equity curve: drawdown and per-candle returns. */
class Curve {
  private value = 1;
  private peak = 1;
  maxDrawdown = 0;
  private readonly rets: number[] = [];

  push(next: number): void {
    this.rets.push(next / this.value - 1);
    this.value = next;
    this.peak = Math.max(this.peak, next);
    this.maxDrawdown = Math.max(this.maxDrawdown, (this.peak - next) / this.peak);
  }

  get last(): number {
    return this.value;
  }

  sharpe(intervalMs: number): number {
    const n = this.rets.length;
    if (n < 2) return Number.NaN;
    const mean = this.rets.reduce((a, b) => a + b, 0) / n;
    const sd = Math.sqrt(this.rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1));
    return sd > 0 ? (mean / sd) * Math.sqrt((365 * 86_400_000) / intervalMs) : Number.NaN;
  }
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
  const strat = new Curve();
  const hold = new Curve();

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

    // 3) Stitch: scale this window's curves onto the running totals.
    const base = strat.last;
    for (const p of r.equity) strat.push((base * p.equity) / cfg.backtest.initialCash);
    const bhBase = hold.last;
    const firstOpen = candles[f.testFrom]!.open;
    for (let i = f.testFrom; i < f.testTo; i++) hold.push((bhBase * candles[i]!.close) / firstOpen);
    picks[best.p.label] = (picks[best.p.label] ?? 0) + 1;
    folds.push({ ...f, chosen: best.p.label, trainScore: best.s, test: r.metrics });
  }
  if (folds.length === 0) throw new Error(`Not enough candles: need train + test = ${cfg.trainCandles + cfg.testCandles}, have ${candles.length}`);

  const ms = cfg.backtest.intervalMs;
  return {
    folds,
    oosReturn: strat.last - 1,
    oosBuyAndHold: hold.last - 1,
    oosMaxDrawdown: strat.maxDrawdown,
    oosBuyAndHoldMaxDrawdown: hold.maxDrawdown,
    oosSharpe: strat.sharpe(ms),
    oosBuyAndHoldSharpe: hold.sharpe(ms),
    picks,
  };
}
