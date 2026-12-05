// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {EarnlineVault, IHarvestAdapter} from "../src/EarnlineVault.sol";

contract DeployEarnline is Script {
    uint256 private constant QDAY_AEVUM_TESTNET_ID = 44_005;

    function run() external {
        require(block.chainid == QDAY_AEVUM_TESTNET_ID, "Deploy only on QDay Aevum testnet");

        uint256 deployerKey = vm.envUint("DEPLOYER_PRIVATE_KEY");
        IERC20 payrollToken = IERC20(vm.envAddress("QDAY_TUSD8_ADDRESS"));
        require(IERC20Metadata(address(payrollToken)).decimals() == 6, "QDay payroll token must use 6 decimals");
        address dispatcher = vm.envAddress("DISPATCHER_ADDRESS");
        uint256 maxPayrollReserve = vm.envUint("QDAY_MAX_PAYROLL_AMOUNT");
        uint256 dailyPayrollLimit = vm.envUint("QDAY_DAILY_PAYROLL_LIMIT");
        require(maxPayrollReserve > 0 && maxPayrollReserve <= type(uint128).max, "Invalid payroll limit");
        require(dailyPayrollLimit >= maxPayrollReserve && dailyPayrollLimit <= type(uint128).max, "Invalid daily limit");

        vm.startBroadcast(deployerKey);
        EarnlineVault vault = new EarnlineVault(payrollToken, IHarvestAdapter(address(0)), dispatcher);
        vault.setPayrollLimits(uint128(maxPayrollReserve), uint128(dailyPayrollLimit));
        vm.stopBroadcast();

        console2.log("Network: QDay Aevum Testnet");
        console2.log("Chain ID:", block.chainid);
        console2.log("Payroll token (tUSD8):", address(payrollToken));
        console2.log("Dispatcher:", dispatcher);
        console2.log("Max payroll amount:", maxPayrollReserve);
        console2.log("Daily payroll limit:", dailyPayrollLimit);
        console2.log("EarnlineVault:", address(vault));
    }
}
