import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { homedir } from 'node:os';
import { mnemonicToAccount } from 'viem/accounts';

/**
 * Anvil's built-in development mnemonic. Its keys are PUBLIC knowledge and only
 * meaningful on a local test chain: never send real funds to these addresses.
 */
export const ANVIL_MNEMONIC = 'test test test test test test test test test test test junk';
export const anvilAccount = (index: number) => mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: index });

export function anvilBinary(): string | undefined {
  for (const bin of ['anvil', `${homedir()}/.foundry/bin/anvil`]) {
    if (spawnSync(bin, ['--version']).status === 0) return bin;
  }
  return undefined;
}

/** Start a throwaway local chain. Returns its URL and a stop function. */
export async function startAnvil(port: number, extraArgs: string[] = []): Promise<{ url: string; stop: () => void; proc: ChildProcess }> {
  const bin = anvilBinary();
  if (!bin) throw new Error('anvil not found: install Foundry');
  const proc = spawn(bin, ['--port', String(port), '--silent', ...extraArgs], { stdio: 'ignore' });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' });
      if (r.ok) return { url, proc, stop: () => proc.kill() };
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  proc.kill();
  throw new Error('anvil did not start');
}
