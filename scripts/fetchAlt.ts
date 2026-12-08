// npm run fetch:alt -- --symbol=BTCUSDT
import { writeFile } from 'node:fs/promises';
import { fetchFearGreed, fetchFundingRates } from '../src/data/altData.js';
import { parseArgs } from './args.js';
import { FNG_FILE, fundingFile } from './load.js';

const a = parseArgs();
const symbol = (a['symbol'] ?? 'BTCUSDT').toUpperCase();
const day = (t: number) => new Date(t).toISOString().slice(0, 10);

const fng = await fetchFearGreed();
await writeFile(FNG_FILE, JSON.stringify(fng));
console.log(`Fear & Greed: ${fng.length} days (${day(fng[0]!.availableAt)} → ${day(fng[fng.length - 1]!.availableAt)}) → ${FNG_FILE}`);

const funding = await fetchFundingRates(symbol, Date.parse('2019-01-01'));
await writeFile(fundingFile(symbol), JSON.stringify(funding));
console.log(`Funding ${symbol}: ${funding.length} rates (${day(funding[0]!.availableAt)} → ${day(funding[funding.length - 1]!.availableAt)}) → ${fundingFile(symbol)}`);
