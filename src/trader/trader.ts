import type { Candle, Strategy } from '../types.js';
import type { Broker, Order, OrderRequest } from '../broker/types.js';
import type { Notifier } from '../notify/notifier.js';
import { replay, type Ledger, type LedgerState } from './ledger.js';

export interface TraderOptions {
  symbol: string;
  strategy: Strategy;
  broker: Broker;
  ledger: Ledger;
  notifier: Notifier;
  /** Fraction of available cash per entry (0, 1]. */
  positionFraction: number;
  /** Hard cap on orders per UTC day; a runaway loop cannot spam the broker. */
  maxOrdersPerDay: number;
  /** Relative position mismatch tolerated by reconciliation (rounding). */
  reconcileTolerance?: number;
  retries?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Live trading loop for one symbol and one strategy.
 *
 * Safety properties (each one has a test):
 *  - one decision per candle: a candle already in the ledger is never re-traded,
 *    even after a restart;
 *  - idempotent orders: clientOrderId is derived from strategy + symbol + candle +
 *    side, so retries and restarts can never create a second order;
 *  - lost replies are resolved by asking the broker, not by guessing;
 *  - reconciliation after every order and at startup: if the ledger and the
 *    broker disagree, the trader halts and alerts instead of trading on bad state.
 */
export class Trader {
  private state!: LedgerState;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly o: TraderOptions) {
    if (!(o.positionFraction > 0 && o.positionFraction <= 1)) throw new Error('positionFraction must be in (0, 1]');
    this.now = o.now ?? Date.now;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  get halted(): string | null {
    return this.state?.halted ?? null;
  }

  get position(): number {
    return this.state.qty;
  }

  /** Rebuild state from the ledger, settle orders left in flight, reconcile. */
  async start(): Promise<void> {
    this.state = replay(this.o.ledger.events(), this.o.symbol);
    for (const [id, req] of [...this.state.inFlight]) {
      const order = await this.o.broker.getOrder(id);
      if (order) this.record(order);
      else this.event({ type: 'order_error', t: this.now(), clientOrderId: id, error: `in-flight order ${req.side} not found at broker after restart` });
    }
    this.state = replay(this.o.ledger.events(), this.o.symbol);
    await this.reconcile();
  }

  /** Call once per CLOSED candle with the history up to and including it. */
  async onCandle(history: readonly Candle[]): Promise<void> {
    const last = history[history.length - 1];
    if (!last || this.state.halted) return;
    if (last.openTime <= this.state.lastCandleOpenTime) return; // already decided on this candle

    const signal = history.length >= this.o.strategy.warmup ? this.o.strategy.onCandle(history) : 'hold';
    this.event({ type: 'signal', t: this.now(), candleOpenTime: last.openTime, close: last.close, signal });
    this.state.lastCandleOpenTime = last.openTime;

    const holding = this.state.qty > 0;
    if (signal === 'buy' && !holding) {
      const { cash } = await this.o.broker.getAccount();
      await this.place({ clientOrderId: this.orderId(last, 'buy'), symbol: this.o.symbol, side: 'buy', notional: cash * this.o.positionFraction });
    } else if (signal === 'sell' && holding) {
      await this.place({ clientOrderId: this.orderId(last, 'sell'), symbol: this.o.symbol, side: 'sell', qty: this.state.qty });
    }
  }

  private orderId(c: Candle, side: 'buy' | 'sell'): string {
    return `${this.o.strategy.name}:${this.o.symbol}:${c.openTime}:${side}`;
  }

  private ordersToday(): number {
    const day = Math.floor(this.now() / 86_400_000);
    return this.o.ledger.events().filter((e) => e.type === 'order_submitted' && Math.floor(e.t / 86_400_000) === day).length;
  }

  private async place(req: OrderRequest): Promise<void> {
    if (this.state.results.has(req.clientOrderId)) return; // already done (restart)
    if (this.ordersToday() >= this.o.maxOrdersPerDay) {
      await this.halt(`daily order limit (${this.o.maxOrdersPerDay}) reached`);
      return;
    }

    this.event({ type: 'order_submitted', t: this.now(), req }); // write-ahead
    const order = await this.submitWithRetry(req);
    if (!order) {
      await this.halt(`order ${req.clientOrderId} outcome unknown after retries`);
      return;
    }
    this.record(order);
    const msg = order.status === 'filled'
      ? `${order.side.toUpperCase()} ${this.o.symbol} ${order.filledQty.toPrecision(6)} @ ${order.avgPrice.toFixed(2)} (fee ${order.fee.toFixed(2)})`
      : `Order REJECTED ${order.side} ${this.o.symbol}: ${order.rejectReason ?? 'unknown'}`;
    await this.o.notifier.send(`[${this.o.broker.name}] ${msg}`);
    await this.reconcile();
  }

  /**
   * Retry on errors, but first ask the broker whether the order already exists:
   * a timeout does not mean the order failed.
   */
  private async submitWithRetry(req: OrderRequest): Promise<Order | null> {
    const attempts = this.o.retries ?? 3;
    let delay = 500;
    for (let i = 1; i <= attempts; i++) {
      try {
        return await this.o.broker.submitOrder(req);
      } catch (err) {
        this.event({ type: 'order_error', t: this.now(), clientOrderId: req.clientOrderId, error: err instanceof Error ? err.message : String(err) });
        const existing = await this.o.broker.getOrder(req.clientOrderId).catch(() => undefined);
        if (existing) return existing;
        if (i < attempts) await this.sleep(delay);
        delay *= 2;
      }
    }
    return null;
  }

  private record(order: Order): void {
    this.event({ type: 'order_result', t: this.now(), order });
    if (this.state.results.has(order.clientOrderId)) return;
    this.state.results.set(order.clientOrderId, order);
    this.state.inFlight.delete(order.clientOrderId);
    if (order.status === 'filled' && order.symbol === this.o.symbol) this.state.qty += order.side === 'buy' ? order.filledQty : -order.filledQty;
  }

  /** Ledger vs broker. Any disagreement stops trading. */
  async reconcile(): Promise<boolean> {
    const { positions } = await this.o.broker.getAccount();
    const brokerQty = positions[this.o.symbol] ?? 0;
    const expectedQty = this.state.qty;
    const tol = this.o.reconcileTolerance ?? 1e-6;
    const ok = Math.abs(brokerQty - expectedQty) <= tol * Math.max(1, Math.abs(expectedQty));
    this.event({ type: 'reconcile', t: this.now(), ok, expectedQty, brokerQty });
    if (!ok && !this.state.halted) await this.halt(`reconciliation mismatch: ledger ${expectedQty}, broker ${brokerQty}`);
    return ok;
  }

  private async halt(reason: string): Promise<void> {
    this.event({ type: 'halt', t: this.now(), reason });
    this.state.halted = reason;
    await this.o.notifier.send(`🛑 HALTED ${this.o.symbol}: ${reason}`);
  }

  private event(e: Parameters<Ledger['append']>[0]): void {
    this.o.ledger.append(e);
  }
}
