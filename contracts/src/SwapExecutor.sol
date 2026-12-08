// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IERC20 {
    function balanceOf(address) external view returns (uint256);
}

/// Uniswap V3 SwapRouter02 (no deadline in the params: we enforce it ourselves).
interface ISwapRouter02 {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

/// @title SwapExecutor
/// @notice On-chain executor for the trading bot. It holds the funds and lets a hot
///         "operator" key (the bot) swap them, but only inside limits set by a cold
///         "owner" key. The same safety model as the off-chain trader, enforced by
///         the contract instead of by trust:
///           - slippage: every swap needs a minimum output, and the contract checks
///             its own balance change instead of trusting the router's return value;
///           - deadline: a transaction stuck in the mempool cannot execute late;
///           - allowlist + per-trade cap: a stolen operator key can only make bounded,
///             allowed swaps, and can never withdraw;
///           - kill switch: owner OR operator can pause; only the owner can unpause
///             (a human resumes, like --resume=yes off-chain).
contract SwapExecutor {
    address public immutable owner;
    ISwapRouter02 public immutable router;
    address public operator;
    bool public paused;

    /// token => allowed as input or output
    mapping(address => bool) public allowed;
    /// token => max amountIn per swap (0 = token cannot be sold)
    mapping(address => uint256) public maxAmountIn;

    uint256 private locked = 1;

    event Swapped(
        address indexed tokenIn,
        address indexed tokenOut,
        uint24 fee,
        uint256 amountIn,
        uint256 amountOut,
        uint256 minAmountOut
    );
    event OperatorChanged(address indexed operator);
    event TokenConfigured(address indexed token, bool allowed, uint256 maxAmountIn);
    event Paused(address indexed by);
    event Unpaused();
    event Withdrawn(address indexed token, address indexed to, uint256 amount);

    error NotOwner();
    error NotOperator();
    error NotAuthorized();
    error IsPaused();
    error Expired();
    error TokenNotAllowed(address token);
    error AmountTooLarge(uint256 amountIn, uint256 cap);
    error ZeroMinOut();
    error ZeroAmount();
    error SameToken();
    error InsufficientOutput(uint256 received, uint256 minAmountOut);
    error Reentrancy();
    error TokenCallFailed(address token);
    error ZeroAddress();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier nonReentrant() {
        if (locked != 1) revert Reentrancy();
        locked = 2;
        _;
        locked = 1;
    }

    constructor(address owner_, address operator_, ISwapRouter02 router_) {
        if (owner_ == address(0) || address(router_) == address(0)) revert ZeroAddress();
        owner = owner_;
        operator = operator_;
        router = router_;
        emit OperatorChanged(operator_);
    }

    // ---------------------------------------------------------------- owner

    function setOperator(address operator_) external onlyOwner {
        operator = operator_;
        emit OperatorChanged(operator_);
    }

    function configureToken(address token, bool isAllowed, uint256 cap) external onlyOwner {
        if (token == address(0)) revert ZeroAddress();
        allowed[token] = isAllowed;
        maxAmountIn[token] = cap;
        emit TokenConfigured(token, isAllowed, cap);
    }

    function unpause() external onlyOwner {
        paused = false;
        emit Unpaused();
    }

    /// Only the owner can take funds out. The operator never can.
    function withdraw(address token, address to, uint256 amount) external onlyOwner nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        _call(token, abi.encodeWithSignature("transfer(address,uint256)", to, amount));
        emit Withdrawn(token, to, amount);
    }

    // ---------------------------------------------------------------- both

    function pause() external {
        if (msg.sender != owner && msg.sender != operator) revert NotAuthorized();
        paused = true;
        emit Paused(msg.sender);
    }

    // ---------------------------------------------------------------- operator

    /// @notice Swap `amountIn` of tokenIn held by this contract for at least `minAmountOut` of tokenOut.
    function swap(
        address tokenIn,
        address tokenOut,
        uint24 fee,
        uint256 amountIn,
        uint256 minAmountOut,
        uint256 deadline
    ) external nonReentrant returns (uint256 received) {
        if (msg.sender != operator) revert NotOperator();
        if (paused) revert IsPaused();
        if (block.timestamp > deadline) revert Expired();
        if (tokenIn == tokenOut) revert SameToken();
        if (!allowed[tokenIn]) revert TokenNotAllowed(tokenIn);
        if (!allowed[tokenOut]) revert TokenNotAllowed(tokenOut);
        if (amountIn == 0) revert ZeroAmount();
        if (amountIn > maxAmountIn[tokenIn]) revert AmountTooLarge(amountIn, maxAmountIn[tokenIn]);
        if (minAmountOut == 0) revert ZeroMinOut(); // "any price is fine" is never fine

        uint256 before = IERC20(tokenOut).balanceOf(address(this));

        // Approve exactly what this swap needs, then reset: no standing allowance.
        // (Set to 0 first for tokens like USDT that reject changing a non-zero allowance.)
        _call(tokenIn, abi.encodeWithSignature("approve(address,uint256)", address(router), 0));
        _call(tokenIn, abi.encodeWithSignature("approve(address,uint256)", address(router), amountIn));
        router.exactInputSingle(
            ISwapRouter02.ExactInputSingleParams({
                tokenIn: tokenIn,
                tokenOut: tokenOut,
                fee: fee,
                recipient: address(this),
                amountIn: amountIn,
                amountOutMinimum: minAmountOut,
                sqrtPriceLimitX96: 0
            })
        );
        _call(tokenIn, abi.encodeWithSignature("approve(address,uint256)", address(router), 0));

        // Defense in depth: measure what actually arrived, do not trust the router's return value.
        received = IERC20(tokenOut).balanceOf(address(this)) - before;
        if (received < minAmountOut) revert InsufficientOutput(received, minAmountOut);

        emit Swapped(tokenIn, tokenOut, fee, amountIn, received, minAmountOut);
    }

    // ---------------------------------------------------------------- internal

    /// Works with tokens that return true, return nothing (USDT), or revert.
    function _call(address token, bytes memory data) private {
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool))) || token.code.length == 0) {
            revert TokenCallFailed(token);
        }
    }
}
