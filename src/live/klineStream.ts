import WebSocket from 'ws';
import type { Candle } from '../types.js';
import { WS_BASE, dedupeSorted, fetchKlines, intervalMs } from '../data/binance.js';

export interface StreamOptions {
  symbol: string;
  interval: string;
  /** Called once per CLOSED candle, in order, never twice for the same openTime. */
  onClosedCandle: (candle: Candle) => void;
  /** Latest trade price, every time Binance updates the open candle (about every 2 s). */
  onPrice?: (price: number) => void;
  onStatus?: (msg: string) => void;
  /** Reconnect if no message arrives for this long (ms). */
  staleAfterMs?: number;
}

/**
 * Live closed-candle feed that survives disconnects.
 *
 * Guarantees for the consumer:
 *  - in order: candles arrive sorted by openTime;
 *  - exactly once: the same openTime is never delivered twice (idempotent);
 *  - no gaps: after a reconnect, missing candles are back-filled over REST
 *    before new live ones are delivered.
 */
export class KlineStream {
  private ws: WebSocket | null = null;
  private lastOpenTime = -1;
  private backoffMs = 1_000;
  private staleTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  /** Serializes deliveries so a back-fill and a live message never interleave. */
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly opts: StreamOptions) {
    intervalMs(opts.interval); // validate early
  }

  /** Seed with history so the first reconnect knows where to back-fill from. */
  seed(lastClosed: Candle | undefined): void {
    if (lastClosed) this.lastOpenTime = lastClosed.openTime;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.clearStale();
    this.ws?.close();
    this.ws = null;
  }

  private status(msg: string): void {
    this.opts.onStatus?.(`[${new Date().toISOString()}] ${msg}`);
  }

  private connect(): void {
    const url = `${WS_BASE}/${this.opts.symbol.toLowerCase()}@kline_${this.opts.interval}`;
    this.status(`connecting ${url}`);
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.on('open', () => {
      this.status('connected');
      this.backoffMs = 1_000;
      this.touch();
      this.enqueue(() => this.backfill());
    });
    ws.on('message', (raw) => {
      this.touch();
      const text = raw.toString();
      const price = this.opts.onPrice && parseKlinePrice(text);
      if (price) this.opts.onPrice!(price);
      const candle = parseKlineMessage(text);
      if (candle) this.enqueue(async () => this.deliver(candle));
    });
    ws.on('ping', () => this.touch());
    ws.on('error', (err) => this.status(`error: ${err.message}`));
    ws.on('close', (code) => {
      this.clearStale();
      if (this.ws === ws) this.ws = null;
      if (this.stopped) return;
      this.status(`closed (${code}); reconnecting in ${this.backoffMs} ms`);
      setTimeout(() => this.connect(), this.backoffMs);
      this.backoffMs = Math.min(this.backoffMs * 2, 60_000);
    });
  }

  private enqueue(task: () => Promise<void>): void {
    this.queue = this.queue.then(task).catch((err: unknown) => this.status(`delivery error: ${err instanceof Error ? err.message : String(err)}`));
  }

  /** Fetch every closed candle after lastOpenTime that we may have missed. */
  private async backfill(): Promise<void> {
    if (this.lastOpenTime < 0) return;
    const missed = await fetchKlines(this.opts.symbol, this.opts.interval, this.lastOpenTime + 1);
    if (missed.length) this.status(`back-filled ${missed.length} candle(s)`);
    for (const c of dedupeSorted(missed)) this.deliver(c);
  }

  private deliver(candle: Candle): void {
    if (candle.openTime <= this.lastOpenTime) return; // duplicate or stale: drop
    this.lastOpenTime = candle.openTime;
    this.opts.onClosedCandle(candle);
  }

  private touch(): void {
    this.clearStale();
    const after = this.opts.staleAfterMs ?? 3 * 60_000;
    this.staleTimer = setTimeout(() => {
      this.status(`no data for ${after} ms; forcing reconnect`);
      this.ws?.terminate();
    }, after);
  }

  private clearStale(): void {
    if (this.staleTimer) clearTimeout(this.staleTimer);
    this.staleTimer = null;
  }
}

/** Current price from any kline update, closed or not. */
export function parseKlinePrice(text: string): number | null {
  try {
    const msg = JSON.parse(text) as { e?: unknown; k?: { c?: unknown } } | null;
    const price = msg?.e === 'kline' ? Number(msg.k?.c) : NaN;
    return Number.isFinite(price) && price > 0 ? price : null;
  } catch {
    return null;
  }
}

/** Returns the candle only when Binance marks it closed (k.x === true). */
export function parseKlineMessage(text: string): Candle | null {
  let msg: unknown;
  try {
    msg = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof msg !== 'object' || msg === null) return null;
  const k = (msg as { e?: unknown; k?: Record<string, unknown> }).k;
  if ((msg as { e?: unknown }).e !== 'kline' || !k || k['x'] !== true) return null;
  const n = (v: unknown) => Number(v);
  const candle: Candle = {
    openTime: n(k['t']),
    closeTime: n(k['T']),
    open: n(k['o']),
    high: n(k['h']),
    low: n(k['l']),
    close: n(k['c']),
    volume: n(k['v']),
  };
  return Object.values(candle).every(Number.isFinite) ? candle : null;
}
