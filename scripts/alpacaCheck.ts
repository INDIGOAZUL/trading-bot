// npm run alpaca:check
// Verifies the keys in .env work against the PAPER account. Prints status only, never the keys.
import { existsSync } from 'node:fs';
import { AlpacaBroker, credentialsFromEnv } from '../src/broker/alpaca.js';

if (existsSync('.env')) process.loadEnvFile('.env');
const b = new AlpacaBroker(credentialsFromEnv());
const s = await b.status();
console.log(`Alpaca PAPER account: status=${s.status} currency=${s.currency} cash=${s.cash.toFixed(2)} buying_power=${s.buyingPower.toFixed(2)} crypto=${s.cryptoStatus ?? 'n/a'}`);
