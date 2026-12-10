import type { Signal } from '../types.js';
import type { Side } from '../broker/types.js';
import { isFinal, symbolKey } from '../broker/types.js';
import { positionDelta, replay, type LedgerEvent } from '../trader/ledger.js';

/**
 * Turns one ledger file into what the dashboard shows. Pure functions: the same
 * append-only log the trader recovers from is the ONLY input, so the dashboard
 * cannot disagree with the bot and needs no access to keys or brokers.
 */

export interface TradeRow {
  t: number;
  side: Side;
  status: string;
  qty: number;
  price: number;
  fee: number;
  orderId: string;
  reason?: string;
}

export interface BotSummary {
  id: string;
  venue: 'local' | 'alpaca' | 'anvil' | 'sepolia' | 'unknown';
  symbol: string;
  interval: string | null;
  strategy: string;
  state: 'halted' | 'working' | 'holding' | 'flat';
  haltReason: string | null;
  /** Wrote to its ledger recently enough to be considered running. */
  live: boolean;
  lastEventAt: number | null;
  position: number;
  avgCost: number | null;
  lastPrice: number | null;
  realizedPnl: number;
  /** null when there is no position, or when fills and signals come from different markets. */
  unrealizedPnl: number | null;
  /** Fill prices far from the signal feed (e.g. testnet pools): P&L would be meaningless. */
  priceMismatch: boolean;
  reconciliations: { ok: number; failed: number; lastOk: boolean | null };
  prices: Array<{ t: number; close: number; signal: Signal }>;
  trades: TradeRow[];
  log: Array<{ t: number; kind: string; text: string }>;
}

/** Fills further than this from the signal price mean two different markets. */
const MISMATCH = 0.2;

const UNIT_MS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/** A bot may be appending while we read: an unfinished last line is skipped, any other bad line is an error. */
export function parseLedger(text: string): LedgerEvent[] {
  const lines = text.split('\n');
  const out: LedgerEvent[] = [];
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    try {
      out.push(JSON.parse(line) as LedgerEvent);
    } catch (err) {
      if (i !== lines.length - 1) throw new Error(`ledger line ${i + 1} is corrupt`, { cause: err });
    }
  });
  return out;
}

/** File name is ledger-<venue>[-<deployment>]-<SYMBOL>-<interval>-<strategy>.jsonl (see scripts/paper.ts). */
export function parseLedgerName(file: string): Pick<BotSummary, 'id' | 'venue' | 'symbol' | 'interval' | 'strategy'> {
  const id = file.replace(/^ledger-/, '').replace(/\.jsonl$/, '');
  const m = /^(local|alpaca|onchain)(-.+)?-([A-Z0-9]+)-(\d+[smhdw])-(.+)$/.exec(id);
  if (!m) return { id, venue: 'unknown', symbol: id, interval: null, strategy: '' };
  const venue = m[1] === 'onchain' ? (m[2]?.startsWith('-sepolia') ? 'sepolia' : 'anvil') : (m[1] as 'local' | 'alpaca');
  return { id, venue, symbol: m[3]!, interval: m[4]!, strategy: m[5]! };
}

export function summarize(file: string, events: readonly LedgerEvent[], now: number): BotSummary {
  const name = parseLedgerName(file);
  let symbol = name.symbol;
  for (const e of events) if (e.type === 'order_submitted') symbol = e.req.symbol;
  const state = replay(events, symbol);

  const prices: BotSummary['prices'] = [];
  const trades: TradeRow[] = [];
  const log: BotSummary['log'] = [];
  const reconciliations: BotSummary['reconciliations'] = { ok: 0, failed: 0, lastOk: null };
  const seen = new Set<string>();
  let qty = 0;
  let cost = 0; // total paid for the open position, fees included
  let realizedPnl = 0;
  let lastPrice: number | null = null;
  let priceMismatch = false;

  for (const e of events) {
    switch (e.type) {
      case 'signal':
        prices.push({ t: e.candleOpenTime, close: e.close, signal: e.signal });
        lastPrice = e.close;
        break;
      case 'order_submitted':
        log.push({ t: e.t, kind: 'submitted', text: `${e.req.side} order written to the ledger, then sent` });
        break;
      case 'order_pending':
        log.push({ t: e.t, kind: 'pending', text: `${e.order.side} accepted by the broker, waiting for the fill` });
        break;
      case 'order_result': {
        const o = e.order;
        if (!isFinal(o.status) || seen.has(o.clientOrderId)) break; // same rule as replay(): count once
        seen.add(o.clientOrderId);
        const row: TradeRow = { t: o.filledAt ?? e.t, side: o.side, status: o.status, qty: o.filledQty, price: o.avgPrice, fee: o.fee, orderId: o.brokerOrderId };
        if (o.rejectReason) row.reason = o.rejectReason;
        trades.push(row);
        log.push({ t: e.t, kind: o.status, text: o.filledQty > 0 ? `${o.side} ${o.status}` : `${o.side} ${o.status}: ${o.rejectReason ?? 'no fill'}` });
        const delta = positionDelta(o, symbol);
        if (delta > 0) {
          cost += delta * o.avgPrice + o.fee;
          qty += delta;
        } else if (delta < 0 && qty > 0) {
          const part = Math.min(1, -delta / qty);
          realizedPnl += -delta * o.avgPrice - o.fee - cost * part;
          cost *= 1 - part;
          qty += delta;
        }
        if (delta !== 0 && lastPrice && Math.abs(o.avgPrice / lastPrice - 1) > MISMATCH) priceMismatch = true;
        break;
      }
      case 'order_error':
        log.push({ t: e.t, kind: 'error', text: e.error });
        break;
      case 'reconcile':
        if (e.ok) reconciliations.ok++;
        else reconciliations.failed++;
        reconciliations.lastOk = e.ok;
        log.push({ t: e.t, kind: e.ok ? 'reconciled' : 'mismatch', text: e.ok ? 'ledger matches the broker' : `ledger ${e.expectedQty}, broker ${e.brokerQty}` });
        break;
      case 'halt':
        log.push({ t: e.t, kind: 'halted', text: e.reason });
        break;
      case 'capital':
        log.push({ t: e.t, kind: 'kill switch on', text: `drawdown measured from ${e.capital.toFixed(2)}` });
        break;
      case 'exit':
        log.push({ t: e.t, kind: 'stop-loss', text: e.reason });
        break;
      case 'adjust':
        qty = e.to; // the fee came out of the asset: same cost, fewer units
        log.push({ t: e.t, kind: 'adjusted', text: `${e.from} → ${e.to}: ${e.reason}` });
        break;
      case 'resume':
        log.push({ t: e.t, kind: 'resumed', text: e.note });
        break;
    }
  }

  const position = Math.abs(state.qty) < 1e-12 ? 0 : state.qty;
  const lastEventAt = events.length ? events[events.length - 1]!.t : null;
  const step = name.interval ? Number.parseInt(name.interval, 10) * UNIT_MS[name.interval.slice(-1)]! : UNIT_MS['h']!;
  return {
    ...name,
    symbol: symbolKey(symbol) === symbolKey(name.symbol) ? symbol : name.symbol,
    state: state.halted ? 'halted' : state.inFlight.size > 0 ? 'working' : position > 0 ? 'holding' : 'flat',
    haltReason: state.halted,
    live: lastEventAt !== null && now - lastEventAt < step * 2.5,
    lastEventAt,
    position,
    avgCost: position > 0 ? cost / position : null,
    lastPrice,
    realizedPnl: priceMismatch ? 0 : realizedPnl,
    unrealizedPnl: position > 0 && lastPrice !== null && !priceMismatch ? position * lastPrice - cost : null,
    priceMismatch,
    reconciliations,
    prices,
    trades: trades.reverse(),
    log: log.reverse(),
  };
}
