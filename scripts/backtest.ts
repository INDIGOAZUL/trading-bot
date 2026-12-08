// npm run backtest -- --symbol=BTCUSDT --interval=1h --strategy=sma-cross:20:50
import { intervalMs } from '../src/data/binance.js';
import { runBacktest } from '../src/backtest/engine.js';
import { makeStrategy } from '../src/strategies/index.js';
import { parseArgs } from './args.js';
import { loadCandles } from './load.js';
import { riskFromArgs } from './riskArgs.js';

const a = parseArgs();
const symbol = (a['symbol'] ?? 'BTCUSDT').toUpperCase();
const interval = a['interval'] ?? '1h';
const strategy = makeStrategy(a['strategy'] ?? 'buy-and-hold');

const candles = await loadCandles(symbol, interval, a['from']);

// --start=YYYY-MM-DD: measure from this date, using earlier candles only as warmup
// history. Lets strategies with long warmups be compared fairly on the same period.
let startIndex = 0;
if (a['start']) {
  const t = Date.parse(a['start']);
  startIndex = candles.findIndex((c) => c.openTime >= t);
  if (Number.isNaN(t) || startIndex < 0) throw new Error(`Bad --start "${a['start']}"`);
  if (startIndex < strategy.warmup - 1) console.warn(`Warning: only ${startIndex} candles of history before --start; warmup needs ${strategy.warmup - 1}.`);
}

const r = runBacktest(candles, strategy, {
  initialCash: Number(a['cash'] ?? 10_000),
  feeRate: Number(a['fee'] ?? 0.001),
  slippageBps: Number(a['slippage'] ?? 5),
  intervalMs: intervalMs(interval),
  risk: riskFromArgs(a),
  startIndex,
});

const pct = (x: number) => `${(x * 100).toFixed(2)}%`;
const m = r.metrics;
console.log(`\n${r.strategy} on ${symbol} ${interval}, ${new Date(candles[startIndex]!.openTime).toISOString().slice(0, 10)} → ${new Date(candles[candles.length - 1]!.closeTime).toISOString().slice(0, 10)} (${candles.length - startIndex} candles)`);
console.table({
  'Total return': pct(m.totalReturn),
  'Buy & hold': pct(m.buyAndHoldReturn),
  'Max drawdown': pct(m.maxDrawdown),
  'Trades': m.trades,
  'Win rate': pct(m.winRate),
  'Time in market': pct(m.exposure),
  'Sharpe (annual)': Number.isNaN(m.sharpe) ? 'n/a' : m.sharpe.toFixed(2),
  'Fees paid': m.feesPaid.toFixed(2),
  'Stops hit': m.stopsHit,
  'Kill switch': m.halted ? 'FIRED' : 'no',
});
