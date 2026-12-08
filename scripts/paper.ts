// npm run paper -- --symbol=BTCUSDT --interval=1m --strategy=sma-cross:5:20 --cash=10000
// Live paper trading: real Binance prices, simulated local account, real ledger.
// Optional alerts: put TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env (never committed).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { Candle } from '../src/types.js';
import { fetchKlines, intervalMs } from '../src/data/binance.js';
import { KlineStream } from '../src/live/klineStream.js';
import { makeStrategy } from '../src/strategies/index.js';
import { PaperBroker } from '../src/broker/paperBroker.js';
import { FileLedger } from '../src/trader/ledger.js';
import { Trader } from '../src/trader/trader.js';
import { notifierFromEnv } from '../src/notify/notifier.js';
import { parseArgs } from './args.js';

if (existsSync('.env')) process.loadEnvFile('.env');
const a = parseArgs();
const symbol = (a['symbol'] ?? 'BTCUSDT').toUpperCase();
const interval = a['interval'] ?? '1m';
const strategy = makeStrategy(a['strategy'] ?? 'sma-cross:5:20');
const tag = `${symbol}-${interval}-${strategy.name}`;
const stateFile = `data/paper-${tag}.json`;
const ledgerFile = `data/ledger-${tag}.jsonl`;

const history: Candle[] = await fetchKlines(symbol, interval, Date.now() - (strategy.warmup + 5) * intervalMs(interval));
let lastPrice = history[history.length - 1]?.close;

const broker = new PaperBroker({
  initialCash: Number(a['cash'] ?? 10_000),
  feeRate: Number(a['fee'] ?? 0.001),
  slippageBps: Number(a['slippage'] ?? 5),
  priceOf: (s) => (s === symbol ? lastPrice : undefined),
});
if (existsSync(stateFile)) broker.restore(JSON.parse(readFileSync(stateFile, 'utf8')));
const saveBroker = () => writeFileSync(stateFile, JSON.stringify(broker.snapshot()));

const notifier = notifierFromEnv();
const trader = new Trader({
  symbol,
  strategy,
  broker,
  ledger: new FileLedger(ledgerFile),
  notifier,
  positionFraction: Number(a['fraction'] ?? 1),
  maxOrdersPerDay: Number(a['max-orders'] ?? 20),
});
await trader.start();
const acct = await broker.getAccount();
console.log(`${strategy.name} on ${symbol} ${interval} · cash ${acct.cash.toFixed(2)} · position ${trader.position} · ledger ${ledgerFile}`);
if (trader.halted) console.log(`HALTED: ${trader.halted} (inspect the ledger, then delete the files to reset)`);
await notifier.send(`▶️ paper bot started: ${strategy.name} on ${symbol} ${interval}`);

const stream = new KlineStream({
  symbol,
  interval,
  onStatus: (s) => console.log(s),
  onClosedCandle: (c) => {
    history.push(c);
    if (history.length > 5_000) history.shift();
    lastPrice = c.close;
    trader
      .onCandle(history)
      .then(async () => {
        saveBroker();
        const { cash, positions } = await broker.getAccount();
        const equity = cash + (positions[symbol] ?? 0) * c.close;
        console.log(`${new Date(c.closeTime).toISOString()} close=${c.close} equity=${equity.toFixed(2)}${trader.halted ? ' HALTED' : ''}`);
      })
      .catch((err: unknown) => console.error('trader error:', err));
  },
});
stream.seed(history[history.length - 1]);
stream.start();
process.on('SIGINT', () => {
  stream.stop();
  saveBroker();
  process.exit(0);
});
