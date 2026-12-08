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
  | { type: 'halt'; t: number; reason: string }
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

export interface LedgerState {
  /** Position implied by filled orders. */
  qty: number;
  lastCandleOpenTime: number;
  results: Map<string, Order>;
  /** Submitted but no result recorded: outcome unknown (crash or lost reply). */
  inFlight: Map<string, OrderRequest>;
  halted: string | null;
}

export function replay(events: readonly LedgerEvent[], symbol: string): LedgerState {
  const s: LedgerState = { qty: 0, lastCandleOpenTime: -1, results: new Map(), inFlight: new Map(), halted: null };
  for (const e of events) {
    switch (e.type) {
      case 'signal':
        s.lastCandleOpenTime = Math.max(s.lastCandleOpenTime, e.candleOpenTime);
        break;
      case 'order_submitted':
        if (!s.results.has(e.req.clientOrderId)) s.inFlight.set(e.req.clientOrderId, e.req);
        break;
      case 'order_result':
        if (!isFinal(e.order.status) || s.results.has(e.order.clientOrderId)) break; // replayed twice: count once
        s.results.set(e.order.clientOrderId, e.order);
        s.inFlight.delete(e.order.clientOrderId);
        s.qty += positionDelta(e.order, symbol);
        break;
      case 'halt':
        s.halted = e.reason;
        break;
      case 'adjust':
        s.qty = e.to;
        break;
      case 'resume':
        s.halted = null;
        break;
      default:
        break;
    }
  }
  return s;
}

/** How a final order changes the position: from filledQty, which covers partial fills. */
export function positionDelta(order: Order, symbol: string): number {
  if (symbolKey(order.symbol) !== symbolKey(symbol) || !isFinal(order.status) || !(order.filledQty > 0)) return 0;
  return order.side === 'buy' ? order.filledQty : -order.filledQty;
}
