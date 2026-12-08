import { symbolKey, type Account, type Broker, type Order, type OrderRequest } from './types.js';

export interface PaperBrokerOptions {
  initialCash: number;
  feeRate: number;
  slippageBps: number;
  /** Latest trade price for a symbol, e.g. the last close from the live feed. */
  priceOf: (symbol: string) => number | undefined;
  now?: () => number;
}

/**
 * Local simulated broker: fills market orders immediately at the current price,
 * with fees and slippage. Idempotent by clientOrderId, like a real broker.
 *
 * `failNext` lets tests simulate the nasty real-world case: the broker ACCEPTS
 * the order but the response is lost (network timeout), so the caller does not
 * know whether it went through.
 */
export class PaperBroker implements Broker {
  readonly name = 'paper';
  private cash: number;
  private readonly positions: Record<string, number> = {};
  private readonly orders = new Map<string, Order>();
  private seq = 0;
  private failures = 0;
  private holdOne = false;
  private readonly held = new Map<string, OrderRequest>();

  constructor(private readonly opts: PaperBrokerOptions) {
    this.cash = opts.initialCash;
  }

  /** Serializable state, so a paper account survives restarts like a real one. */
  snapshot(): { cash: number; positions: Record<string, number>; orders: Order[]; seq: number } {
    return { cash: this.cash, positions: { ...this.positions }, orders: [...this.orders.values()], seq: this.seq };
  }

  restore(s: ReturnType<PaperBroker['snapshot']>): void {
    this.cash = s.cash;
    for (const k of Object.keys(this.positions)) delete this.positions[k];
    Object.assign(this.positions, s.positions);
    this.orders.clear();
    for (const o of s.orders) this.orders.set(o.clientOrderId, o);
    this.seq = s.seq;
  }

  /**
   * Test hook: make the next buy/sell stay "accepted" (like a stock order placed
   * while the market is closed) until fillPending() is called.
   */
  holdNext(): void {
    this.holdOne = true;
  }

  /** Test hook: fill every held order at the current price; `fraction` < 1 simulates a partial fill then cancel. */
  fillPending(fraction = 1): void {
    for (const [id, o] of this.orders) {
      if (o.status !== 'accepted') continue;
      const req = this.held.get(id)!;
      const partial = fraction < 1 ? { ...req, notional: req.notional === undefined ? undefined : req.notional * fraction, qty: req.qty === undefined ? undefined : req.qty * fraction } : req;
      const done = this.execute(partial as OrderRequest);
      this.orders.set(id, { ...done, brokerOrderId: o.brokerOrderId, status: fraction < 1 && done.status === 'filled' ? 'canceled' : done.status });
      this.held.delete(id);
    }
  }

  /** Test hook: the next `n` submits execute but then throw as if the reply was lost. */
  failNext(n = 1): void {
    this.failures = n;
  }

  async submitOrder(req: OrderRequest): Promise<Order> {
    const existing = this.orders.get(req.clientOrderId);
    if (existing) return { ...existing };

    let order: Order;
    if (this.holdOne) {
      this.holdOne = false;
      this.held.set(req.clientOrderId, req);
      order = { clientOrderId: req.clientOrderId, brokerOrderId: `paper-${++this.seq}`, symbol: req.symbol, side: req.side, status: 'accepted', filledQty: 0, avgPrice: 0, fee: 0, submittedAt: (this.opts.now ?? Date.now)() };
    } else {
      order = this.execute(req);
    }
    this.orders.set(req.clientOrderId, order);
    if (this.failures > 0) {
      this.failures--;
      throw new Error('ETIMEDOUT: response lost after the order was accepted');
    }
    return { ...order };
  }

  async getOrder(clientOrderId: string): Promise<Order | undefined> {
    const o = this.orders.get(clientOrderId);
    return o ? { ...o } : undefined;
  }

  async getAccount(): Promise<Account> {
    return { cash: this.cash, positions: { ...this.positions } };
  }

  private execute(req: OrderRequest): Order {
    const now = (this.opts.now ?? Date.now)();
    const base = { clientOrderId: req.clientOrderId, brokerOrderId: `paper-${++this.seq}`, symbol: req.symbol, side: req.side, submittedAt: now };
    const reject = (reason: string): Order => ({ ...base, status: 'rejected', filledQty: 0, avgPrice: 0, fee: 0, rejectReason: reason });

    const price = this.opts.priceOf(req.symbol);
    if (price === undefined || !(price > 0)) return reject('no price available');
    const slip = this.opts.slippageBps / 10_000;

    if (req.side === 'buy') {
      const notional = req.notional ?? 0;
      if (!(notional > 0)) return reject('buy needs a positive notional');
      if (notional > this.cash + 1e-9) return reject(`insufficient cash: ${this.cash.toFixed(2)} < ${notional.toFixed(2)}`);
      const fill = price * (1 + slip);
      const fee = notional * this.opts.feeRate;
      const qty = (notional - fee) / fill;
      this.cash -= notional;
      this.positions[symbolKey(req.symbol)] = (this.positions[symbolKey(req.symbol)] ?? 0) + qty;
      return { ...base, status: 'filled', filledQty: qty, avgPrice: fill, fee, filledAt: now };
    }

    const key = symbolKey(req.symbol);
    const held = this.positions[key] ?? 0;
    const qty = req.qty ?? 0;
    if (!(qty > 0)) return reject('sell needs a positive qty');
    if (qty > held + 1e-12) return reject(`insufficient position: ${held} < ${qty}`);
    const fill = price * (1 - slip);
    const gross = qty * fill;
    const fee = gross * this.opts.feeRate;
    this.cash += gross - fee;
    const left = held - qty;
    if (left > 1e-12) this.positions[key] = left;
    else delete this.positions[key];
    return { ...base, status: 'filled', filledQty: qty, avgPrice: fill, fee, filledAt: now };
  }
}
