import type { Address } from 'viem';

/** Ethereum mainnet addresses, used ONLY inside a local Anvil fork. */
export const MAINNET = {
  weth: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
  usdc: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
  router: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45', // Uniswap V3 SwapRouter02
  quoter: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e', // Uniswap V3 QuoterV2
} as const satisfies Record<string, Address>;

/**
 * Sepolia testnet. Pool prices here are NOT market prices (thin test liquidity):
 * Sepolia proves execution and safety on a public chain, not trading results.
 */
export const SEPOLIA = {
  weth: '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14',
  usdc: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', // Circle test USDC (faucet.circle.com)
  router: '0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E', // Uniswap V3 SwapRouter02
  quoter: '0xEd1f6473345F45b75F8179591dd5bA1888cf2FB3', // Uniswap V3 QuoterV2
} as const satisfies Record<string, Address>;
