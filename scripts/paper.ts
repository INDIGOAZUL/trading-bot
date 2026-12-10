// Local simulated account:
//   npm run paper -- --symbol=BTCUSDT --interval=1m --strategy=sma-cross:5:20 --cash=10000
// Alpaca PAPER account (signals from Binance BTCUSDT candles, orders on Alpaca BTC/USD):
//   npm run paper -- --broker=alpaca --symbol=BTCUSDT --trade-symbol=BTC/USD --interval=1m --strategy=sma-cross:5:20 --fraction=0.05
// Local Anvil fork through the SwapExecutor contract (run `npm run onchain:setup` first):
//   npm run paper -- --broker=onchain --symbol=ETHUSDT --trade-symbol=WETH/USDC --interval=1m --strategy=buy-and-hold --fraction=0.1
// Sepolia testnet through the contract you deployed with contracts/script/Deploy.s.sol
// (bot key in .env as SEPOLIA_BOT_KEY, never committed):
//   npm run paper -- --broker=onchain --network=sepolia --symbol=ETHUSDT --trade-symbol=WETH/USDC --interval=1m --strategy=buy-and-hold --fraction=0.5
// Brakes, checked on every price: --stop=0.1 (sell 10% below entry) --halt=0.25 (sell and stop 25% below the peak)
// Live paper trading: real prices, real ledger.
// Optional alerts: put TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env (never committed).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { Candle } from '../src/types.js';
import { fetchKlines, intervalMs } from '../src/data/binance.js';
import { KlineStream } from '../src/live/klineStream.js';
import { makeStrategy } from '../src/strategies/index.js';
import { PaperBroker } from '../src/broker/paperBroker.js';
import { AlpacaBroker, credentialsFromEnv } from '../src/broker/alpaca.js';
import type { Broker } from '../src/broker/types.js';
import { executorAbi, OnchainBroker, uniswapQuoter } from '../src/broker/onchain.js';
import { MAINNET, SEPOLIA } from '../src/chain/addresses.js';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import { sepoliaDeployment } from '../src/chain/deployment.js';
import { anvilAccount } from '../src/chain/anvil.js';
import { createPublicClient, createWalletClient, http, type Address } from 'viem';
import { foundry } from 'viem/chains';
import { FileLedger } from '../src/trader/ledger.js';
import { Trader } from '../src/trader/trader.js';
import { notifierFromEnv } from '../src/notify/notifier.js';
import { parseArgs } from './args.js';
import { riskFromArgs } from './riskArgs.js';

if (existsSync('.env')) process.loadEnvFile('.env');
const a = parseArgs();
const symbol = (a['symbol'] ?? 'BTCUSDT').toUpperCase();
const interval = a['interval'] ?? '1m';
const strategy = makeStrategy(a['strategy'] ?? 'sma-cross:5:20');
const brokerName = a['broker'] ?? 'local';
if (!['local', 'alpaca', 'onchain'].includes(brokerName)) throw new Error('--broker must be local, alpaca or onchain');
const tradeSymbol = a['trade-symbol'] ?? symbol; // symbol as the BROKER knows it (e.g. BTC/USD on Alpaca)
// On-chain ledgers belong to ONE deployment of the contract (see onchain:setup).
const deployment =
  brokerName !== 'onchain'
    ? ''
    : a['network'] === 'sepolia'
      ? `-sepolia-${sepoliaDeployment().id}`
      : existsSync('data/onchain-deploy.json')
        ? `-${(JSON.parse(readFileSync('data/onchain-deploy.json', 'utf8')) as { deploymentId?: string }).deploymentId ?? 'legacy'}`
        : '';
const tag = `${brokerName}${deployment}-${tradeSymbol.replace('/', '')}-${interval}-${strategy.name}`;
const stateFile = `data/paper-${tag}.json`;
const ledgerFile = `data/ledger-${tag}.jsonl`;

const history: Candle[] = await fetchKlines(symbol, interval, Date.now() - (strategy.warmup + 5) * intervalMs(interval));
let lastPrice = history[history.length - 1]?.close;

const local = new PaperBroker({
  initialCash: Number(a['cash'] ?? 10_000),
  feeRate: Number(a['fee'] ?? 0.001),
  slippageBps: Number(a['slippage'] ?? 5),
  priceOf: (s) => (s === tradeSymbol ? lastPrice : undefined),
});
if (brokerName === 'local' && existsSync(stateFile)) local.restore(JSON.parse(readFileSync(stateFile, 'utf8')));
const network = a['network'] ?? 'local';
if (network !== 'local' && network !== 'sepolia') throw new Error('--network must be local or sepolia');

async function onchainBroker(): Promise<Broker> {
  if (network === 'sepolia') {
    const d = sepoliaDeployment();
    const key = process.env['SEPOLIA_BOT_KEY'];
    if (!key) throw new Error('SEPOLIA_BOT_KEY (the BOT wallet, never the owner) must be set in .env');
    const rpc = process.env['SEPOLIA_RPC_URL'] ?? 'https://ethereum-sepolia-rpc.publicnode.com';
    const publicClient = createPublicClient({ chain: sepolia, transport: http(rpc) });
    if ((await publicClient.getChainId()) !== sepolia.id) throw new Error('RPC is not Sepolia');
    const account = privateKeyToAccount(key as `0x${string}`);
    const operator = await publicClient.readContract({ address: d.executor, abi: executorAbi, functionName: 'operator' });
    if (operator.toLowerCase() !== account.address.toLowerCase()) throw new Error(`SEPOLIA_BOT_KEY is ${account.address}, but the contract's operator is ${operator}`);
    return new OnchainBroker({
      publicClient: publicClient as never,
      walletClient: createWalletClient({ account, chain: sepolia, transport: http(rpc) }) as never,
      executor: d.executor,
      symbol: tradeSymbol,
      base: { address: SEPOLIA.weth, decimals: 18 },
      quote: { address: SEPOLIA.usdc, decimals: 6 },
      fee: 500,
      quoteFn: uniswapQuoter(publicClient as never, SEPOLIA.quoter),
      slippageBps: Number(a['max-slippage-bps'] ?? 100),
      fromBlock: d.fromBlock,
    });
  }
  if (!existsSync('data/onchain-deploy.json')) throw new Error('Run `npm run onchain:setup` first (with Anvil running).');
  const d = JSON.parse(readFileSync('data/onchain-deploy.json', 'utf8')) as { rpc: string; executor: Address; fromBlock: string };
  const publicClient = createPublicClient({ chain: foundry, transport: http(d.rpc) });
  return new OnchainBroker({
    publicClient,
    walletClient: createWalletClient({ account: anvilAccount(1), chain: foundry, transport: http(d.rpc) }),
    executor: d.executor,
    symbol: tradeSymbol,
    base: { address: MAINNET.weth, decimals: 18 },
    quote: { address: MAINNET.usdc, decimals: 6 },
    fee: 500,
    quoteFn: uniswapQuoter(publicClient, MAINNET.quoter),
    slippageBps: Number(a['max-slippage-bps'] ?? 50),
    fromBlock: BigInt(d.fromBlock),
  });
}
const broker: Broker = brokerName === 'alpaca' ? new AlpacaBroker(credentialsFromEnv()) : brokerName === 'onchain' ? await onchainBroker() : local;
const saveBroker = () => {
  if (brokerName === 'local') writeFileSync(stateFile, JSON.stringify(local.snapshot()));
};

const notifier = notifierFromEnv();
const { stopLossPct, maxDrawdownHalt } = riskFromArgs(a);
const brakes = { ...(stopLossPct !== undefined && { stopLossPct }), ...(maxDrawdownHalt !== undefined && { maxDrawdownHalt }) };
if (brokerName === 'onchain' && Object.keys(brakes).length) {
  throw new Error('--stop and --halt compare fills with live prices; a testnet or frozen fork pool has its own price, so they would fire at random');
}
const ledger = new FileLedger(ledgerFile);
const trader = new Trader({
  symbol: tradeSymbol,
  strategy,
  broker,
  ledger,
  ...brakes,
  notifier,
  positionFraction: Number(a['fraction'] ?? 1),
  maxOrdersPerDay: Number(a['max-orders'] ?? 20),
  // Alpaca takes crypto fees out of the asset: accept up to 0.5% shortfall as fees.
  feeTolerance: brokerName === 'alpaca' && tradeSymbol.includes('/') ? 0.005 : 0,
});
await trader.start();
if (a['resume'] === 'yes' && trader.halted) {
  await trader.resume('operator reviewed the halt and resumed (--resume=yes)');
  await trader.reconcile();
}
const acct = await broker.getAccount();
console.log(`${strategy.name} on ${tradeSymbol} via ${broker.name} (signals: ${symbol} ${interval}) · cash ${acct.cash.toFixed(2)} · position ${trader.position} · ledger ${ledgerFile}`);
console.log(`brakes: stop-loss ${stopLossPct ?? 'OFF'} · drawdown kill switch ${maxDrawdownHalt ?? 'OFF'}`);
if (trader.halted) console.log(`HALTED: ${trader.halted}\nInspect the ledger; if it is safe, restart with --resume=yes.`);
await notifier.send(`▶️ paper bot started: ${strategy.name} on ${tradeSymbol} via ${broker.name}`);

const stream = new KlineStream({
  symbol,
  interval,
  onStatus: (s) => console.log(s),
  onPrice: (p) => {
    lastPrice = p;
    const before = ledger.events().length;
    trader
      .onPrice(p)
      .catch((err: unknown) => console.error('brake error:', err))
      .finally(() => {
        if (ledger.events().length !== before) saveBroker();
      });
  },
  onClosedCandle: (c) => {
    history.push(c);
    if (history.length > 5_000) history.shift();
    lastPrice = c.close;
    trader
      .onCandle(history)
      .then(async () => {
        saveBroker();
        const { cash, positions } = await broker.getAccount();
        const equity = cash + (positions[tradeSymbol.replace('/', '').toUpperCase()] ?? 0) * c.close;
        console.log(`${new Date(c.closeTime).toISOString()} close=${c.close} equity=${equity.toFixed(2)}${trader.halted ? ' HALTED' : ''}`);
      })
      .catch((err: unknown) => console.error('trader error:', err));
  },
});
stream.seed(history[history.length - 1]);
stream.start();
setInterval(() => void trader.checkFeed(), 60_000);
process.on('SIGINT', () => {
  stream.stop();
  saveBroker();
  process.exit(0);
});
