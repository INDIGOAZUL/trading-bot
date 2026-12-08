// npm run sepolia:verify
// Publishes the contract's source on Etherscan (Sepolia) so anyone can read it.
// ETHERSCAN_API_KEY is read from .env inside this process and handed to forge
// through the environment, never as a command-line argument and never printed.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { encodeAbiParameters, type Address } from 'viem';
import { sepoliaDeployment } from '../src/chain/deployment.js';

if (existsSync('.env')) process.loadEnvFile('.env');
if (!process.env['ETHERSCAN_API_KEY']) {
  console.error('ETHERSCAN_API_KEY is not set in .env (create one free at etherscan.io → API Keys).');
  process.exit(1);
}
const d = sepoliaDeployment();
const run = JSON.parse(readFileSync('contracts/broadcast/Deploy.s.sol/11155111/run-latest.json', 'utf8')) as {
  transactions: Array<{ transactionType: string; contractName: string | null; arguments: string[] | null }>;
};
const create = run.transactions.find((t) => t.transactionType === 'CREATE' && t.contractName === 'SwapExecutor');
const [owner, operator, router] = (create?.arguments ?? []) as Address[];
if (!owner || !operator || !router) throw new Error('constructor arguments not found in the deploy record');
const args = encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'address' }], [owner, operator, router]);

console.log(`Verifying SwapExecutor ${d.executor} (owner ${owner}, operator ${operator}, router ${router})`);
const forge = existsSync(`${homedir()}/.foundry/bin/forge`) ? `${homedir()}/.foundry/bin/forge` : 'forge';
const r = spawnSync(
  forge,
  ['verify-contract', d.executor, 'src/SwapExecutor.sol:SwapExecutor', '--chain', 'sepolia', '--constructor-args', args, '--watch'],
  { cwd: 'contracts', stdio: 'inherit', env: process.env },
);
process.exit(r.status ?? 1);
