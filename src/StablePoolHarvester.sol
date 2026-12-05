// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {Currency, CurrencyLibrary} from "v4-core/types/Currency.sol";
import {BalanceDelta, BalanceDeltaLibrary} from "v4-core/types/BalanceDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "v4-core/types/PoolOperation.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {TickMath} from "v4-core/libraries/TickMath.sol";
import {StateLibrary} from "v4-core/libraries/StateLibrary.sol";
import {PoolIdLibrary} from "v4-core/types/PoolId.sol";
import {LiquidityAmounts} from "v4-periphery/libraries/LiquidityAmounts.sol";

interface IERC20Cash {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @notice Uniswap V4 adapter for the Earnline payroll vault.
/// @dev Maintains full-range positions in a USDC/USDT pool and converts the
/// entire position back to USDC before handing funds to the vault.
contract StablePoolHarvester is IUnlockCallback {
    using BalanceDeltaLibrary for BalanceDelta;
    using CurrencyLibrary for Currency;
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;

    enum Work {
        Park,
        Free
    }

    struct ParkRecord {
        uint128 liquidity;
        uint128 principal;
    }

    IPoolManager public immutable POOL_MANAGER;
    address public immutable USDC;
    address public immutable USDT;
    uint24 public immutable POOL_FEE;
    int24 public immutable TICK_SPACING;

    uint256 private _guard = 1;
    uint256 public positionCount;
    mapping(uint256 positionId => ParkRecord) public positions;

    error WrongPoolManager();
    error GuardTriggered();
    error InvalidCash();
    error InvalidPool();
    error PoolCallFailed();
    error UnknownPosition();
    error LiquidityOverflow();

    constructor(IPoolManager poolManager, address usdc, address usdt, uint24 poolFee, int24 tickSpacing) {
        if (address(poolManager).code.length == 0) revert InvalidPool();
        if (usdc == address(0) || usdt == address(0) || usdc == usdt) revert InvalidCash();
        POOL_MANAGER = poolManager;
        USDC = usdc;
        USDT = usdt;
        POOL_FEE = poolFee;
        TICK_SPACING = tickSpacing;
    }

    function parkFunds(uint256 amount) external returns (uint256 receipt) {
        if (_guard != 1) revert GuardTriggered();
        _guard = 2;

        if (!_pull(USDC, msg.sender, address(this), amount)) revert PoolCallFailed();

        _guard = 1;
        receipt = ++positionCount;
        positions[receipt] = ParkRecord({liquidity: uint128(amount), principal: uint128(amount)});

        POOL_MANAGER.unlock(abi.encode(Work.Park, receipt, amount));
    }

    function freeFunds(uint256 receipt, address receiver) external returns (uint256 assets) {
        ParkRecord memory position = positions[receipt];
        if (position.liquidity == 0) revert UnknownPosition();

        uint256 before = IERC20Cash(USDC).balanceOf(address(this));
        POOL_MANAGER.unlock(abi.encode(Work.Free, receipt, uint256(position.liquidity)));
        assets = IERC20Cash(USDC).balanceOf(address(this)) - before;

        delete positions[receipt];
        if (assets != 0 && !_send(USDC, receiver, assets)) revert PoolCallFailed();
    }

    function unlockCallback(bytes calldata rawData) external returns (bytes memory) {
        if (msg.sender != address(POOL_MANAGER)) revert WrongPoolManager();

        (Work work, uint256 receipt, uint256 amount) = abi.decode(rawData, (Work, uint256, uint256));
        PoolKey memory pool = _poolKey();

        if (work == Work.Park) {
            _park(pool, receipt, amount);
        } else {
            ParkRecord memory position = positions[receipt];
            if (position.liquidity == 0) revert UnknownPosition();
            _free(pool, receipt, position);
        }
        return "";
    }

    function _poolKey() private view returns (PoolKey memory pool) {
        address currency0 = USDC;
        address currency1 = USDT;
        if (uint160(currency0) >= uint160(currency1)) {
            (currency0, currency1) = (currency1, currency0);
        }
        pool = PoolKey({
            currency0: Currency.wrap(currency0),
            currency1: Currency.wrap(currency1),
            fee: POOL_FEE,
            tickSpacing: TICK_SPACING,
            hooks: IHooks(address(0))
        });
    }

    function _park(PoolKey memory pool, uint256 receipt, uint256 amount) private {
        uint256 half = amount / 2;
        int128 halfSpecified = int128(uint128(half));
        bool usdcIsCurrency0 = Currency.unwrap(pool.currency0) == USDC;

        BalanceDelta swapDelta = POOL_MANAGER.swap(
            pool,
            SwapParams({
                zeroForOne: usdcIsCurrency0,
                amountSpecified: -int256(halfSpecified),
                sqrtPriceLimitX96: usdcIsCurrency0 ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
            }),
            ""
        );
        _settleDelta(pool, swapDelta);

        uint256 usdcBalance = IERC20Cash(USDC).balanceOf(address(this));
        uint256 usdtBalance = IERC20Cash(USDT).balanceOf(address(this));
        uint256 amount0 = Currency.unwrap(pool.currency0) == USDC ? usdcBalance : usdtBalance;
        uint256 amount1 = Currency.unwrap(pool.currency1) == USDT ? usdtBalance : usdcBalance;

        (uint160 sqrtPriceX96,,,) = POOL_MANAGER.getSlot0(pool.toId());
        uint128 liquidity = LiquidityAmounts.getLiquidityForAmounts(
            sqrtPriceX96, TickMath.getSqrtPriceAtTick(-887220), TickMath.getSqrtPriceAtTick(887220), amount0, amount1
        );
        if (liquidity == 0) revert LiquidityOverflow();
        int256 liquidityDelta = int256(uint256(liquidity));

        (BalanceDelta positionDelta,) = POOL_MANAGER.modifyLiquidity(
            pool,
            ModifyLiquidityParams({
                tickLower: -887220, tickUpper: 887220, liquidityDelta: liquidityDelta, salt: bytes32(receipt)
            }),
            ""
        );
        _settleDelta(pool, positionDelta);

        ParkRecord storage position = positions[receipt];
        position.liquidity = liquidity;
    }

    function _free(PoolKey memory pool, uint256 receipt, ParkRecord memory position) private {
        (BalanceDelta positionDelta,) = POOL_MANAGER.modifyLiquidity(
            pool,
            ModifyLiquidityParams({
                tickLower: -887220,
                tickUpper: 887220,
                liquidityDelta: -int256(uint256(position.liquidity)),
                salt: bytes32(receipt)
            }),
            ""
        );
        _settleDelta(pool, positionDelta);

        uint256 usdtBalance = IERC20Cash(USDT).balanceOf(address(this));
        if (usdtBalance != 0) {
            bool usdtIsCurrency0 = Currency.unwrap(pool.currency0) == USDT;
            BalanceDelta swapDelta = POOL_MANAGER.swap(
                pool,
                SwapParams({
                    zeroForOne: usdtIsCurrency0,
                    amountSpecified: -int256(uint256(usdtBalance)),
                    sqrtPriceLimitX96: usdtIsCurrency0 ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
                }),
                ""
            );
            _settleDelta(pool, swapDelta);
        }
    }

    function _settleDelta(PoolKey memory pool, BalanceDelta delta) private {
        int128 amount0 = delta.amount0();
        int128 amount1 = delta.amount1();

        if (amount0 < 0) _settle(pool.currency0, uint256(uint128(-amount0)));
        if (amount1 < 0) _settle(pool.currency1, uint256(uint128(-amount1)));
        if (amount0 > 0) POOL_MANAGER.take(pool.currency0, address(this), uint256(uint128(amount0)));
        if (amount1 > 0) POOL_MANAGER.take(pool.currency1, address(this), uint256(uint128(amount1)));
    }

    function _settle(Currency currency, uint256 amount) private {
        POOL_MANAGER.sync(currency);
        address token = Currency.unwrap(currency);
        (bool success, bytes memory data) =
            token.call(abi.encodeWithSelector(IERC20Cash.transfer.selector, address(POOL_MANAGER), amount));
        if (!success || (data.length != 0 && !abi.decode(data, (bool)))) revert PoolCallFailed();
        POOL_MANAGER.settle();
    }

    function _pull(address token, address from, address to, uint256 amount) private returns (bool) {
        (bool success, bytes memory data) =
            token.call(abi.encodeWithSelector(IERC20Cash.transferFrom.selector, from, to, amount));
        return success && (data.length == 0 || abi.decode(data, (bool)));
    }

    function _send(address token, address to, uint256 amount) private returns (bool) {
        (bool success, bytes memory data) = token.call(abi.encodeWithSelector(IERC20Cash.transfer.selector, to, amount));
        return success && (data.length == 0 || abi.decode(data, (bool)));
    }
}
