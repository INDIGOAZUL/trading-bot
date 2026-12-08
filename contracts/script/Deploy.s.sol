// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {SwapExecutor, ISwapRouter02} from "../src/SwapExecutor.sol";

/// Deploys SwapExecutor to Sepolia with small, testnet-sized limits.
///
/// The OWNER signs from an encrypted Foundry keystore (never a plain key in a file);
/// the BOT address is public and comes from the environment:
///   SEPOLIA_BOT_ADDRESS=0x... forge script script/Deploy.s.sol \
///     --rpc-url sepolia --account sepolia-owner --broadcast
contract Deploy is Script {
    address constant ROUTER = 0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E; // SwapRouter02 (Sepolia)
    address constant WETH = 0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14;
    address constant USDC = 0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238;

    function run() external returns (SwapExecutor ex) {
        require(block.chainid == 11155111, "Deploy: Sepolia only");
        address bot = vm.envAddress("SEPOLIA_BOT_ADDRESS");

        vm.startBroadcast();
        ex = new SwapExecutor(msg.sender, bot, ISwapRouter02(ROUTER));
        ex.configureToken(USDC, true, 20e6); // at most 20 test USDC per swap
        ex.configureToken(WETH, true, 0.01 ether); // at most 0.01 test WETH per swap
        vm.stopBroadcast();

        console.log("SwapExecutor:", address(ex));
        console.log("owner:", msg.sender);
        console.log("bot:", bot);
    }
}
