import type { Candle, Strategy } from '../types.js';
import { isFinal, symbolKey, type Broker, type Order, type OrderRequest } from '../broker/types.js';
import type { Notifier } from '../notify/notifier.js';
import { applyEvent, equityAt, replay, type HaltKind, type Ledger, type LedgerState } from './ledger.js';

export interface TraderOptions {
  symbol: string;
  strategy: Strategy;
  broker: Broker;
  ledger: Ledger;
  notifier: Notifier;
  /** Fraction of available cash per entry (0, 1]. */
  positionFraction: number;
  /** Hard cap on STRATEGY orders per UTC day; a runaway loop cannot spam the broker. */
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
  /** Stop-loss: sell everything if the price falls this fraction below the entry. Needs onPrice(). */
  stopLossPct?: number;
  /** Kill switch: if the bot's equity falls this fraction below its peak, sell everything and halt. Needs onPrice(). */
  maxDrawdownHalt?: number;
  retries?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Ask about an unfinished order at most this often between candles. */
const SETTLE_EVERY_MS = 5_000;
/** Wait between attempts when the broker rejects a protective sale. */
const EXIT_RETRY_MS = 30_000;
const MAX_EXIT_ATTEMPTS = 5;
/** Holding with no price for this long means the brakes are blind. */
const BLIND_AFTER_MS = 5 * 60_000;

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
 *    broker disagree, the trader halts and alerts instead of trading on bad state;
 *  - brakes (stop-loss, drawdown kill switch) run on every price, not once per
 *    candle, and keep trying until the position is sold or a human is needed.
 *
 * The brakes live in this process: if it is not running, nothing is protected.
 */
export class Trader {
  private state!: LedgerState;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly o: TraderOptions) {
    if (!(o.positionFraction > 0 && o.positionFraction <= 1)) throw new Error('positionFraction must be in (0, 1]');
    for (const k of ['stopLossPct', 'maxDrawdownHalt'] as const) {
      const v = o[k];
      if (v !== undefined && !(v > 0 && v < 1)) throw new Error(`${k} must be in (0, 1)`);
    }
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
    if (this.o.maxDrawdownHalt !== undefined && this.state.capital === null) {
      const { cash } = await this.o.broker.getAccount();
      const capital = cash - this.state.cashFlow; // what the account had before this bot's own fills
      if (!(capital > 0)) throw new Error('the drawdown kill switch needs an account with cash');
      this.event({ type: 'capital', t: this.now(), capital });
    }
    this.lastPriceAt = this.now();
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

  private latestPrice = 0;
  private lastPriceAt = 0;
  private priceRun: Promise<void> | null = null;
  private lastSettleAt = -Infinity;
  private warnedHalted = false;
  private warnedBlind = false;

  private get hasBrakes(): boolean {
    return this.o.stopLossPct !== undefined || this.o.maxDrawdownHalt !== undefined;
  }

  /**
   * Feed every live price here. Shares the queue with onCandle, so a brake and a
   * strategy order can never run at the same time. Prices that arrive while one
   * is waiting are merged: only the newest matters.
   */
  onPrice(price: number): Promise<void> {
    if (!this.hasBrakes || !(price > 0 && Number.isFinite(price))) return Promise.resolve();
    this.latestPrice = price;
    this.lastPriceAt = this.now();
    this.warnedBlind = false;
    if (this.priceRun) return this.priceRun;
    const run = this.turn.then(() => {
      this.priceRun = null;
      return this.protect(this.latestPrice);
    });
    this.priceRun = run;
    this.turn = run.catch(() => {});
    return run;
  }

  /** Call on a timer: alerts once if we hold a position and prices stopped arriving. */
  async checkFeed(): Promise<void> {
    if (!this.hasBrakes || this.warnedBlind || this.state.entryPrice === null) return;
    const silent = this.now() - this.lastPriceAt;
    if (silent < BLIND_AFTER_MS) return;
    this.warnedBlind = true;
    await this.o.notifier.send(`⚠️ ${this.o.symbol}: no prices for ${Math.round(silent / 60_000)} min while holding. The brakes cannot act.`);
  }

  private stopHit(price: number): boolean {
    const { entryPrice } = this.state;
    return this.o.stopLossPct !== undefined && entryPrice !== null && price <= entryPrice * (1 - this.o.stopLossPct);
  }

  private drawdownHit(price: number): boolean {
    const s = this.state;
    return this.o.maxDrawdownHalt !== undefined && s.capital !== null && s.peak > 0 && (s.peak - equityAt(s, price)) / s.peak >= this.o.maxDrawdownHalt;
  }

  private async protect(price: number): Promise<void> {
    if (this.state.haltKind === 'state') {
      // We do not trust our own position, so we do not sell; but a human must know.
      if (!this.warnedHalted && this.state.entryPrice !== null && (this.stopHit(price) || this.drawdownHit(price))) {
        this.warnedHalted = true;
        await this.o.notifier.send(`🚨 ${this.o.symbol} at ${price} is past a brake, but the bot is halted (${this.state.halted}). Check the account by hand.`);
      }
      return;
    }
    if (this.pending > 0 && !(await this.finishPending())) return;

    let alert: string | null = null;
    if (this.state.haltKind !== 'drawdown' && this.drawdownHit(price)) {
      const reason = `drawdown limit ${(this.o.maxDrawdownHalt! * 100).toFixed(1)}% reached at ${price}`;
      this.event({ type: 'halt', t: this.now(), reason, kind: 'drawdown' });
      alert = `🛑 HALTED ${this.o.symbol}: ${reason}`;
    } else if (!this.state.exit && this.stopHit(price)) {
      const reason = `stop-loss: ${price} is ${(this.o.stopLossPct! * 100).toFixed(1)}% or more below entry ${this.state.entryPrice!.toFixed(2)}`;
      this.event({ type: 'exit', t: this.now(), price, reason });
      alert = `🟠 ${this.o.symbol} ${reason}`;
    }
    try {
      if (this.state.exit) await this.sellAll(); // sell first, talk later: an alert can take seconds
    } finally {
      if (alert) await this.o.notifier.send(alert);
    }
  }

  /** True when nothing is in flight any more and the books match. */
  private async finishPending(): Promise<boolean> {
    if (this.now() - this.lastSettleAt < SETTLE_EVERY_MS) return false;
    this.lastSettleAt = this.now();
    if ((await this.settle()) > 0) await this.reconcile();
    if (this.state.exit) {
      // A protective sale the broker never received: send the SAME id again, which cannot duplicate it.
      for (const req of [...this.state.inFlight.values()]) {
        if (req.side !== 'sell') continue;
        const known = await this.o.broker.getOrder(req.clientOrderId); // still offline: throws, next price retries
        if (!known) await this.send(req, true);
      }
    }
    return this.pending === 0 && this.state.haltKind !== 'state';
  }

  private async sellAll(): Promise<void> {
    const { exit, qty } = this.state;
    if (!exit || !(qty > 0)) return;
    if (exit.attempts >= MAX_EXIT_ATTEMPTS) {
      await this.halt(`protective sale failed ${exit.attempts} times; position still open, sell it by hand`);
      return;
    }
    if (exit.attempts > 0 && this.now() - exit.lastAttemptAt < EXIT_RETRY_MS) return;
    const seq = this.o.ledger.events().filter((e) => e.type === 'order_submitted').length;
    await this.place({ clientOrderId: `${this.o.strategy.name}:${this.o.symbol}:brake:${seq}`, symbol: this.o.symbol, side: 'sell', qty }, true);
  }

  private async decide(history: readonly Candle[]): Promise<void> {
    const last = history[history.length - 1];
    if (!last || this.state.halted) return;
    if ((await this.settle()) > 0) await this.reconcile(); // a late fill must be checked too
    if (this.state.halted || this.pending > 0 || this.state.exit) return; // never stack a new decision on an unfinished order or exit
    if (last.openTime <= this.state.lastCandleOpenTime) return; // already decided on this candle

    const signal = history.length >= this.o.strategy.warmup ? this.o.strategy.onCandle(history) : 'hold';
    this.event({ type: 'signal', t: this.now(), candleOpenTime: last.openTime, close: last.close, signal });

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

  /** `protective` orders (the brakes) ignore the daily cap: they have their own limit of attempts. */
  private async place(req: OrderRequest, protective = false): Promise<void> {
    if (this.state.results.has(req.clientOrderId)) return; // already done (restart)
    if (!protective && this.ordersToday() >= this.o.maxOrdersPerDay) {
      await this.halt(`daily order limit (${this.o.maxOrdersPerDay}) reached`, 'limit');
      return;
    }

    this.event({ type: 'order_submitted', t: this.now(), req }); // write-ahead
    await this.send(req, protective);
  }

  private async send(req: OrderRequest, protective: boolean): Promise<void> {
    const order = await this.submitWithRetry(req);
    if (!order && protective) {
      // Giving up here would leave the position unprotected during an outage: stay in flight, see finishPending().
      await this.o.notifier.send(`🚨 ${this.o.symbol}: protective sale not confirmed by ${this.o.broker.name}; still trying`);
      return;
    }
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
      await this.o.notifier.send(`[${this.o.broker.name}] position adjusted ${expectedQty} → ${brokerQty}: ${reason}`);
      ok = true;
    }
    this.event({ type: 'reconcile', t: this.now(), ok, expectedQty, brokerQty });
    if (!ok && this.state.haltKind !== 'state') await this.halt(`reconciliation mismatch: ledger ${expectedQty}, broker ${brokerQty}`);
    return ok;
  }

  /** Explicit human acknowledgement of a halt. Recorded in the ledger. */
  async resume(note: string): Promise<void> {
    if (!this.state.halted) return;
    this.event({ type: 'resume', t: this.now(), note: `${note} (was: ${this.state.halted})` });
    this.warnedHalted = false;
    await this.o.notifier.send(`▶️ RESUMED ${this.o.symbol}: ${note}`);
  }

  private async halt(reason: string, kind: HaltKind = 'state'): Promise<void> {
    this.event({ type: 'halt', t: this.now(), reason, kind });
    await this.o.notifier.send(`🛑 HALTED ${this.o.symbol}: ${reason}`);
  }

  private event(e: Parameters<Ledger['append']>[0]): void {
    this.o.ledger.append(e);
    applyEvent(this.state, e, this.o.symbol);
  }
}
