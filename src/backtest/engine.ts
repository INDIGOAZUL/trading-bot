import type { Candle, Strategy } from '../types.js';

export interface BacktestConfig {
  /** Starting cash in quote currency (e.g. USDT). */
  initialCash: number;
  /** Fee per fill as a fraction (0.001 = 0.1%, Binance spot default). */
  feeRate: number;
  /** Slippage per fill in basis points (5 = 0.05% worse than the open price). */
  slippageBps: number;
  /** Candle length in ms, used to annualize the Sharpe ratio. */
  intervalMs: number;
}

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
}

export interface BacktestResult {
  strategy: string;
  trades: Trade[];
  equity: EquityPoint[];
  metrics: BacktestMetrics;
}

const YEAR_MS = 365 * 24 * 3_600_000;

/**
 * Long-only, all-in / all-out simulation.
 *
 * No look-ahead: the signal for candle i uses candles[0..i] (all closed) and is
 * filled at the OPEN of candle i+1, with slippage and fees. A position still
 * open at the end is marked to the last close (not force-sold), so it counts
 * in totalReturn but not in the trade list.
 */
export function runBacktest(candles: readonly Candle[], strategy: Strategy, cfg: BacktestConfig): BacktestResult {
  if (candles.length < 2) throw new Error('Need at least 2 candles');
  for (let i = 1; i < candles.length; i++) {
    if (candles[i]!.openTime <= candles[i - 1]!.openTime) throw new Error(`Candles must be sorted and unique (index ${i})`);
  }

  const slip = cfg.slippageBps / 10_000;
  let cash = cfg.initialCash;
  let qty = 0;
  let entry: { time: number; price: number; cost: number } | null = null;
  let feesPaid = 0;
  let candlesInMarket = 0;
  /** Order decided at the previous close, filled at the next open. */
  let pending: 'buy' | 'sell' | null = null;
  const trades: Trade[] = [];
  const equity: EquityPoint[] = [];

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i]!;

    // 1) Execute the order decided at the previous close, at this candle's open.
    if (pending !== null) {
      if (pending === 'buy' && qty === 0) {
        const price = c.open * (1 + slip);
        const fee = cash * cfg.feeRate;
        qty = (cash - fee) / price;
        feesPaid += fee;
        entry = { time: c.openTime, price, cost: cash };
        cash = 0;
      } else if (pending === 'sell' && qty > 0 && entry) {
        const price = c.open * (1 - slip);
        const gross = qty * price;
        const fee = gross * cfg.feeRate;
        cash = gross - fee;
        feesPaid += fee;
        const pnl = cash - entry.cost;
        trades.push({ entryTime: entry.time, entryPrice: entry.price, exitTime: c.openTime, exitPrice: price, qty, pnl, returnPct: pnl / entry.cost });
        qty = 0;
        entry = null;
      }
    }

    if (qty > 0) candlesInMarket++;
    equity.push({ time: c.closeTime, equity: cash + qty * c.close });

    // 2) Ask the strategy, with history up to and including this closed candle.
    pending = null;
    if (i + 1 >= strategy.warmup && i < candles.length - 1) {
      const signal = strategy.onCandle(candles.slice(0, i + 1));
      if (signal === 'buy' && qty === 0) pending = 'buy';
      else if (signal === 'sell' && qty > 0) pending = 'sell';
    }
  }

  return { strategy: strategy.name, trades, equity, metrics: computeMetrics(candles, equity, trades, candlesInMarket, feesPaid, cfg) };
}

function computeMetrics(
  candles: readonly Candle[],
  equity: readonly EquityPoint[],
  trades: readonly Trade[],
  candlesInMarket: number,
  feesPaid: number,
  cfg: BacktestConfig,
): BacktestMetrics {
  const first = candles[0]!;
  const last = candles[candles.length - 1]!;
  const finalEquity = equity[equity.length - 1]!.equity;

  let peak = -Infinity;
  let maxDrawdown = 0;
  for (const p of equity) {
    peak = Math.max(peak, p.equity);
    maxDrawdown = Math.max(maxDrawdown, (peak - p.equity) / peak);
  }

  const rets: number[] = [];
  for (let i = 1; i < equity.length; i++) rets.push(equity[i]!.equity / equity[i - 1]!.equity - 1);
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
    exposure: candlesInMarket / candles.length,
    sharpe,
    feesPaid,
  };
}
