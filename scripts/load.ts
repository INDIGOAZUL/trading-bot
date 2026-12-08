import { readFile } from 'node:fs/promises';
import type { Candle } from '../src/types.js';
import { attachFeatures, type Observation } from '../src/data/altData.js';
import { dataFile } from './args.js';

export const FNG_FILE = 'data/feargreed.json';
export const fundingFile = (symbol: string) => `data/funding-${symbol.toUpperCase()}.json`;

async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

/** Loads saved candles, optionally from a date, and attaches any alt data found on disk. */
export async function loadCandles(symbol: string, interval: string, from?: string): Promise<Candle[]> {
  const file = dataFile(symbol, interval);
  let candles = await readJson<Candle[]>(file);
  if (!candles) throw new Error(`No data at ${file}. Run first: npm run fetch -- --symbol=${symbol} --interval=${interval}`);
  if (from) {
    const t = Date.parse(from);
    if (Number.isNaN(t)) throw new Error(`Bad --from date "${from}" (use YYYY-MM-DD)`);
    candles = candles.filter((c) => c.openTime >= t);
  }
  const series: Record<string, Observation[]> = {};
  const fng = await readJson<Observation[]>(FNG_FILE);
  if (fng) series['fng'] = fng;
  const funding = await readJson<Observation[]>(fundingFile(symbol));
  if (funding) series['funding'] = funding;
  return Object.keys(series).length ? attachFeatures(candles, series) : candles;
}
