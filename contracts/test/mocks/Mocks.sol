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
    bool public reenter; // try to call back into the executor
    bytes4 public reentryError; // selector of the error the nested call hit

    function setRate(uint256 r) external {
        rate = r;
    }

    function setLie(bool l) external {
        lie = l;
    }

    function setReenter(bool r) external {
        reenter = r;
    }

    function exactInputSingle(ExactInputSingleParams calldata p) external payable returns (uint256 out) {
        MockToken(p.tokenIn).transferFrom(msg.sender, address(this), p.amountIn);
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
        }
        if (!lie) require(out >= p.amountOutMinimum, "Too little received");
        MockToken(p.tokenOut).mint(p.recipient, lie ? out / 2 : out);
        return out; // when lying, the return value claims the full amount
    }
}
