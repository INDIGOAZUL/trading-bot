import { existsSync, readFileSync } from 'node:fs';
import type { Abi, Hex } from 'viem';

/** Compiled contract from Foundry's output (run `forge build` in contracts/ first). */
export function loadArtifact(file: string, name = file): { abi: Abi; bytecode: Hex } {
  const path = new URL(`../../contracts/out/${file}.sol/${name}.json`, import.meta.url);
  if (!existsSync(path)) throw new Error(`Missing ${path.pathname}: run "cd contracts && forge build" first.`);
  const json = JSON.parse(readFileSync(path, 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
  return { abi: json.abi, bytecode: json.bytecode.object };
}
