import type { Candle } from '../types.js';

/** Public market-data host: no API key, no account, read-only. */
export const REST_BASE = 'https://data-api.binance.vision/api/v3';
export const WS_BASE = 'wss://data-stream.binance.vision/ws';

const MAX_LIMIT = 1000;

export const INTERVAL_MS: Record<string, number> = {
  '1m': 60_000,
  '5m': 300_000,
  '15m': 900_000,
  '1h': 3_600_000,
  '4h': 14_400_000,
  '1d': 86_400_000,
};

export function intervalMs(interval: string): number {
  const ms = INTERVAL_MS[interval];
  if (ms === undefined) throw new Error(`Unsupported interval "${interval}". Use one of: ${Object.keys(INTERVAL_MS).join(', ')}`);
  return ms;
}

/** Binance returns each kline as an array of strings/numbers. */
export function parseKline(row: unknown): Candle {
  if (!Array.isArray(row) || row.length < 7) throw new Error(`Unexpected kline row: ${JSON.stringify(row)}`);
  const num = (v: unknown, name: string): number => {
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error(`Bad ${name} in kline: ${String(v)}`);
    return n;
  };
  return {
    openTime: num(row[0], 'openTime'),
    open: num(row[1], 'open'),
    high: num(row[2], 'high'),
    low: num(row[3], 'low'),
    close: num(row[4], 'close'),
    volume: num(row[5], 'volume'),
    closeTime: num(row[6], 'closeTime'),
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** GET with retries on 429/5xx/network errors (exponential backoff). */
export async function getJson(url: string, attempts = 5): Promise<unknown> {
  let delay = 500;
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      if (res.ok) return await res.json();
      const retryable = res.status === 429 || res.status === 418 || res.status >= 500;
      if (!retryable || i >= attempts) throw new Error(`HTTP ${res.status} for ${url}: ${await res.text()}`);
      const retryAfter = Number(res.headers.get('retry-after'));
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : delay);
    } catch (err) {
      if (i >= attempts) throw err;
      await sleep(delay);
    }
    delay *= 2;
  }
}

/**
 * Downloads closed candles in [startTime, endTime], paging 1000 at a time.
 * The candle that is still open (closeTime in the future) is dropped.
 */
export async function fetchKlines(symbol: string, interval: string, startTime: number, endTime: number = Date.now()): Promise<Candle[]> {
  intervalMs(interval); // validate
  const out: Candle[] = [];
  let cursor = startTime;
  while (cursor <= endTime) {
    const url = `${REST_BASE}/klines?symbol=${encodeURIComponent(symbol)}&interval=${interval}&startTime=${cursor}&endTime=${endTime}&limit=${MAX_LIMIT}`;
    const rows = await getJson(url);
    if (!Array.isArray(rows)) throw new Error(`Unexpected response: ${JSON.stringify(rows).slice(0, 200)}`);
    if (rows.length === 0) break;
    for (const row of rows) out.push(parseKline(row));
    const last = out[out.length - 1]!;
    cursor = last.openTime + 1;
    if (rows.length < MAX_LIMIT) break;
  }
  const now = Date.now();
  return dedupeSorted(out).filter((c) => c.closeTime < now);
}

/** Sort by openTime and drop duplicates (same openTime = same candle; last one wins). */
export function dedupeSorted(candles: readonly Candle[]): Candle[] {
  const byTime = new Map<number, Candle>();
  for (const c of candles) byTime.set(c.openTime, c);
  return [...byTime.values()].sort((a, b) => a.openTime - b.openTime);
}
