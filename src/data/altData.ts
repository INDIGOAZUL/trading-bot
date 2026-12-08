import type { Candle } from '../types.js';
import { getJson } from './binance.js';

/**
 * Alternative data: series that are not price candles.
 *
 * Every observation carries `availableAt`, the moment it was PUBLISHED, which is
 * not always the moment it describes. Features are joined to candles by
 * availableAt, never by the date they describe, to avoid look-ahead bias.
 */
export interface Observation {
  availableAt: number;
  value: number;
}

const DAY = 86_400_000;

/**
 * Crypto Fear & Greed Index (alternative.me), daily since Feb 2018, 0 = extreme fear, 100 = extreme greed.
 * The entry stamped day D is treated as known only at the END of day D
 * (availableAt = D + 24h). That is conservative: it may be usable earlier,
 * but assuming so could leak information from inside the day.
 */
export const FEAR_GREED_URL = 'https://api.alternative.me/fng/?limit=0&format=json';

export function parseFearGreed(json: unknown): Observation[] {
  const data = (json as { data?: unknown })?.data;
  if (!Array.isArray(data)) throw new Error('Unexpected fear & greed response');
  const out: Observation[] = [];
  for (const row of data) {
    const ts = Number((row as { timestamp?: unknown }).timestamp) * 1000;
    const value = Number((row as { value?: unknown }).value);
    if (Number.isFinite(ts) && Number.isFinite(value)) out.push({ availableAt: ts + DAY, value });
  }
  return out.sort((a, b) => a.availableAt - b.availableAt);
}

export async function fetchFearGreed(): Promise<Observation[]> {
  return parseFearGreed(await getJson(FEAR_GREED_URL));
}

/**
 * Perpetual futures funding rate (Binance USDⓈ-M), every 8h since Sep 2019.
 * Positive = longs pay shorts (crowd leaning long); negative = the opposite.
 * The rate is final at fundingTime, so availableAt = fundingTime.
 */
export const FUNDING_URL = 'https://fapi.binance.com/fapi/v1/fundingRate';

export function parseFunding(rows: unknown): Observation[] {
  if (!Array.isArray(rows)) throw new Error('Unexpected funding response');
  const out: Observation[] = [];
  for (const r of rows) {
    const t = Number((r as { fundingTime?: unknown }).fundingTime);
    const v = Number((r as { fundingRate?: unknown }).fundingRate);
    if (Number.isFinite(t) && Number.isFinite(v)) out.push({ availableAt: t, value: v });
  }
  return out;
}

export async function fetchFundingRates(symbol: string, startTime: number): Promise<Observation[]> {
  const out: Observation[] = [];
  let cursor = startTime;
  for (;;) {
    const rows = await getJson(`${FUNDING_URL}?symbol=${encodeURIComponent(symbol)}&startTime=${cursor}&limit=1000`);
    const page = parseFunding(rows);
    if (page.length === 0) break;
    out.push(...page);
    cursor = page[page.length - 1]!.availableAt + 1;
    if (page.length < 1000) break;
  }
  const seen = new Map<number, Observation>();
  for (const o of out) seen.set(o.availableAt, o);
  return [...seen.values()].sort((a, b) => a.availableAt - b.availableAt);
}

/**
 * Returns copies of `candles` with `features[name]` set to the latest
 * observation published at or before each candle's closeTime.
 * Candles before a series' first observation simply lack that feature.
 */
export function attachFeatures(candles: readonly Candle[], series: Readonly<Record<string, readonly Observation[]>>): Candle[] {
  const names = Object.keys(series);
  const idx = names.map(() => -1);
  return candles.map((c) => {
    const features: Record<string, number> = { ...c.features };
    names.forEach((name, k) => {
      const obs = series[name]!;
      let cur = idx[k]!;
      while (cur + 1 < obs.length && obs[cur + 1]!.availableAt <= c.closeTime) cur++;
      idx[k] = cur;
      if (cur >= 0) features[name] = obs[cur]!.value;
    });
    return Object.keys(features).length ? { ...c, features } : { ...c };
  });
}
