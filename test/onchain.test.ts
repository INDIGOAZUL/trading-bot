import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPublicClient, createWalletClient, http, parseAbi, type Address } from 'viem';
import { foundry } from 'viem/chains';
import { anvilAccount, anvilBinary, startAnvil } from '../src/chain/anvil.js';
import { loadArtifact } from '../src/chain/artifacts.js';
import { executorAbi, OnchainBroker, orderIdOf } from '../src/broker/onchain.js';
import { MemoryLedger } from '../src/trader/ledger.js';
import { Trader } from '../src/trader/trader.js';
import type { Signal, Strategy } from '../src/types.js';
import { candlesFromCloses } from './helpers.js';
import { existsSync } from 'node:fs';

/**
 * Integration test against a real EVM (a throwaway Anvil chain): real contract,
 * real transactions, real events. Mock tokens and a mock router stand in for
 * Uniswap so it runs offline in CI. Skipped if Foundry is not installed.
 */
const haveFoundry = anvilBinary() !== undefined && existsSync(new URL('../contracts/out/SwapExecutor.sol/SwapExecutor.json', import.meta.url));

const mockAbi = parseAbi([
  'function mint(address to, uint256 amount)',
  'function balanceOf(address) view returns (uint256)',
  'function rate() view returns (uint256)',
  'function setRate(uint256 r)',
]);
const ownerAbi = parseAbi(['function configureToken(address token, bool isAllowed, uint256 cap)', 'function pause()', 'function unpause()']);

describe.skipIf(!haveFoundry)('OnchainBroker on a local EVM', () => {
  let stop = () => {};
  const owner = anvilAccount(0);
  const bot = anvilAccount(1);
  let pub: ReturnType<typeof createPublicClient>;
  let ownerW: ReturnType<typeof createWalletClient>;
  let botW: ReturnType<typeof createWalletClient<ReturnType<typeof http>, typeof foundry, typeof bot>>;
  let usdc: Address, weth: Address, router: Address, executor: Address;
  let fromBlock: bigint;

  async function deploy(file: string, name: string, args: unknown[] = []): Promise<Address> {
    const { abi, bytecode } = loadArtifact(file, name);
    const hash = await ownerW.deployContract({ abi, bytecode, args, account: owner, chain: foundry });
    const r = await pub.waitForTransactionReceipt({ hash });
    return r.contractAddress!;
  }
  async function ownerTx(address: Address, abi: typeof ownerAbi | typeof mockAbi, functionName: string, args: unknown[] = []) {
    const hash = await ownerW.writeContract({ address, abi, functionName, args, account: owner, chain: foundry } as never);
    await pub.waitForTransactionReceipt({ hash });
  }

  beforeAll(async () => {
    const anvil = await startAnvil(18545 + Math.floor(Math.random() * 1000));
    stop = anvil.stop;
    pub = createPublicClient({ chain: foundry, transport: http(anvil.url) });
    ownerW = createWalletClient({ chain: foundry, transport: http(anvil.url) });
    botW = createWalletClient({ account: bot, chain: foundry, transport: http(anvil.url) });
    fromBlock = await pub.getBlockNumber();
    usdc = await deploy('Mocks', 'MockToken');
    weth = await deploy('Mocks', 'MockToken');
    router = await deploy('Mocks', 'MockRouter');
    executor = await deploy('SwapExecutor', 'SwapExecutor', [owner.address, bot.address, router]);
    await ownerTx(executor, ownerAbi, 'configureToken', [usdc, true, 1_000_000_000n]); // cap 1,000 USDC
    await ownerTx(executor, ownerAbi, 'configureToken', [weth, true, 10n ** 24n]);
    await ownerTx(usdc, mockAbi, 'mint', [executor, 1_000_000_000n]); // 1,000 USDC (6 decimals)
  }, 60_000);
  afterAll(() => stop());

  function makeBroker(slippageBps = 50) {
    return new OnchainBroker({
      publicClient: pub as never,
      walletClient: botW as never,
      executor,
      symbol: 'WETH/USDC',
      base: { address: weth, decimals: 18 },
      quote: { address: usdc, decimals: 6 },
      fee: 500,
      // The mock router pays amountIn * rate / 1e18, in raw units.
      quoteFn: async (_i, _o, _f, amountIn) => (amountIn * (await pub.readContract({ address: router, abi: mockAbi, functionName: 'rate' }))) / 10n ** 18n,
      slippageBps,
      fromBlock,
    });
  }
  function manual(): Strategy & { next: Signal } {
    const s = { name: 'manual', warmup: 1, next: 'hold' as Signal, onCandle: () => s.next };
    return s;
  }
  const candles = candlesFromCloses([100, 100, 100, 100, 100, 100]);
  const upTo = (i: number) => candles.slice(0, i + 1);

  it('the Trader buys and sells through the contract, and reconciles with on-chain balances', async () => {
    const broker = makeBroker();
    const ledger = new MemoryLedger();
    const strategy = manual();
    const trader = new Trader({ symbol: 'WETH/USDC', strategy, broker, ledger, notifier: { send: async () => {} }, positionFraction: 0.5, maxOrdersPerDay: 10, sleep: async () => {} });
    await trader.start();
    strategy.next = 'buy';
    await trader.onCandle(upTo(0)); // spends 500 USDC; mock rate 2 → 1000e6 raw units of WETH
    expect(trader.halted).toBeNull();
    const acct = await broker.getAccount();
    expect(acct.cash).toBeCloseTo(500);
    expect(trader.position).toBeCloseTo(acct.positions['WETHUSDC']!);
    expect(await trader.reconcile()).toBe(true);

    // Restart from the same ledger: no duplicate order, position recovered.
    const t2 = new Trader({ symbol: 'WETH/USDC', strategy, broker: makeBroker(), ledger, notifier: { send: async () => {} }, positionFraction: 0.5, maxOrdersPerDay: 10, sleep: async () => {} });
    await t2.start();
    strategy.next = 'hold';
    await t2.onCandle(upTo(0));
    expect(ledger.events().filter((e) => e.type === 'order_submitted')).toHaveLength(1);
    expect(t2.halted).toBeNull();

    strategy.next = 'sell';
    await t2.onCandle(upTo(1));
    expect(t2.position).toBe(0);
    expect((await broker.getAccount()).positions).toEqual({});
    expect(await t2.reconcile()).toBe(true);
  }, 60_000);

  it('a retried order returns the executed one, and the contract itself refuses a replay', async () => {
    const broker = makeBroker();
    const req = { clientOrderId: 'test:WETH/USDC:1:buy', symbol: 'WETH/USDC', side: 'buy' as const, notional: 10 };
    const first = await broker.submitOrder(req);
    const again = await broker.submitOrder(req); // e.g. after a lost reply
    expect(again.brokerOrderId).toBe(first.brokerOrderId);
    expect(await pub.readContract({ address: executor, abi: parseAbi(['function executed(bytes32) view returns (bool)']), functionName: 'executed', args: [orderIdOf(req.clientOrderId)] })).toBe(true);

    // Even bypassing our code, the chain rejects the same orderId.
    await expect(
      pub.simulateContract({ account: bot, address: executor, abi: executorAbi, functionName: 'swap', args: [orderIdOf(req.clientOrderId), usdc, weth, 500, 1_000_000n, 1n, 2n ** 64n] }),
    ).rejects.toThrow(/DuplicateOrder/);
    const fresh = makeBroker(); // new process: knows nothing in memory
    expect((await fresh.getOrder(req.clientOrderId))?.status).toBe('filled');
  }, 60_000);

  it('bad price and pause become rejected orders without sending a transaction', async () => {
    const broker = makeBroker(0);
    const before = await pub.getTransactionCount({ address: bot.address });
    await ownerTx(executor, ownerAbi, 'pause');
    const paused = await broker.submitOrder({ clientOrderId: 'test:p', symbol: 'WETH/USDC', side: 'buy', notional: 10 });
    expect(paused.status).toBe('rejected');
    expect(paused.rejectReason).toMatch(/IsPaused/);
    await ownerTx(executor, ownerAbi, 'unpause');

    const tooBig = await broker.submitOrder({ clientOrderId: 'test:big', symbol: 'WETH/USDC', side: 'buy', notional: 1_001 });
    expect(tooBig.rejectReason).toMatch(/AmountTooLarge|transfer/);
    expect(await pub.getTransactionCount({ address: bot.address })).toBe(before); // no gas spent
    expect(await broker.getOrder('test:p')).toMatchObject({ status: 'rejected' });
  }, 60_000);

  it('refuses mainnet', async () => {
    const mainnetLike = new OnchainBroker({ publicClient: { getChainId: async () => 1 } } as never);
    await expect(mainnetLike.submitOrder({ clientOrderId: 'x', symbol: 'WETH/USDC', side: 'buy', notional: 1 })).rejects.toThrow(/chain 1/);
  });
});
