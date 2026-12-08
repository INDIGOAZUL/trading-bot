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

const r = runBacktest(candles, strategy, {
  initialCash: Number(a['cash'] ?? 10_000),
  feeRate: Number(a['fee'] ?? 0.001),
  slippageBps: Number(a['slippage'] ?? 5),
  intervalMs: intervalMs(interval),
  risk: riskFromArgs(a),
});

const pct = (x: number) => `${(x * 100).toFixed(2)}%`;
const m = r.metrics;
console.log(`\n${r.strategy} on ${symbol} ${interval} (${candles.length} candles)`);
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
