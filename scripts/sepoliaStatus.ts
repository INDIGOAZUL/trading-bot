// npm run sepolia:status
// Read-only: shows the deployed contract, its balances and the bot's gas money.
// Never prints keys (it derives only the PUBLIC address of SEPOLIA_BOT_KEY).
import { existsSync } from 'node:fs';
import { createPublicClient, formatEther, formatUnits, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import { SEPOLIA } from '../src/chain/addresses.js';
import { sepoliaDeployment } from '../src/chain/deployment.js';
import { erc20Abi, executorAbi } from '../src/broker/onchain.js';

if (existsSync('.env')) process.loadEnvFile('.env');
const rpc = process.env['SEPOLIA_RPC_URL'] ?? 'https://ethereum-sepolia-rpc.publicnode.com';
const c = createPublicClient({ chain: sepolia, transport: http(rpc) });
const d = sepoliaDeployment();
const bal = (token: `0x${string}`) => c.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [d.executor] });
const [weth, usdc, operator] = await Promise.all([bal(SEPOLIA.weth), bal(SEPOLIA.usdc), c.readContract({ address: d.executor, abi: executorAbi, functionName: 'operator' })]);
console.log(`SwapExecutor ${d.executor} (deployed at block ${d.fromBlock})`);
console.log(`  https://sepolia.etherscan.io/address/${d.executor}`);
console.log(`  holds ${formatUnits(usdc, 6)} USDC and ${formatEther(weth)} WETH`);
console.log(`  operator (bot) ${operator}: ${formatEther(await c.getBalance({ address: operator }))} ETH for gas`);
const key = process.env['SEPOLIA_BOT_KEY'];
if (key) {
  const me = privateKeyToAccount(key as `0x${string}`).address;
  console.log(`  SEPOLIA_BOT_KEY in .env belongs to ${me}: ${me.toLowerCase() === operator.toLowerCase() ? 'matches the operator ✓' : 'DOES NOT match the operator ✗'}`);
}
