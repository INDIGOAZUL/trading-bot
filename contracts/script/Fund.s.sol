// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";

interface IWETH {
    function deposit() external payable;
    function approve(address, uint256) external returns (bool);
}

interface IERC20Like {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
}

interface IQuoterV2 {
    struct QuoteExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint24 fee;
        uint160 sqrtPriceLimitX96;
    }

    function quoteExactInputSingle(QuoteExactInputSingleParams memory)
        external
        returns (uint256 amountOut, uint160, uint32, uint256);
}

interface IRouter {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata) external payable returns (uint256);
}

/// Funds the deployed SwapExecutor with test USDC when the faucet is not available:
/// the OWNER wraps a little test ETH, swaps it on Uniswap (with a quoted minimum,
/// never "any price"), and sends the USDC to the contract.
///   SEPOLIA_EXECUTOR=0x... forge script script/Fund.s.sol --rpc-url sepolia --account sepolia-owner --broadcast
contract Fund is Script {
    address constant ROUTER = 0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E;
    address constant QUOTER = 0xEd1f6473345F45b75F8179591dd5bA1888cf2FB3;
    address constant WETH = 0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14;
    address constant USDC = 0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238;
    uint24 constant FEE = 500;

    function run() external {
        require(block.chainid == 11155111, "Fund: Sepolia only");
        address executor = vm.envAddress("SEPOLIA_EXECUTOR");
        require(executor.code.length > 0, "Fund: SEPOLIA_EXECUTOR is not a contract");
        uint256 ethIn = vm.envOr("FUND_ETH_WEI", uint256(0.002 ether));

        // Quote BEFORE broadcasting: this call is only simulated, never sent.
        (uint256 quoted,,,) =
            IQuoterV2(QUOTER).quoteExactInputSingle(IQuoterV2.QuoteExactInputSingleParams(WETH, USDC, ethIn, FEE, 0));
        uint256 minOut = (quoted * 99) / 100; // at most 1% worse than the quote
        console.log("quoted USDC (6 decimals):", quoted);

        vm.startBroadcast();
        IWETH(WETH).deposit{value: ethIn}();
        IWETH(WETH).approve(ROUTER, ethIn);
        uint256 got = IRouter(ROUTER)
            .exactInputSingle(IRouter.ExactInputSingleParams(WETH, USDC, FEE, msg.sender, ethIn, minOut, 0));
        require(IERC20Like(USDC).transfer(executor, got), "Fund: transfer failed");
        vm.stopBroadcast();

        console.log("sent USDC (6 decimals) to executor:", got);
        console.log("executor USDC balance:", IERC20Like(USDC).balanceOf(executor));
    }
}
