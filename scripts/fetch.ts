// npm run fetch -- --symbol=BTCUSDT --interval=1h --days=365
import { writeFile } from 'node:fs/promises';
import { fetchKlines } from '../src/data/binance.js';
import { dataFile, parseArgs } from './args.js';

const a = parseArgs();
const symbol = (a['symbol'] ?? 'BTCUSDT').toUpperCase();
const interval = a['interval'] ?? '1h';
const days = Number(a['days'] ?? 365);

const start = Date.now() - days * 86_400_000;
console.log(`Downloading ${symbol} ${interval}, last ${days} days...`);
const candles = await fetchKlines(symbol, interval, start);
const file = dataFile(symbol, interval);
await writeFile(file, JSON.stringify(candles));
const first = candles[0], last = candles[candles.length - 1];
console.log(`Saved ${candles.length} candles to ${file}`);
if (first && last) console.log(`From ${new Date(first.openTime).toISOString()} to ${new Date(last.closeTime).toISOString()}`);
