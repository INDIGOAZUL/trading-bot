import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { isFinal, symbolKey, type Order, type OrderRequest } from '../broker/types.js';
import type { Signal } from '../types.js';

/**
 * Append-only event log. The trader's state (position, processed candles,
 * orders, halt flag) is never stored directly: it is rebuilt by replaying
 * these events, so a crash at any point leaves an exact record of what happened.
 *
 * Write-ahead rule: `order_submitted` is written BEFORE the broker is called.
 * If the process dies mid-request, the next start sees a submitted order with
 * no result and asks the broker what really happened.
 */
export type LedgerEvent =
  | { type: 'signal'; t: number; candleOpenTime: number; close: number; signal: Signal }
  | { type: 'order_submitted'; t: number; req: OrderRequest }
  | { type: 'order_result'; t: number; order: Order }
  /** The broker accepted the order but it is not final yet. */
  | { type: 'order_pending'; t: number; order: Order }
  | { type: 'order_error'; t: number; clientOrderId: string; error: string }
  | { type: 'reconcile'; t: number; ok: boolean; expectedQty: number; brokerQty: number }
  | { type: 'halt'; t: number; reason: string; kind?: HaltKind }
  /** Starting capital for the drawdown kill switch, written once. */
  | { type: 'capital'; t: number; capital: number }
  /** The stop-loss fired: sell the whole position. */
  | { type: 'exit'; t: number; price: number; reason: string }
  /** Position corrected to the broker's number (e.g. a fee taken in the asset). */
  | { type: 'adjust'; t: number; from: number; to: number; reason: string }
  /** A human reviewed a halt and allowed trading again. */
  | { type: 'resume'; t: number; note: string };

export interface Ledger {
  append(e: LedgerEvent): void;
  events(): readonly LedgerEvent[];
}

export class MemoryLedger implements Ledger {
  private readonly list: LedgerEvent[] = [];
  append(e: LedgerEvent): void {
    this.list.push(e);
  }
  events(): readonly LedgerEvent[] {
    return this.list;
  }
}

/** One JSON object per line. appendFileSync so each event is on disk before we continue. */
export class FileLedger implements Ledger {
  private readonly list: LedgerEvent[] = [];
  constructor(private readonly path: string) {
    if (existsSync(path)) {
      for (const line of readFileSync(path, 'utf8').split('\n')) {
        if (line.trim()) this.list.push(JSON.parse(line) as LedgerEvent);
      }
    }
  }
  append(e: LedgerEvent): void {
    appendFileSync(this.path, JSON.stringify(e) + '\n');
    this.list.push(e);
  }
  events(): readonly LedgerEvent[] {
    return this.list;
  }
}

/** What a halt still allows. Old ledgers have no kind: treated as 'state', the strictest. */
export type HaltKind =
  /** Position or order outcome in doubt: no orders at all until a human looks. */
  | 'state'
  /** Daily order cap: no strategy orders, but the brakes may still sell. */
  | 'limit'
  /** Kill switch: sell the position, then stay out until a human resumes. */
  | 'drawdown';

export interface LedgerState {
  /** Position implied by filled orders. */
  qty: number;
  lastCandleOpenTime: number;
  results: Map<string, Order>;
  /** Submitted but no result recorded: outcome unknown (crash or lost reply). */
  inFlight: Map<string, OrderRequest>;
  halted: string | null;
  haltKind: HaltKind | null;
  /** Average fill price of the open position (what the stop-loss is measured from). */
  entryPrice: number | null;
  /** Capital the drawdown is measured against; null until the kill switch is first used. */
  capital: number | null;
  /** Net cash from this bot's own fills. Deposits and other bots do not touch it. */
  cashFlow: number;
  /** Highest equity at a candle close. */
  peak: number;
  lastClose: number | null;
  /** A brake fired and the position is being sold. Survives restarts. */
  exit: { attempts: number; lastAttemptAt: number } | null;
}

/** Less than one cent left after a sale is rounding dust, not a position. */
const DUST_VALUE = 0.01;

export function emptyState(): LedgerState {
  return { qty: 0, lastCandleOpenTime: -1, results: new Map(), inFlight: new Map(), halted: null, haltKind: null, entryPrice: null, capital: null, cashFlow: 0, peak: 0, lastClose: null, exit: null };
}

/** Bot equity at a price, from its own ledger only. */
export function equityAt(s: LedgerState, price: number): number {
  return (s.capital ?? 0) + s.cashFlow + s.qty * price;
}

/**
 * The ONLY place where an event changes the state. The live trader and the replay
 * after a restart both go through here, so they cannot drift apart.
 */
export function applyEvent(s: LedgerState, e: LedgerEvent, symbol: string): void {
  switch (e.type) {
    case 'signal':
      s.lastCandleOpenTime = Math.max(s.lastCandleOpenTime, e.candleOpenTime);
      s.lastClose = e.close;
      if (s.capital !== null) s.peak = Math.max(s.peak, equityAt(s, e.close));
      break;
    case 'capital':
      s.capital = e.capital;
      s.peak = Math.max(e.capital, s.lastClose === null ? 0 : equityAt(s, s.lastClose));
      break;
    case 'order_submitted':
      if (!s.results.has(e.req.clientOrderId)) s.inFlight.set(e.req.clientOrderId, e.req);
      if (s.exit) s.exit = { attempts: s.exit.attempts + 1, lastAttemptAt: e.t };
      break;
    case 'order_result': {
      const o = e.order;
      if (!isFinal(o.status) || s.results.has(o.clientOrderId)) break; // replayed twice: count once
      s.results.set(o.clientOrderId, o);
      s.inFlight.delete(o.clientOrderId);
      const delta = positionDelta(o, symbol);
      if (delta === 0) break;
      if (delta > 0) s.entryPrice = ((s.entryPrice ?? 0) * (s.entryPrice === null ? 0 : s.qty) + o.avgPrice * delta) / ((s.entryPrice === null ? 0 : s.qty) + delta);
      s.qty += delta;
      s.cashFlow -= delta * o.avgPrice + o.fee;
      if (delta < 0 && s.qty * o.avgPrice < DUST_VALUE) {
        s.entryPrice = null;
        s.exit = null;
      }
      break;
    }
    case 'exit':
      s.exit ??= { attempts: 0, lastAttemptAt: 0 };
      break;
    case 'halt':
      s.halted = e.reason;
      s.haltKind = e.kind ?? 'state';
      if (s.haltKind === 'drawdown' && s.entryPrice !== null) s.exit ??= { attempts: 0, lastAttemptAt: 0 };
      break;
    case 'adjust':
      s.qty = e.to;
      break;
    case 'resume':
      // After a kill switch the human accepts the loss: measure from here, or it would fire again at once.
      if (s.haltKind === 'drawdown' && s.lastClose !== null) s.peak = equityAt(s, s.lastClose);
      s.halted = null;
      s.haltKind = null;
      s.exit = null; // a brake that still applies fires again on the next price
      break;
    default:
      break;
  }
}

export function replay(events: readonly LedgerEvent[], symbol: string): LedgerState {
  const s = emptyState();
  for (const e of events) applyEvent(s, e, symbol);
  return s;
}

/** How a final order changes the position: from filledQty, which covers partial fills. */
export function positionDelta(order: Order, symbol: string): number {
  if (symbolKey(order.symbol) !== symbolKey(symbol) || !isFinal(order.status) || !(order.filledQty > 0)) return 0;
  return order.side === 'buy' ? order.filledQty : -order.filledQty;
}
