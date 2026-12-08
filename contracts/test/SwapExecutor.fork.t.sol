// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {SwapExecutor, ISwapRouter02, IERC20} from "../src/SwapExecutor.sol";

interface IQuoterV2 {
    struct QuoteExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint24 fee;
        uint160 sqrtPriceLimitX96;
    }

    function quoteExactInputSingle(QuoteExactInputSingleParams memory params)
        external
        returns (uint256 amountOut, uint160, uint32, uint256);
}

/// Runs against a local fork of Ethereum mainnet: real WETH, real USDC, real
/// Uniswap V3 pool. Nothing is broadcast. Skipped unless ETH_RPC_URL is set.
///   ETH_RPC_URL=https://ethereum-rpc.publicnode.com forge test --match-contract Fork
contract SwapExecutorForkTest is Test {
    address constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address constant USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address constant ROUTER = 0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45; // SwapRouter02
    address constant QUOTER = 0x61fFE014bA17989E743c5F6cB21bF9697530B21e; // QuoterV2
    uint24 constant FEE = 500; // 0.05% pool

    address owner = makeAddr("owner");
    address bot = makeAddr("bot");
    SwapExecutor ex;
    uint256 private idSeq;

    function nextId() internal returns (bytes32) {
        return bytes32(++idSeq);
    }

    function setUp() public {
        string memory rpc = vm.envOr("ETH_RPC_URL", string(""));
        if (bytes(rpc).length == 0) vm.skip(true);
        vm.createSelectFork(rpc);
        ex = new SwapExecutor(owner, bot, ISwapRouter02(ROUTER));
        vm.startPrank(owner);
        ex.configureToken(WETH, true, 5 ether);
        ex.configureToken(USDC, true, 0);
        vm.stopPrank();
        deal(WETH, address(ex), 10 ether);
    }

    function _quote(uint256 amountIn) internal returns (uint256 out) {
        (out,,,) = IQuoterV2(QUOTER)
            .quoteExactInputSingle(IQuoterV2.QuoteExactInputSingleParams(WETH, USDC, amountIn, FEE, 0));
    }

    function test_fork_realSwapWithHalfPercentSlippage() public {
        uint256 quoted = _quote(1 ether);
        uint256 minOut = (quoted * 9950) / 10000;
        vm.prank(bot);
        uint256 got = ex.swap(nextId(), WETH, USDC, FEE, 1 ether, minOut, block.timestamp + 60);
        emit log_named_decimal_uint("quoted USDC for 1 WETH", quoted, 6);
        emit log_named_decimal_uint("received USDC        ", got, 6);
        assertGe(got, minOut);
        assertEq(IERC20(USDC).balanceOf(address(ex)), got);
        assertEq(IERC20(WETH).balanceOf(address(ex)), 9 ether);
    }

    function test_fork_unrealisticMinOutReverts() public {
        uint256 quoted = _quote(1 ether);
        vm.prank(bot);
        vm.expectRevert(); // the pool cannot pay 10% more than the quote
        ex.swap(nextId(), WETH, USDC, FEE, 1 ether, (quoted * 110) / 100, block.timestamp + 60);
        assertEq(IERC20(WETH).balanceOf(address(ex)), 10 ether, "nothing moved");
    }

    function test_fork_usdcCannotBeSold() public {
        deal(USDC, address(ex), 1_000e6);
        vm.prank(bot);
        vm.expectRevert(abi.encodeWithSelector(SwapExecutor.AmountTooLarge.selector, 1_000e6, 0));
        ex.swap(nextId(), USDC, WETH, FEE, 1_000e6, 1, block.timestamp + 60);
    }
}
