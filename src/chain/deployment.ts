import { existsSync, readFileSync } from 'node:fs';
import type { Address } from 'viem';

/**
 * Reads the Sepolia deployment from Foundry's broadcast record
 * (contracts/broadcast/Deploy.s.sol/11155111/run-latest.json), so the bot uses
 * exactly what was deployed, never an address typed by hand.
 */
export function sepoliaDeployment(): { executor: Address; fromBlock: bigint; id: string } {
  const path = new URL('../../contracts/broadcast/Deploy.s.sol/11155111/run-latest.json', import.meta.url);
  if (!existsSync(path)) throw new Error('No Sepolia deployment found: run the Deploy script first (see README).');
  const run = JSON.parse(readFileSync(path, 'utf8')) as {
    transactions: Array<{ transactionType: string; contractName: string | null; contractAddress: Address; hash: string }>;
    receipts: Array<{ transactionHash: string; blockNumber: string }>;
  };
  const tx = run.transactions.find((t) => t.transactionType === 'CREATE' && t.contractName === 'SwapExecutor');
  if (!tx) throw new Error('run-latest.json has no SwapExecutor deployment');
  const receipt = run.receipts.find((r) => r.transactionHash === tx.hash);
  if (!receipt) throw new Error('deployment receipt missing: the broadcast may not have completed');
  return { executor: tx.contractAddress, fromBlock: BigInt(receipt.blockNumber), id: tx.hash.slice(2, 10) };
}
