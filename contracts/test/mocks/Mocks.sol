// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// Minimal ERC20 for tests.
contract MockToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// Behaves like USDT: approve returns nothing and refuses to change a non-zero allowance.
contract MockUsdtLike {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function setAllowance(address from, address spender, uint256 amount) external {
        allowance[from][spender] = amount;
    }

    function approve(address spender, uint256 amount) external {
        require(amount == 0 || allowance[msg.sender][spender] == 0, "USDT: reset to zero first");
        allowance[msg.sender][spender] = amount;
    }

    function transferFrom(address from, address to, uint256 amount) external {
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
    }
}

/// Old-style token that signals failure by returning false instead of reverting.
contract MockFalseToken {
    function transfer(address, uint256) external pure returns (bool) {
        return false;
    }
}

/// Router that pays out amountIn * rate / 1e18, and can be told to lie.
contract MockRouter {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    uint256 public rate = 2e18; // 1 in -> 2 out
    bool public lie; // report the promised amount but pay less
    bool public takeHalf; // pull only half of tokenIn, leaving allowance behind
    bool public reenter; // try to call back into the executor
    bytes4 public reentryError; // selector of the error the nested call hit
    bytes4 public withdrawReentryError; // same, for a nested withdraw

    function setRate(uint256 r) external {
        rate = r;
    }

    function setLie(bool l) external {
        lie = l;
    }

    function setTakeHalf(bool t) external {
        takeHalf = t;
    }

    function setReenter(bool r) external {
        reenter = r;
    }

    function exactInputSingle(ExactInputSingleParams calldata p) external payable returns (uint256 out) {
        // Like Uniswap's TransferHelper: accept tokens that return nothing (USDT).
        (bool paid, bytes memory ret) = p.tokenIn
            .call(
                abi.encodeWithSelector(
                    MockToken.transferFrom.selector, msg.sender, address(this), takeHalf ? p.amountIn / 2 : p.amountIn
                )
            );
        require(paid && (ret.length == 0 || abi.decode(ret, (bool))), "STF");
        out = (p.amountIn * rate) / 1e18;
        if (reenter) {
            // Use the executor's REAL swap signature and record exactly why it failed.
            // "It failed" proves nothing: without the lock, this call would still be
            // rejected with NotOperator, because the router is not the operator.
            (bool ok, bytes memory err) = msg.sender
                .call(
                    abi.encodeWithSignature(
                        "swap(bytes32,address,address,uint24,uint256,uint256,uint256)",
                        bytes32(uint256(999)),
                        p.tokenIn,
                        p.tokenOut,
                        p.fee,
                        1,
                        1,
                        type(uint256).max
                    )
                );
            require(!ok, "reentry should fail");
            reentryError = bytes4(err);
            (ok, err) = msg.sender
                .call(abi.encodeWithSignature("withdraw(address,address,uint256)", p.tokenIn, address(this), 1));
            require(!ok, "withdraw reentry should fail");
            withdrawReentryError = bytes4(err);
        }
        if (!lie) require(out >= p.amountOutMinimum, "Too little received");
        MockToken(p.tokenOut).mint(p.recipient, lie ? out / 2 : out);
        return out; // when lying, the return value claims the full amount
    }
}
