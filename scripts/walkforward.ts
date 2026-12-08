// npm run walkforward -- --symbol=BTCUSDT --interval=1h --family=sma-cross --train-days=180 --test-days=30
// npm run walkforward -- --symbol=BTCUSDT --interval=1d --family=fear-greed --from=2018-02-01 --train-days=730 --test-days=90
import { intervalMs } from '../src/data/binance.js';
import { walkForward, type Objective, type ParamSet } from '../src/research/walkForward.js';
import { fearGreedGrid, riskOffGrid, smaCrossGrid } from '../src/research/grids.js';
import { parseArgs } from './args.js';
import { riskFromArgs } from './riskArgs.js';
import { loadCandles } from './load.js';

const a = parseArgs();
const symbol = (a['symbol'] ?? 'BTCUSDT').toUpperCase();
const interval = a['interval'] ?? '1h';
const perDay = 86_400_000 / intervalMs(interval);
const objective = (a['objective'] ?? 'sharpe') as Objective;
if (objective !== 'sharpe' && objective !== 'totalReturn') throw new Error('--objective must be sharpe or totalReturn');

const family = a['family'] ?? 'sma-cross';
const FAMILIES: Record<string, () => ParamSet[]> = {
  'sma-cross': () => smaCrossGrid([5, 10, 20, 50], [20, 30, 50, 100, 200]),
  // trend lengths are in DAYS, so this family is meant for --interval=1d
  'fear-greed': () => fearGreedGrid([10, 20, 30], [60, 75, 90], [0, 50, 200], [Infinity, 0]),
  // trend lengths in DAYS (use --interval=1d); greed pairs are [greedAbove, fundingMin]
  'risk-off': () => riskOffGrid([0, 50, 100, 150, 200], [0, 0.02, 0.05], [[Infinity, -Infinity], [80, -Infinity], [90, -Infinity], [80, 0.0003]]),
};
const makeGrid = FAMILIES[family];
if (!makeGrid) throw new Error(`Unknown --family "${family}". Use: ${Object.keys(FAMILIES).join(', ')}`);
const grid = makeGrid();

const candles = await loadCandles(symbol, interval, a['from']);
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
console.log(`\nWalk-forward ${family} on ${symbol} ${interval} · ${grid.length} parameter sets · objective=${objective}\n`);
if (a['folds'] === 'yes') {
  console.table(r.folds.map((f) => ({
    test: `${day(f.testFrom)} → ${day(f.testTo - 1)}`,
    chosen: f.chosen,
    'test return': pct(f.test.totalReturn),
    'buy&hold': pct(f.test.buyAndHoldReturn),
    trades: f.test.trades,
  })));
}

// Results by calendar year of each test window: does it hold up in every regime?
const byYear = new Map<string, { s: number; bh: number; n: number }>();
for (const f of r.folds) {
  const y = day(f.testFrom).slice(0, 4);
  const cur = byYear.get(y) ?? { s: 1, bh: 1, n: 0 };
  cur.s *= 1 + f.test.totalReturn;
  cur.bh *= 1 + f.test.buyAndHoldReturn;
  cur.n++;
  byYear.set(y, cur);
}
console.table(Object.fromEntries([...byYear].map(([y, v]) => [y, { strategy: pct(v.s - 1), 'buy&hold': pct(v.bh - 1), windows: v.n }])));
const f2 = (x: number) => (Number.isNaN(x) ? 'n/a' : x.toFixed(2));
console.table({
  strategy: { return: pct(r.oosReturn), 'max drawdown': pct(r.oosMaxDrawdown), sharpe: f2(r.oosSharpe) },
  'buy & hold': { return: pct(r.oosBuyAndHold), 'max drawdown': pct(r.oosBuyAndHoldMaxDrawdown), sharpe: f2(r.oosBuyAndHoldSharpe) },
});
const top = Object.entries(r.picks).sort((x, y) => y[1] - x[1]).slice(0, 5);
console.log('Most chosen:', Object.fromEntries(top));
