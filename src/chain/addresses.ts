import type { Address } from 'viem';

/** Ethereum mainnet addresses, used ONLY inside a local Anvil fork. */
export const MAINNET = {
  weth: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
  usdc: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
  router: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45', // Uniswap V3 SwapRouter02
  quoter: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e', // Uniswap V3 QuoterV2
} as const satisfies Record<string, Address>;
