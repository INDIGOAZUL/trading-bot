// npm run walkforward -- --symbol=BTCUSDT --interval=1h --train-days=180 --test-days=30 --objective=sharpe
import { readFile } from 'node:fs/promises';
import type { Candle } from '../src/types.js';
import { intervalMs } from '../src/data/binance.js';
import { walkForward, type Objective } from '../src/research/walkForward.js';
import { smaCrossGrid } from '../src/research/grids.js';
import { dataFile, parseArgs } from './args.js';
import { riskFromArgs } from './riskArgs.js';

const a = parseArgs();
const symbol = (a['symbol'] ?? 'BTCUSDT').toUpperCase();
const interval = a['interval'] ?? '1h';
const perDay = 86_400_000 / intervalMs(interval);
const objective = (a['objective'] ?? 'sharpe') as Objective;
if (objective !== 'sharpe' && objective !== 'totalReturn') throw new Error('--objective must be sharpe or totalReturn');

const file = dataFile(symbol, interval);
const candles = JSON.parse(await readFile(file, 'utf8').catch(() => {
  throw new Error(`No data at ${file}. Run first: npm run fetch -- --symbol=${symbol} --interval=${interval} --days=1095`);
})) as Candle[];

const grid = smaCrossGrid([5, 10, 20, 50], [20, 30, 50, 100, 200]);
const r = walkForward(candles, grid, {
  trainCandles: Math.round(Number(a['train-days'] ?? 180) * perDay),
  testCandles: Math.round(Number(a['test-days'] ?? 30) * perDay),
  objective,
  backtest: {
    initialCash: 10_000,
    feeRate: Number(a['fee'] ?? 0.001),
    slippageBps: Number(a['slippage'] ?? 5),
    intervalMs: intervalMs(interval),
    risk: riskFromArgs(a),
  },
});

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const day = (i: number) => new Date(candles[i]!.openTime).toISOString().slice(0, 10);
console.log(`\nWalk-forward sma-cross on ${symbol} ${interval} · ${grid.length} parameter sets · objective=${objective}\n`);
console.table(r.folds.map((f) => ({
  test: `${day(f.testFrom)} → ${day(f.testTo - 1)}`,
  chosen: f.chosen,
  'test return': pct(f.test.totalReturn),
  'buy&hold': pct(f.test.buyAndHoldReturn),
  trades: f.test.trades,
})));
console.log(`Out-of-sample return: ${pct(r.oosReturn)}   vs buy & hold: ${pct(r.oosBuyAndHold)}   max drawdown: ${pct(r.oosMaxDrawdown)}`);
console.log('Times each parameter set was chosen:', r.picks);
