// npm run live -- --symbol=BTCUSDT --interval=1m --strategy=sma-cross:5:20
// Phase 1: prints prices and signals only. It does NOT place orders.
import type { Candle } from '../src/types.js';
import { fetchKlines, intervalMs } from '../src/data/binance.js';
import { KlineStream } from '../src/live/klineStream.js';
import { makeStrategy } from '../src/strategies/index.js';
import { parseArgs } from './args.js';

const a = parseArgs();
const symbol = (a['symbol'] ?? 'BTCUSDT').toUpperCase();
const interval = a['interval'] ?? '1m';
const strategy = makeStrategy(a['strategy'] ?? 'buy-and-hold');

// Warm up the strategy with recent history so it can signal from the first live candle.
const history: Candle[] = await fetchKlines(symbol, interval, Date.now() - (strategy.warmup + 5) * intervalMs(interval));
console.log(`${strategy.name}: warmed up with ${history.length} candles. Waiting for closed ${interval} candles... (Ctrl+C to stop)`);

const stream = new KlineStream({
  symbol,
  interval,
  onStatus: (s) => console.log(s),
  onClosedCandle: (c) => {
    history.push(c);
    if (history.length > 5_000) history.shift();
    const signal = history.length >= strategy.warmup ? strategy.onCandle(history) : 'hold';
    console.log(`${new Date(c.closeTime).toISOString()}  close=${c.close}  signal=${signal.toUpperCase()}`);
  },
});
stream.seed(history[history.length - 1]);
stream.start();
process.on('SIGINT', () => { stream.stop(); process.exit(0); });
