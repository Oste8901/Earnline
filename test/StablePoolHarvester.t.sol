// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Deployers} from "../lib/v4-core/test/utils/Deployers.sol";
import {PoolManager} from "v4-core/PoolManager.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";
import {ModifyLiquidityParams} from "v4-core/types/PoolOperation.sol";
import {StablePoolHarvester} from "../src/StablePoolHarvester.sol";
import {IHarvestAdapter, EarnlineVault} from "../src/EarnlineVault.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

contract StablePoolHarvesterTest is Test, Deployers {
    StablePoolHarvester private harvester;
    MockERC20 private USDC;
    MockERC20 private USDT;
    PoolKey private stablePool;
    EarnlineVault private vault;

    function setUp() public {
        deployFreshManagerAndRouters();
        MockERC20[] memory tokens = deployTokens(2, 2 ** 255);
        USDC = tokens[0];
        USDT = tokens[1];

        if (address(USDC) < address(USDT)) {
            (stablePool,) = initPool(
                Currency.wrap(address(USDC)), Currency.wrap(address(USDT)), IHooks(address(0)), 500, 10, SQRT_PRICE_1_1
            );
        } else {
            (stablePool,) = initPool(
                Currency.wrap(address(USDT)), Currency.wrap(address(USDC)), IHooks(address(0)), 500, 10, SQRT_PRICE_1_1
            );
        }

        USDC.approve(address(modifyLiquidityRouter), type(uint256).max);
        USDT.approve(address(modifyLiquidityRouter), type(uint256).max);
        USDC.approve(address(swapRouter), type(uint256).max);
        USDT.approve(address(swapRouter), type(uint256).max);

        ModifyLiquidityParams memory seed = ModifyLiquidityParams({
            tickLower: -120, tickUpper: 120, liquidityDelta: 1e24, salt: bytes32("earnline-seed")
        });
        modifyLiquidityRouter.modifyLiquidity(stablePool, seed, ZERO_BYTES);

        harvester = new StablePoolHarvester(manager, address(USDC), address(USDT), 500, 10);
        USDC.approve(address(harvester), type(uint256).max);
        USDT.approve(address(harvester), type(uint256).max);
        vault = new EarnlineVault(IERC20(address(USDC)), IHarvestAdapter(address(harvester)), address(this));
    }

    function testParkAndFreeUSDCPosition() public {
        USDC.mint(address(this), 1_000e18);
        USDC.approve(address(harvester), type(uint256).max);

        uint256 receipt = harvester.parkFunds(1_000e18);
        assertGt(receipt, 0);

        uint256 before = USDC.balanceOf(address(this));
        uint256 recovered = harvester.freeFunds(receipt, address(this));
        assertGt(recovered, 0);
        assertGt(USDC.balanceOf(address(this)), before);
    }

    function testEarnlineScheduleThroughV4HarvesterAndDeliver() public {
        uint256 reserve = 1_000e18;
        USDC.mint(address(this), reserve);
        USDC.approve(address(vault), type(uint256).max);

        EarnlineVault.Worker[] memory workers = new EarnlineVault.Worker[](2);
        workers[0] = EarnlineVault.Worker({wallet: address(0xA11), amount: 400e18});
        workers[1] = EarnlineVault.Worker({wallet: address(0xB22), amount: 600e18});

        uint64 payDay = uint64(block.timestamp + 1 days);
        uint256 payrollId = vault.schedulePayroll(payDay, workers);
        assertEq(harvester.positionCount(), 1);

        vm.warp(payDay);
        vault.deliverPayroll(payrollId);

        uint256 paid = USDC.balanceOf(address(0xA11)) + USDC.balanceOf(address(0xB22));
        assertGt(paid, 0);
        assertLe(paid, reserve);

        (,,,, EarnlineVault.PlanStage stage) = vault.payrolls(payrollId);
        assertEq(uint256(stage), uint256(EarnlineVault.PlanStage.Completed));
    }
}
