// npm run compare -- --symbols=BTCUSDT,ETHUSDT --strategies=buy-and-hold,risk-off:200:0 --interval=1d
// Runs FIXED strategies (no tuning) on several assets, each measured from the same
// start date (first candle + the longest warmup), so every rule gets the same period.
import { writeFile } from 'node:fs/promises';
import { fetchKlines, intervalMs } from '../src/data/binance.js';
import { runBacktest } from '../src/backtest/engine.js';
import { makeStrategy } from '../src/strategies/index.js';
import { dataFile, parseArgs } from './args.js';
import { loadCandles } from './load.js';
import { riskFromArgs } from './riskArgs.js';

const a = parseArgs();
const interval = a['interval'] ?? '1d';
const symbols = (a['symbols'] ?? 'BTCUSDT,ETHUSDT').split(',').map((s) => s.trim().toUpperCase());
const specs = (a['strategies'] ?? 'buy-and-hold,risk-off:200:0,risk-off:200:0.02').split(',');
const pct = (x: number) => `${(x * 100).toFixed(0)}%`;

const rows: Record<string, Record<string, string>> = {};
for (const symbol of symbols) {
  if (a['refresh'] === 'yes' || !(await loadCandles(symbol, interval).catch(() => null))) {
    const candles = await fetchKlines(symbol, interval, Date.parse('2017-01-01'));
    await writeFile(dataFile(symbol, interval), JSON.stringify(candles));
  }
  const candles = await loadCandles(symbol, interval);
  const strategies = specs.map(makeStrategy);
  const startIndex = Math.max(...strategies.map((s) => s.warmup)) - 1;
  const from = new Date(candles[startIndex]!.openTime).toISOString().slice(0, 10);
  for (const s of strategies) {
    const m = runBacktest(candles, s, {
      initialCash: 10_000,
      feeRate: Number(a['fee'] ?? 0.001),
      slippageBps: Number(a['slippage'] ?? 5),
      intervalMs: intervalMs(interval),
      risk: riskFromArgs(a),
      startIndex,
    }).metrics;
    rows[`${symbol} ${s.name}`] = {
      from,
      return: pct(m.totalReturn),
      'max drawdown': pct(m.maxDrawdown),
      sharpe: Number.isNaN(m.sharpe) ? 'n/a' : m.sharpe.toFixed(2),
      trades: String(m.trades),
    };
  }
}
console.table(rows);
