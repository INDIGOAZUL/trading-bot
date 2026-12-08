/**
 * Broker abstraction. The trader only talks to this interface, so the same code
 * runs against the local PaperBroker today and an Alpaca adapter later.
 */

export type Side = 'buy' | 'sell';
export type OrderStatus = 'accepted' | 'filled' | 'rejected';

export interface OrderRequest {
  /**
   * Caller-chosen unique id. Brokers MUST treat a repeated clientOrderId as the
   * same order (return the existing one, never create a second). This is what
   * makes retries after a timeout safe.
   */
  clientOrderId: string;
  symbol: string;
  side: Side;
  /** Buy: amount of quote currency to spend. Ignored for sells. */
  notional?: number;
  /** Sell: quantity of the asset. Ignored for buys. */
  qty?: number;
}

export interface Order {
  clientOrderId: string;
  brokerOrderId: string;
  symbol: string;
  side: Side;
  status: OrderStatus;
  filledQty: number;
  avgPrice: number;
  fee: number;
  submittedAt: number;
  filledAt?: number;
  rejectReason?: string;
}

export interface Account {
  cash: number;
  /** symbol -> quantity held */
  positions: Record<string, number>;
}

export interface Broker {
  readonly name: string;
  submitOrder(req: OrderRequest): Promise<Order>;
  getOrder(clientOrderId: string): Promise<Order | undefined>;
  getAccount(): Promise<Account>;
}
