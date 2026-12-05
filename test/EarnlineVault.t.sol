// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IHarvestAdapter, EarnlineVault} from "../src/EarnlineVault.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface Vm {
    function warp(uint256 timestamp) external;
    function expectRevert(bytes4 selector) external;
}

contract TestCash is IERC20 {
    mapping(address => uint256) public override balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function totalSupply() external pure override returns (uint256) {
        return 0;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external override returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external override returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external override returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) allowance[from][msg.sender] = allowed - amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

    contract TestHarvester is IHarvestAdapter {
        TestCash public immutable cash;
        uint256 public immutable returnBps;

        constructor(TestCash cash_, uint256 returnBps_) {
            cash = cash_;
            returnBps = returnBps_;
        }

        function parkFunds(uint256 amount) external override returns (uint256 receipt) {
            cash.transferFrom(msg.sender, address(this), amount);
            return amount;
        }

        function freeFunds(uint256 receipt, address receiver) external override returns (uint256 assets) {
            assets = receipt * returnBps / 10_000;
            if (assets > cash.balanceOf(address(this))) {
                cash.mint(address(this), assets - cash.balanceOf(address(this)));
            }
            cash.transfer(receiver, assets);
        }
    }

    contract EarnlineVaultTest {
        Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

        TestCash private cash;
        EarnlineVault private vault;
        TestHarvester private harvester;

        function setUp() public {
            cash = new TestCash();
            harvester = new TestHarvester(cash, 11_000);
            vault = new EarnlineVault(cash, harvester, address(this));
            cash.mint(address(this), 1_000);
            cash.approve(address(vault), type(uint256).max);
        }

        function testPaydayPaysWorkersAndKeepsSurplusWithEmployer() public {
            EarnlineVault.Worker[] memory workers = new EarnlineVault.Worker[](2);
            workers[0] = EarnlineVault.Worker({wallet: address(0xA1), amount: 400});
            workers[1] = EarnlineVault.Worker({wallet: address(0xB2), amount: 600});

            uint64 payDay = uint64(block.timestamp + 1 days);
            uint256 payrollId = vault.schedulePayroll(payDay, workers);
            vm.warp(payDay);
            vault.deliverPayroll(payrollId);

            require(cash.balanceOf(address(0xA1)) == 400, "first worker paid");
            require(cash.balanceOf(address(0xB2)) == 600, "second worker paid");
            require(cash.balanceOf(address(this)) == 100, "surplus returned");
            (,,,, EarnlineVault.PlanStage stage) = vault.payrolls(payrollId);
            require(stage == EarnlineVault.PlanStage.Completed, "payroll completed");
        }

        function testShortfallIsSharedAcrossWorkers() public {
            harvester = new TestHarvester(cash, 8_000);
            vault = new EarnlineVault(cash, harvester, address(this));
            cash.approve(address(vault), type(uint256).max);

            EarnlineVault.Worker[] memory workers = new EarnlineVault.Worker[](2);
            workers[0] = EarnlineVault.Worker({wallet: address(0xA1), amount: 400});
            workers[1] = EarnlineVault.Worker({wallet: address(0xB2), amount: 600});

            uint64 payDay = uint64(block.timestamp + 1 days);
            uint256 payrollId = vault.schedulePayroll(payDay, workers);
            vm.warp(payDay);
            vault.deliverPayroll(payrollId);

            require(cash.balanceOf(address(0xA1)) == 320, "first worker haircut");
            require(cash.balanceOf(address(0xB2)) == 480, "second worker haircut");
            require(cash.balanceOf(address(this)) == 0, "no surplus on a shortfall");
        }

        function testEmployerCanWithdrawBeforePayDay() public {
            EarnlineVault walletlessVault = new EarnlineVault(cash, IHarvestAdapter(address(0)), address(this));
            cash.approve(address(walletlessVault), type(uint256).max);

            EarnlineVault.Worker[] memory workers = new EarnlineVault.Worker[](1);
            workers[0] = EarnlineVault.Worker({wallet: address(0xA1), amount: 250});

            uint256 balanceBefore = cash.balanceOf(address(this));
            uint256 payrollId = walletlessVault.schedulePayroll(uint64(block.timestamp + 1 days), workers);
            walletlessVault.withdrawPayroll(payrollId);

            require(cash.balanceOf(address(this)) == balanceBefore, "employer refunded");
            (,,,, EarnlineVault.PlanStage stage) = walletlessVault.payrolls(payrollId);
            require(stage == EarnlineVault.PlanStage.Cancelled, "payroll cancelled");
        }

        function testCannotDeliverBeforePayDay() public {
            EarnlineVault.Worker[] memory workers = new EarnlineVault.Worker[](1);
            workers[0] = EarnlineVault.Worker({wallet: address(0xA1), amount: 250});
            uint256 payrollId = vault.schedulePayroll(uint64(block.timestamp + 1 days), workers);

            (bool delivered,) = address(vault).call(abi.encodeWithSelector(vault.deliverPayroll.selector, payrollId));
            require(!delivered, "delivered early");
        }

        function testCannotCancelAfterPayDay() public {
            EarnlineVault walletlessVault = new EarnlineVault(cash, IHarvestAdapter(address(0)), address(this));
            cash.approve(address(walletlessVault), type(uint256).max);

            EarnlineVault.Worker[] memory workers = new EarnlineVault.Worker[](1);
            workers[0] = EarnlineVault.Worker({wallet: address(0xA1), amount: 250});
            uint64 payDay = uint64(block.timestamp + 1 days);
            uint256 payrollId = walletlessVault.schedulePayroll(payDay, workers);
            vm.warp(payDay);

            (bool withdrawn,) =
                address(walletlessVault)
                    .call(abi.encodeWithSelector(walletlessVault.withdrawPayroll.selector, payrollId));
            require(!withdrawn, "cancelled at or after payday");
        }

        function testDispatcherAndControllerCanBeChanged() public {
            vault.replaceDispatcher(address(0xD1));
            require(vault.dispatcher() == address(0xD1), "dispatcher changed");

            vault.reassignControl(address(0xC2));
            require(vault.pendingOwner() == address(0xC2), "controller change pending");
        }

        function testPayrollAndDailyLimitsAreEnforced() public {
            vault.setPayrollLimits(600, 1_000);
            uint64 payDay = uint64(block.timestamp + 1 days);

            EarnlineVault.Worker[] memory workers = new EarnlineVault.Worker[](1);
            workers[0] = EarnlineVault.Worker({wallet: address(0xA1), amount: 600});
            vault.schedulePayroll(payDay, workers);

            workers[0] = EarnlineVault.Worker({wallet: address(0xB2), amount: 500});
            vm.expectRevert(EarnlineVault.PayrollLimitExceeded.selector);
            vault.schedulePayroll(payDay, workers);

            vault.withdrawPayroll(1);
            vault.schedulePayroll(payDay, workers);
        }
    }
