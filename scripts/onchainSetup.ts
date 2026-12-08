// npm run onchain:setup
// Needs a local Anvil fork of Ethereum running in another terminal:
//   anvil --fork-url https://ethereum-rpc.publicnode.com
// Deploys SwapExecutor (owner = Anvil account 0, bot/operator = account 1), allows
// WETH and USDC, and funds the contract with USDC bought on the real Uniswap pool
// inside the fork. Nothing touches the real network. Writes data/onchain-deploy.json.
import { writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createPublicClient, createWalletClient, http, parseAbi, parseEther, type Address } from 'viem';
import { foundry } from 'viem/chains';
import { anvilAccount } from '../src/chain/anvil.js';
import { loadArtifact } from '../src/chain/artifacts.js';
import { parseArgs } from './args.js';
import { MAINNET } from '../src/chain/addresses.js';

const a = parseArgs();
const url = a['rpc'] ?? 'http://127.0.0.1:8545';
const pub = createPublicClient({ chain: foundry, transport: http(url) });
const chainId = await pub.getChainId();
if (chainId !== 31337) throw new Error(`onchain:setup only runs on a local Anvil chain (31337), got ${chainId}`);
const owner = anvilAccount(0);
const bot = anvilAccount(1);
const w = createWalletClient({ account: owner, chain: foundry, transport: http(url) });
const send = async (hash: `0x${string}`) => pub.waitForTransactionReceipt({ hash });

const { abi, bytecode } = loadArtifact('SwapExecutor');
const fromBlock = await pub.getBlockNumber();
const deployed = await send(await w.deployContract({ abi, bytecode, args: [owner.address, bot.address, MAINNET.router] }));
const executor = deployed.contractAddress as Address;

const exAbi = parseAbi(['function configureToken(address token, bool isAllowed, uint256 cap)']);
const cash = BigInt(Math.round(Number(a['cash'] ?? 10_000))) * 1_000_000n; // USDC, 6 decimals
await send(await w.writeContract({ address: executor, abi: exAbi, functionName: 'configureToken', args: [MAINNET.usdc, true, cash] }));
await send(await w.writeContract({ address: executor, abi: exAbi, functionName: 'configureToken', args: [MAINNET.weth, true, parseEther('1000')] }));

// Owner gets USDC the honest way inside the fork: wrap ETH, swap on the real pool.
const wethAbi = parseAbi(['function deposit() payable', 'function approve(address,uint256) returns (bool)']);
const routerAbi = parseAbi(['function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96)) payable returns (uint256)']);
const usdcAbi = parseAbi(['function balanceOf(address) view returns (uint256)', 'function transfer(address,uint256) returns (bool)']);
const ethIn = parseEther(a['eth'] ?? '10');
await send(await w.writeContract({ address: MAINNET.weth, abi: wethAbi, functionName: 'deposit', value: ethIn }));
await send(await w.writeContract({ address: MAINNET.weth, abi: wethAbi, functionName: 'approve', args: [MAINNET.router, ethIn] }));
await send(await w.writeContract({ address: MAINNET.router, abi: routerAbi, functionName: 'exactInputSingle', args: [{ tokenIn: MAINNET.weth, tokenOut: MAINNET.usdc, fee: 500, recipient: owner.address, amountIn: ethIn, amountOutMinimum: 1n, sqrtPriceLimitX96: 0n }] }));
const got = await pub.readContract({ address: MAINNET.usdc, abi: usdcAbi, functionName: 'balanceOf', args: [owner.address] });
const fund = got < cash ? got : cash;
await send(await w.writeContract({ address: MAINNET.usdc, abi: usdcAbi, functionName: 'transfer', args: [executor, fund] }));

// A fresh fork redeploys to the SAME address (same deployer, same nonce), so the
// address cannot identify a deployment. Each setup gets its own id, and the bot
// keeps a separate ledger per deployment: an old ledger can never be matched
// against a new, empty contract.
const deploymentId = randomUUID().slice(0, 8);
const out = { deploymentId, chainId, rpc: url, executor, fromBlock: fromBlock.toString(), owner: owner.address, operator: bot.address };
writeFileSync('data/onchain-deploy.json', JSON.stringify(out, null, 2));
console.log(`SwapExecutor ${executor} on local fork · funded with ${(Number(fund) / 1e6).toFixed(2)} USDC · bot ${bot.address}`);
console.log(`Saved data/onchain-deploy.json (deployment ${deploymentId})`);
