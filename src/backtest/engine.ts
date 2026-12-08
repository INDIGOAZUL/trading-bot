import type { Candle, Strategy } from '../types.js';

export interface RiskConfig {
  /** Fraction of equity committed per entry, 0 < f <= 1. Default 1 (all-in). */
  positionFraction?: number;
  /**
   * Stop-loss as a fraction below the entry price (0.05 = exit if price falls 5%).
   * Checked intrabar against each candle's low; if the candle OPENS below the
   * stop (a gap), the exit fills at the open, not at the stop price.
   */
  stopLossPct?: number;
  /**
   * Kill switch: if equity falls this fraction below its peak (0.25 = 25%),
   * close any position at the next open and stop trading for the rest of the run.
   */
  maxDrawdownHalt?: number;
}

export interface BacktestConfig {
  /** Starting cash in quote currency (e.g. USDT). */
  initialCash: number;
  /** Fee per fill as a fraction (0.001 = 0.1%, Binance spot default). */
  feeRate: number;
  /** Slippage per fill in basis points (5 = 0.05% worse than the open price). */
  slippageBps: number;
  /** Candle length in ms, used to annualize the Sharpe ratio. */
  intervalMs: number;
  risk?: RiskConfig;
  /**
   * Candles before this index are history only: the strategy can read them,
   * but nothing is traded or measured there. Used by walk-forward so the test
   * window starts with a warmed-up strategy. Default 0.
   */
  startIndex?: number;
}

export type ExitReason = 'signal' | 'stop' | 'halt';

export interface Trade {
  entryTime: number;
  entryPrice: number;
  exitTime: number;
  exitPrice: number;
  qty: number;
  /** Profit in quote currency after fees on both sides. */
  pnl: number;
  /** pnl / cost of entry (including entry fee). */
  returnPct: number;
  exitReason: ExitReason;
}

export interface EquityPoint {
  time: number;
  equity: number;
}

export interface BacktestMetrics {
  totalReturn: number;
  buyAndHoldReturn: number;
  maxDrawdown: number;
  trades: number;
  winRate: number;
  /** Fraction of candles spent holding a position. */
  exposure: number;
  /** Annualized, risk-free rate 0. NaN when returns have zero variance. */
  sharpe: number;
  feesPaid: number;
  stopsHit: number;
  /** True if the drawdown kill switch fired. */
  halted: boolean;
}

export interface BacktestResult {
  strategy: string;
  trades: Trade[];
  equity: EquityPoint[];
  metrics: BacktestMetrics;
}

const YEAR_MS = 365 * 24 * 3_600_000;

/**
 * Long-only simulation.
 *
 * No look-ahead: the signal for candle i uses candles[0..i] (all closed) and is
 * filled at the OPEN of candle i+1, with slippage and fees. Stop-losses are the
 * one exception that fills inside a candle, because a real stop order sits on
 * the exchange and triggers as soon as price touches it.
 * A position still open at the end is marked to the last close (not force-sold).
 */
export function runBacktest(candles: readonly Candle[], strategy: Strategy, cfg: BacktestConfig): BacktestResult {
  const start = cfg.startIndex ?? 0;
  if (candles.length - start < 2) throw new Error('Need at least 2 candles to trade');
  for (let i = 1; i < candles.length; i++) {
    if (candles[i]!.openTime <= candles[i - 1]!.openTime) throw new Error(`Candles must be sorted and unique (index ${i})`);
  }
  const risk = cfg.risk ?? {};
  const fraction = risk.positionFraction ?? 1;
  if (!(fraction > 0 && fraction <= 1)) throw new Error(`positionFraction must be in (0, 1] (got ${fraction})`);
  if (risk.stopLossPct !== undefined && !(risk.stopLossPct > 0 && risk.stopLossPct < 1)) throw new Error('stopLossPct must be in (0, 1)');
  if (risk.maxDrawdownHalt !== undefined && !(risk.maxDrawdownHalt > 0 && risk.maxDrawdownHalt < 1)) throw new Error('maxDrawdownHalt must be in (0, 1)');

  const slip = cfg.slippageBps / 10_000;
  let cash = cfg.initialCash;
  let qty = 0;
  let entry: { time: number; price: number; cost: number; stop: number | null } | null = null;
  let feesPaid = 0;
  let candlesInMarket = 0;
  let stopsHit = 0;
  let halted = false;
  let peak = cfg.initialCash;
  /** Order decided at the previous close, filled at the next open. */
  let pending: 'buy' | 'sell' | 'halt' | null = null;
  const trades: Trade[] = [];
  const equity: EquityPoint[] = [];

  const exit = (time: number, price: number, reason: ExitReason) => {
    if (!entry) return;
    const gross = qty * price;
    const fee = gross * cfg.feeRate;
    cash += gross - fee;
    feesPaid += fee;
    const pnl = gross - fee - entry.cost;
    trades.push({ entryTime: entry.time, entryPrice: entry.price, exitTime: time, exitPrice: price, qty, pnl, returnPct: pnl / entry.cost, exitReason: reason });
    if (reason === 'stop') stopsHit++;
    qty = 0;
    entry = null;
  };

  /** Ask the strategy at the close of candle i; returns the order to place, if any. */
  const decide = (i: number): 'buy' | 'sell' | null => {
    if (i + 1 < strategy.warmup) return null;
    const from = strategy.lookback === undefined ? 0 : Math.max(0, i + 1 - strategy.lookback);
    const signal = strategy.onCandle(candles.slice(from, i + 1));
    if (signal === 'buy' && qty === 0) return 'buy';
    if (signal === 'sell' && qty > 0) return 'sell';
    return null;
  };

  // With a history prefix, the decision taken at the close of the candle just
  // before the window can already be filled at the window's first open.
  if (start > 0) pending = decide(start - 1);

  for (let i = start; i < candles.length; i++) {
    const c = candles[i]!;

    // 1) Execute the order decided at the previous close, at this candle's open.
    if (pending === 'buy' && qty === 0) {
      const price = c.open * (1 + slip);
      const cost = cash * fraction;
      const fee = cost * cfg.feeRate;
      qty = (cost - fee) / price;
      feesPaid += fee;
      cash -= cost;
      entry = { time: c.openTime, price, cost, stop: risk.stopLossPct === undefined ? null : price * (1 - risk.stopLossPct) };
    } else if ((pending === 'sell' || pending === 'halt') && qty > 0) {
      exit(c.openTime, c.open * (1 - slip), pending === 'halt' ? 'halt' : 'signal');
    }
    pending = null;

    // 2) Stop-loss inside the candle.
    if (entry && entry.stop !== null && c.low <= entry.stop) {
      const fill = Math.min(c.open, entry.stop) * (1 - slip);
      exit(c.openTime, fill, 'stop'); // exitTime = the candle in which the stop triggered
    }

    if (qty > 0) candlesInMarket++;
    const eq = cash + qty * c.close;
    equity.push({ time: c.closeTime, equity: eq });
    peak = Math.max(peak, eq);

    if (i === candles.length - 1 || halted) continue;

    // 3) Kill switch: too far below the peak -> flatten and stop trading.
    if (risk.maxDrawdownHalt !== undefined && (peak - eq) / peak >= risk.maxDrawdownHalt) {
      halted = true;
      if (qty > 0) pending = 'halt';
      continue;
    }

    // 4) Ask the strategy, with closed candles up to and including this one.
    pending = decide(i);
  }

  const metrics = computeMetrics(candles[start]!, candles[candles.length - 1]!, equity, trades, candlesInMarket, feesPaid, cfg);
  return { strategy: strategy.name, trades, equity, metrics: { ...metrics, stopsHit, halted } };
}

function computeMetrics(
  first: Candle,
  last: Candle,
  equity: readonly EquityPoint[],
  trades: readonly Trade[],
  candlesInMarket: number,
  feesPaid: number,
  cfg: BacktestConfig,
): Omit<BacktestMetrics, 'stopsHit' | 'halted'> {
  const finalEquity = equity[equity.length - 1]!.equity;

  let peak = cfg.initialCash;
  let maxDrawdown = 0;
  for (const p of equity) {
    peak = Math.max(peak, p.equity);
    maxDrawdown = Math.max(maxDrawdown, (peak - p.equity) / peak);
  }

  const rets: number[] = [];
  let prev = cfg.initialCash;
  for (const p of equity) {
    rets.push(p.equity / prev - 1);
    prev = p.equity;
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, rets.length - 1);
  const sd = Math.sqrt(variance);
  const sharpe = sd > 0 ? (mean / sd) * Math.sqrt(YEAR_MS / cfg.intervalMs) : Number.NaN;

  const wins = trades.filter((t) => t.pnl > 0).length;
  return {
    totalReturn: finalEquity / cfg.initialCash - 1,
    buyAndHoldReturn: last.close / first.open - 1,
    maxDrawdown,
    trades: trades.length,
    winRate: trades.length ? wins / trades.length : 0,
    exposure: candlesInMarket / equity.length,
    sharpe,
    feesPaid,
  };
}
