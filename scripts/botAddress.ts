// npm run -s sepolia:bot-address
// Prints ONLY the public address derived from SEPOLIA_BOT_KEY in .env (never the key),
// so the deploy uses exactly the bot that will sign the swaps.
import { existsSync } from 'node:fs';
import { privateKeyToAccount } from 'viem/accounts';

if (existsSync('.env')) process.loadEnvFile('.env');
const key = process.env['SEPOLIA_BOT_KEY'];
if (!key) {
  console.error('SEPOLIA_BOT_KEY is not set in .env');
  process.exit(1);
}
console.log(privateKeyToAccount(key as `0x${string}`).address);
