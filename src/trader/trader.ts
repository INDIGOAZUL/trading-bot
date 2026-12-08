import type { Candle, Strategy } from '../types.js';
import { isFinal, symbolKey, type Broker, type Order, type OrderRequest } from '../broker/types.js';
import type { Notifier } from '../notify/notifier.js';
import { positionDelta, replay, type Ledger, type LedgerState } from './ledger.js';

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
  /**
   * Brokers that take fees out of the purchased asset (Alpaca crypto) leave the
   * account holding slightly LESS than the filled quantity. A shortfall up to this
   * fraction is accepted as a fee: the ledger is adjusted, logged and alerted.
   * Anything larger, or a surplus, still halts. Default 0 (no adjustment).
   */
  feeTolerance?: number;
  /** Smallest buy worth sending (quote currency). Below it the signal is recorded but no order is placed. Default 1. */
  minNotional?: number;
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
    await this.settle(true);
    await this.reconcile();
  }

  /** Orders the broker has not finished yet (or whose outcome we do not know). */
  get pending(): number {
    return this.state.inFlight.size;
  }

  /**
   * Ask the broker about every order still in flight and record the final ones.
   * `afterRestart`: an in-flight order the broker has never heard of was never
   * sent (crash before the request), so it is dropped from the in-flight set.
   */
  async settle(afterRestart = false): Promise<number> {
    let settled = 0;
    for (const [id, req] of [...this.state.inFlight]) {
      const order = await this.o.broker.getOrder(id).catch(() => undefined);
      if (order && isFinal(order.status)) {
        this.record(order);
        await this.announce(order);
        settled++;
      } else if (!order && afterRestart) {
        this.event({ type: 'order_error', t: this.now(), clientOrderId: id, error: `in-flight ${req.side} never reached the broker; dropped` });
        this.state.inFlight.delete(id);
      }
    }
    return settled;
  }

  /** Call once per CLOSED candle with the history up to and including it. */
  /** Tail of the queue that runs candle decisions one at a time. */
  private turn: Promise<void> = Promise.resolve();

  /**
   * Decide on the newest candle. Calls are SERIALIZED: a live feed may deliver
   * the next candle (or a burst of back-filled ones) while a slow broker is still
   * executing the previous order. Running them in parallel would let two calls
   * both see "no position" and buy twice. The history is copied at call time so a
   * caller that keeps appending to its array cannot change what this call sees.
   */
  onCandle(history: readonly Candle[]): Promise<void> {
    const keep = Math.max(this.o.strategy.lookback ?? history.length, this.o.strategy.warmup, 1);
    const snapshot = history.slice(-keep); // enough for the strategy AND its warmup check
    const run = this.turn.then(() => this.decide(snapshot));
    this.turn = run.catch(() => {}); // one failed candle must not block the next
    return run;
  }

  private async decide(history: readonly Candle[]): Promise<void> {
    const last = history[history.length - 1];
    if (!last || this.state.halted) return;
    if ((await this.settle()) > 0) await this.reconcile(); // a late fill must be checked too
    if (this.state.halted || this.pending > 0) return; // never stack a new decision on an unfinished order
    if (last.openTime <= this.state.lastCandleOpenTime) return; // already decided on this candle

    const signal = history.length >= this.o.strategy.warmup ? this.o.strategy.onCandle(history) : 'hold';
    this.event({ type: 'signal', t: this.now(), candleOpenTime: last.openTime, close: last.close, signal });
    this.state.lastCandleOpenTime = last.openTime;

    const holding = this.state.qty > 0;
    if (signal === 'buy' && !holding) {
      const { cash } = await this.o.broker.getAccount();
      const notional = cash * this.o.positionFraction;
      if (!(notional >= (this.o.minNotional ?? 1))) return; // nothing worth buying with: no order, no cap used
      await this.place({ clientOrderId: this.orderId(last, 'buy'), symbol: this.o.symbol, side: 'buy', notional });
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
    this.state.inFlight.set(req.clientOrderId, req);
    const order = await this.submitWithRetry(req);
    if (!order) {
      await this.halt(`order ${req.clientOrderId} outcome unknown after retries`);
      return;
    }
    if (!isFinal(order.status)) {
      this.event({ type: 'order_pending', t: this.now(), order });
      await this.o.notifier.send(`[${this.o.broker.name}] ${order.side.toUpperCase()} ${this.o.symbol} accepted, waiting for fill`);
      return; // settled on a later candle; reconcile waits until then
    }
    this.record(order);
    await this.announce(order);
    await this.reconcile();
  }

  private async announce(order: Order): Promise<void> {
    const msg = order.filledQty > 0
      ? `${order.side.toUpperCase()} ${this.o.symbol} ${order.filledQty.toPrecision(6)} @ ${order.avgPrice.toFixed(2)} (fee ${order.fee.toFixed(2)})${order.status === 'filled' ? '' : ` [${order.status}, partial]`}`
      : `Order ${order.status.toUpperCase()} ${order.side} ${this.o.symbol}: ${order.rejectReason ?? 'no fill'}`;
    await this.o.notifier.send(`[${this.o.broker.name}] ${msg}`);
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
    if (this.state.results.has(order.clientOrderId)) return;
    this.event({ type: 'order_result', t: this.now(), order });
    this.state.results.set(order.clientOrderId, order);
    this.state.inFlight.delete(order.clientOrderId);
    this.state.qty += positionDelta(order, this.o.symbol);
  }

  /** Ledger vs broker. Any disagreement stops trading. */
  async reconcile(): Promise<boolean> {
    if (this.pending > 0) return true; // positions legitimately lag while an order is working
    const { positions } = await this.o.broker.getAccount();
    const brokerQty = positions[symbolKey(this.o.symbol)] ?? 0;
    const expectedQty = this.state.qty;
    const tol = this.o.reconcileTolerance ?? 1e-6;
    let ok = Math.abs(brokerQty - expectedQty) <= tol * Math.max(1, Math.abs(expectedQty));
    const feeTol = this.o.feeTolerance ?? 0;
    if (!ok && feeTol > 0 && brokerQty < expectedQty && brokerQty > 0 && expectedQty - brokerQty <= feeTol * expectedQty) {
      const reason = `fee taken in the asset (${(((expectedQty - brokerQty) / expectedQty) * 100).toFixed(3)}%)`;
      this.event({ type: 'adjust', t: this.now(), from: expectedQty, to: brokerQty, reason });
      this.state.qty = brokerQty;
      await this.o.notifier.send(`[${this.o.broker.name}] position adjusted ${expectedQty} → ${brokerQty}: ${reason}`);
      ok = true;
    }
    this.event({ type: 'reconcile', t: this.now(), ok, expectedQty, brokerQty });
    if (!ok && !this.state.halted) await this.halt(`reconciliation mismatch: ledger ${expectedQty}, broker ${brokerQty}`);
    return ok;
  }

  /** Explicit human acknowledgement of a halt. Recorded in the ledger. */
  async resume(note: string): Promise<void> {
    if (!this.state.halted) return;
    this.event({ type: 'resume', t: this.now(), note: `${note} (was: ${this.state.halted})` });
    this.state.halted = null;
    await this.o.notifier.send(`▶️ RESUMED ${this.o.symbol}: ${note}`);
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
