// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {SwapExecutor, ISwapRouter02} from "../src/SwapExecutor.sol";
import {MockToken, MockRouter} from "./mocks/Mocks.sol";

contract SwapExecutorTest is Test {
    address owner = makeAddr("owner");
    address bot = makeAddr("bot");
    address thief = makeAddr("thief");
    MockToken usdc;
    MockToken weth;
    MockRouter router;
    SwapExecutor ex;
    uint256 private idSeq;

    function nextId() internal returns (bytes32) {
        return bytes32(++idSeq);
    }

    function setUp() public {
        usdc = new MockToken();
        weth = new MockToken();
        router = new MockRouter();
        ex = new SwapExecutor(owner, bot, ISwapRouter02(address(router)));
        vm.startPrank(owner);
        ex.configureToken(address(usdc), true, 1_000e6);
        ex.configureToken(address(weth), true, 10e18);
        vm.stopPrank();
        usdc.mint(address(ex), 5_000e6);
    }

    function _swap(uint256 amountIn, uint256 minOut) internal returns (uint256) {
        vm.prank(bot);
        return ex.swap(nextId(), address(usdc), address(weth), 500, amountIn, minOut, block.timestamp);
    }

    function test_operatorSwapsWithinLimits() public {
        uint256 got = _swap(100e6, 200e6);
        assertEq(got, 200e6);
        assertEq(weth.balanceOf(address(ex)), 200e6);
        assertEq(usdc.balanceOf(address(ex)), 4_900e6);
        assertEq(usdc.allowance(address(ex), address(router)), 0, "no standing allowance");
    }

    function test_duplicateOrderIdRejected() public {
        bytes32 id = keccak256("sma-cross:WETH/USDC:1700000000000:buy");
        vm.prank(bot);
        ex.swap(id, address(usdc), address(weth), 500, 100e6, 1, block.timestamp);
        assertTrue(ex.executed(id));
        vm.prank(bot);
        vm.expectRevert(abi.encodeWithSelector(SwapExecutor.DuplicateOrder.selector, id));
        ex.swap(id, address(usdc), address(weth), 500, 100e6, 1, block.timestamp);
        assertEq(usdc.balanceOf(address(ex)), 4_900e6, "second attempt moved nothing");
    }

    function test_failedSwapDoesNotBurnOrderId() public {
        bytes32 id = keccak256("retry-me");
        router.setRate(1e18);
        vm.prank(bot);
        vm.expectRevert(bytes("Too little received"));
        ex.swap(id, address(usdc), address(weth), 500, 100e6, 150e6, block.timestamp);
        assertFalse(ex.executed(id), "revert rolls back the mark");
    }

    function test_onlyOperatorCanSwap() public {
        vm.prank(thief);
        vm.expectRevert(SwapExecutor.NotOperator.selector);
        ex.swap(nextId(), address(usdc), address(weth), 500, 1e6, 1, block.timestamp);
    }

    function test_operatorCannotWithdraw() public {
        vm.prank(bot);
        vm.expectRevert(SwapExecutor.NotOwner.selector);
        ex.withdraw(address(usdc), bot, 1e6);
    }

    function test_ownerCanWithdraw() public {
        vm.prank(owner);
        ex.withdraw(address(usdc), owner, 1_000e6);
        assertEq(usdc.balanceOf(owner), 1_000e6);
    }

    function test_capPerTrade() public {
        vm.prank(bot);
        vm.expectRevert(abi.encodeWithSelector(SwapExecutor.AmountTooLarge.selector, 1_001e6, 1_000e6));
        ex.swap(nextId(), address(usdc), address(weth), 500, 1_001e6, 1, block.timestamp);
    }

    function test_tokenNotAllowed() public {
        MockToken evil = new MockToken();
        vm.prank(bot);
        vm.expectRevert(abi.encodeWithSelector(SwapExecutor.TokenNotAllowed.selector, address(evil)));
        ex.swap(nextId(), address(usdc), address(evil), 500, 1e6, 1, block.timestamp);
    }

    function test_deadline() public {
        uint256 deadline = vm.getBlockTimestamp();
        vm.warp(deadline + 1);
        vm.prank(bot);
        vm.expectRevert(SwapExecutor.Expired.selector);
        ex.swap(nextId(), address(usdc), address(weth), 500, 1e6, 1, deadline);
    }

    function test_zeroMinOutRejected() public {
        vm.prank(bot);
        vm.expectRevert(SwapExecutor.ZeroMinOut.selector);
        ex.swap(nextId(), address(usdc), address(weth), 500, 1e6, 0, block.timestamp);
    }

    function test_slippageProtection() public {
        router.setRate(1e18); // price moved: 100 in -> 100 out, but we demand 150
        vm.prank(bot);
        vm.expectRevert(bytes("Too little received"));
        ex.swap(nextId(), address(usdc), address(weth), 500, 100e6, 150e6, block.timestamp);
    }

    function test_doesNotTrustRouterReturnValue() public {
        router.setLie(true); // router says 200 but pays 100
        vm.prank(bot);
        vm.expectRevert(abi.encodeWithSelector(SwapExecutor.InsufficientOutput.selector, 100e6, 200e6));
        ex.swap(nextId(), address(usdc), address(weth), 500, 100e6, 200e6, block.timestamp);
    }

    function test_reentrancyBlocked() public {
        router.setReenter(true);
        _swap(100e6, 200e6);
        assertEq(router.reentryError(), SwapExecutor.Reentrancy.selector, "blocked by the lock, not by anything else");
    }

    function test_killSwitch_operatorPauses_onlyOwnerResumes() public {
        vm.prank(bot);
        ex.pause();
        vm.prank(bot);
        vm.expectRevert(SwapExecutor.IsPaused.selector);
        ex.swap(nextId(), address(usdc), address(weth), 500, 1e6, 1, block.timestamp);
        vm.prank(bot);
        vm.expectRevert(SwapExecutor.NotOwner.selector);
        ex.unpause();
        vm.prank(owner);
        ex.unpause();
        _swap(1e6, 1);
    }

    function test_strangerCannotPause() public {
        vm.prank(thief);
        vm.expectRevert(SwapExecutor.NotAuthorized.selector);
        ex.pause();
    }

    function test_ownerRotatesCompromisedOperator() public {
        vm.prank(owner);
        ex.setOperator(makeAddr("newBot"));
        vm.prank(bot);
        vm.expectRevert(SwapExecutor.NotOperator.selector);
        ex.swap(nextId(), address(usdc), address(weth), 500, 1e6, 1, block.timestamp);
    }

    /// Fuzz: whatever the operator asks, it can never move more than the cap
    /// nor receive less than it demanded.
    function testFuzz_boundsHold(uint256 amountIn, uint256 minOut, uint256 rate) public {
        amountIn = bound(amountIn, 1, 2_000e6);
        rate = bound(rate, 0, 5e18);
        router.setRate(rate);
        uint256 before = usdc.balanceOf(address(ex));
        vm.prank(bot);
        try ex.swap(nextId(), address(usdc), address(weth), 500, amountIn, minOut, block.timestamp) returns (
            uint256 got
        ) {
            assertLe(amountIn, 1_000e6);
            assertGe(got, minOut);
            assertGt(minOut, 0);
            assertEq(before - usdc.balanceOf(address(ex)), amountIn);
        } catch {
            assertEq(usdc.balanceOf(address(ex)), before, "failed swap moves nothing");
        }
    }
}
