import {
  BaseError,
  ContractFunctionRevertedError,
  formatUnits,
  keccak256,
  parseAbi,
  parseUnits,
  toHex,
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
} from 'viem';
import { symbolKey, type Account as BrokerAccount, type Broker, type Order, type OrderRequest } from './types.js';

/**
 * Broker that trades through the SwapExecutor contract (contracts/src/SwapExecutor.sol).
 *
 * The Trader does not know it is talking to a blockchain: the same write-ahead
 * ledger, idempotent order ids, crash recovery and reconciliation apply.
 *
 *  - clientOrderId → orderId = keccak256(clientOrderId). The CONTRACT refuses a
 *    repeated orderId, so idempotency is enforced on-chain, not just in our code.
 *  - getOrder looks for the Swapped event with that orderId: after a crash the
 *    chain itself says whether the order executed.
 *  - Every swap is simulated first; a revert (slippage, cap, pause...) becomes a
 *    "rejected" order without spending gas or burning the orderId.
 *  - minAmountOut comes from a live quote minus `slippageBps`, and the contract
 *    rejects any swap that would pay less.
 *  - Position = base-token balance of the contract; cash = quote-token balance.
 *    Tokens sent to the contract by anyone else show up as a reconciliation halt.
 */

export const executorAbi = parseAbi([
  'function swap(bytes32 orderId, address tokenIn, address tokenOut, uint24 fee, uint256 amountIn, uint256 minAmountOut, uint256 deadline) returns (uint256)',
  'function executed(bytes32 orderId) view returns (bool)',
  'function operator() view returns (address)',
  'event Swapped(bytes32 indexed orderId, address indexed tokenIn, address indexed tokenOut, uint24 fee, uint256 amountIn, uint256 amountOut, uint256 minAmountOut)',
  'error NotOperator()',
  'error IsPaused()',
  'error Expired()',
  'error TokenNotAllowed(address token)',
  'error AmountTooLarge(uint256 amountIn, uint256 cap)',
  'error ZeroMinOut()',
  'error ZeroAmount()',
  'error SameToken()',
  'error InsufficientOutput(uint256 received, uint256 minAmountOut)',
  'error DuplicateOrder(bytes32 orderId)',
  'error Reentrancy()',
  'error TokenCallFailed(address token)',
]);

export const erc20Abi = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
]);

export const quoterV2Abi = parseAbi([
  'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
]);

/** Chains this project may send transactions to: local Anvil and the Sepolia testnet. Never mainnet. */
export const ALLOWED_CHAIN_IDS = new Set([31337, 11155111]);

export interface Token {
  address: Address;
  decimals: number;
}

/** Expected output of a swap, used to set the minimum the contract must receive. */
export type Quote = (tokenIn: Address, tokenOut: Address, fee: number, amountIn: bigint) => Promise<bigint>;

/** Quote from Uniswap's QuoterV2 (simulated call, nothing is sent). */
export function uniswapQuoter(client: PublicClient, quoter: Address): Quote {
  return async (tokenIn, tokenOut, fee, amountIn) => {
    const { result } = await client.simulateContract({
      address: quoter,
      abi: quoterV2Abi,
      functionName: 'quoteExactInputSingle',
      args: [{ tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: 0n }],
    });
    return result[0];
  };
}

export interface OnchainBrokerOptions {
  publicClient: PublicClient;
  /** Signs as the contract's OPERATOR (the bot's hot key), never the owner. */
  walletClient: WalletClient<Transport, Chain, Account>;
  executor: Address;
  /** Trading pair as the Trader knows it, e.g. "WETH/USDC" (base/quote). */
  symbol: string;
  base: Token;
  quote: Token;
  /** Uniswap V3 pool fee tier, e.g. 500 = 0.05%. */
  fee: number;
  quoteFn: Quote;
  /** Max accepted shortfall vs the quote, in basis points. */
  slippageBps: number;
  /** Seconds a transaction stays valid. */
  deadlineSec?: number;
  /** Block the executor was deployed at, where event searches start. */
  fromBlock: bigint;
}

export const orderIdOf = (clientOrderId: string): Hex => keccak256(toHex(clientOrderId));

/** Number → token units, rounded DOWN so we never ask for more than we hold. */
function toUnits(amount: number, decimals: number): bigint {
  const [i = '0', f = ''] = amount.toFixed(Math.min(decimals, 20)).split('.');
  return parseUnits(`${i}.${f.slice(0, decimals)}`, decimals);
}

export function revertReason(err: unknown): string {
  if (err instanceof BaseError) {
    const revert = err.walk((e) => e instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError) {
      const name = revert.data?.errorName;
      if (name === 'Error') return String(revert.data?.args?.[0]);
      if (name) return `${name}(${(revert.data?.args ?? []).map(String).join(', ')})`;
      return revert.reason ?? revert.shortMessage;
    }
    return err.shortMessage;
  }
  return String(err);
}

export class OnchainBroker implements Broker {
  readonly name = 'onchain';
  /** Orders rejected in simulation: never on-chain, remembered for getOrder. */
  private readonly rejected = new Map<string, Order>();
  private checkedChain = false;

  constructor(private readonly o: OnchainBrokerOptions) {}

  private async ensureChain(): Promise<void> {
    if (this.checkedChain) return;
    const id = await this.o.publicClient.getChainId();
    if (!ALLOWED_CHAIN_IDS.has(id)) throw new Error(`Refusing to trade on chain ${id}: only Anvil (31337) and Sepolia (11155111) are allowed.`);
    this.checkedChain = true;
  }

  async submitOrder(req: OrderRequest): Promise<Order> {
    await this.ensureChain();
    const existing = await this.getOrder(req.clientOrderId);
    if (existing) return existing; // retry of an order that already executed

    const now = Date.now();
    const reject = (reason: string): Order => {
      const order: Order = { clientOrderId: req.clientOrderId, brokerOrderId: '', symbol: this.o.symbol, side: req.side, status: 'rejected', filledQty: 0, avgPrice: 0, fee: 0, submittedAt: now, rejectReason: reason };
      this.rejected.set(req.clientOrderId, order);
      return order;
    };
    if (symbolKey(req.symbol) !== symbolKey(this.o.symbol)) return reject(`unknown symbol ${req.symbol}`);

    const { base, quote, fee } = this.o;
    const buying = req.side === 'buy';
    const tokenIn = buying ? quote : base;
    const tokenOut = buying ? base : quote;
    let amountIn: bigint;
    if (buying) {
      if (!(req.notional && req.notional > 0)) return reject('buy needs a positive notional');
      amountIn = toUnits(req.notional, quote.decimals);
    } else {
      if (!(req.qty && req.qty > 0)) return reject('sell needs a positive qty');
      // Float rounding must never make us sell more than the contract holds.
      const held = await this.balance(base);
      amountIn = toUnits(req.qty, base.decimals);
      if (amountIn > held) amountIn = held;
    }
    if (amountIn === 0n) return reject('amount rounds to zero');

    const expected = await this.o.quoteFn(tokenIn.address, tokenOut.address, fee, amountIn);
    const minOut = (expected * BigInt(10_000 - this.o.slippageBps)) / 10_000n;
    const block = await this.o.publicClient.getBlock();
    const deadline = block.timestamp + BigInt(this.o.deadlineSec ?? 120);
    const orderId = orderIdOf(req.clientOrderId);

    let request;
    try {
      ({ request } = await this.o.publicClient.simulateContract({
        account: this.o.walletClient.account,
        address: this.o.executor,
        abi: executorAbi,
        functionName: 'swap',
        args: [orderId, tokenIn.address, tokenOut.address, fee, amountIn, minOut === 0n ? 1n : minOut, deadline],
      }));
    } catch (err) {
      return reject(`simulation reverted: ${revertReason(err)}`);
    }
    const hash = await this.o.walletClient.writeContract(request);
    const receipt = await this.o.publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') return reject(`transaction ${hash} reverted`);
    const order = await this.getOrder(req.clientOrderId);
    if (!order) throw new Error(`swap ${hash} succeeded but no Swapped event was found`);
    return order;
  }

  async getOrder(clientOrderId: string): Promise<Order | undefined> {
    const logs = await this.o.publicClient.getContractEvents({
      address: this.o.executor,
      abi: executorAbi,
      eventName: 'Swapped',
      args: { orderId: orderIdOf(clientOrderId) },
      fromBlock: this.o.fromBlock,
      strict: true,
    });
    const log = logs[0];
    if (!log) return this.rejected.get(clientOrderId);
    const { tokenIn, amountIn, amountOut } = log.args;
    const buying = tokenIn.toLowerCase() === this.o.quote.address.toLowerCase();
    const baseAmt = Number(formatUnits(buying ? amountOut : amountIn, this.o.base.decimals));
    const quoteAmt = Number(formatUnits(buying ? amountIn : amountOut, this.o.quote.decimals));
    const block = await this.o.publicClient.getBlock({ blockHash: log.blockHash });
    const t = Number(block.timestamp) * 1000;
    return {
      clientOrderId,
      brokerOrderId: log.transactionHash,
      symbol: this.o.symbol,
      side: buying ? 'buy' : 'sell',
      status: 'filled',
      filledQty: baseAmt,
      avgPrice: baseAmt > 0 ? quoteAmt / baseAmt : 0,
      fee: 0, // the pool fee is already inside the execution price
      submittedAt: t,
      filledAt: t,
    };
  }

  private balance(token: Token): Promise<bigint> {
    return this.o.publicClient.readContract({ address: token.address, abi: erc20Abi, functionName: 'balanceOf', args: [this.o.executor] });
  }

  async getAccount(): Promise<BrokerAccount> {
    const [b, q] = await Promise.all([this.balance(this.o.base), this.balance(this.o.quote)]);
    const qty = Number(formatUnits(b, this.o.base.decimals));
    return { cash: Number(formatUnits(q, this.o.quote.decimals)), positions: qty > 0 ? { [symbolKey(this.o.symbol)]: qty } : {} };
  }
}
