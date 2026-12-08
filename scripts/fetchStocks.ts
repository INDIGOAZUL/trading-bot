// npm run fetch:stocks -- --symbols=SPY,QQQ --start=2016-01-01
// Daily, split/dividend-adjusted bars from Alpaca Market Data, saved like the crypto files.
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { credentialsFromEnv, fetchStockBars } from '../src/broker/alpaca.js';
import { dataFile, parseArgs } from './args.js';

if (existsSync('.env')) process.loadEnvFile('.env');
const a = parseArgs();
const creds = credentialsFromEnv();
for (const symbol of (a['symbols'] ?? 'SPY').split(',').map((s) => s.trim().toUpperCase())) {
  const bars = await fetchStockBars(creds, symbol, `${a['start'] ?? '2016-01-01'}T00:00:00Z`);
  await writeFile(dataFile(symbol, '1d'), JSON.stringify(bars));
  const d = (t: number) => new Date(t).toISOString().slice(0, 10);
  console.log(`${symbol}: ${bars.length} daily bars${bars.length ? ` (${d(bars[0]!.openTime)} → ${d(bars[bars.length - 1]!.openTime)})` : ''} → ${dataFile(symbol, '1d')}`);
}
