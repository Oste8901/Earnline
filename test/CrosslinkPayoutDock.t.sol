// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {CrosslinkPayoutDock, IGatewayMint} from "../src/CrosslinkPayoutDock.sol";

contract DockCash is ERC20 {
    constructor() ERC20("Earnline USDC", "USDC") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

contract MockGatewayMinter is IGatewayMint {
    DockCash public immutable cash;

    constructor(DockCash cash_) {
        cash = cash_;
    }

    function gatewayMint(bytes calldata, bytes calldata) external override returns (bytes memory) {
        uint256 mintAmount = 1_000e6;
        cash.mint(address(this), mintAmount);
        cash.transfer(msg.sender, mintAmount);
        return "";
    }
}

contract CrosslinkPayoutDockTest is Test {
    DockCash private cash;
    MockGatewayMinter private gateway;
    CrosslinkPayoutDock private dock;
    uint256 private dispatchKey = 0xA11CE;

    function setUp() public {
        cash = new DockCash();
        gateway = new MockGatewayMinter(cash);
        address dispatchSigner = vm.addr(dispatchKey);
        dock = new CrosslinkPayoutDock(cash, gateway, dispatchSigner);
    }

    function testRoutedPayrollPaysWorkersAndPreventsReplay() public {
        CrosslinkPayoutDock.Worker[] memory workers = new CrosslinkPayoutDock.Worker[](2);
        workers[0] = CrosslinkPayoutDock.Worker({wallet: address(0xA1), amount: 400e6});
        workers[1] = CrosslinkPayoutDock.Worker({wallet: address(0xB2), amount: 600e6});

        uint256 payrollId = 7;
        address employer = address(0xE3);
        uint64 payDay = uint64(block.timestamp);
        uint256 sourceChainId = 84532;
        uint128 reserve = 1_000e6;

        bytes32[] memory allocations = new bytes32[](2);
        allocations[0] = keccak256(abi.encode(workers[0].wallet, workers[0].amount));
        allocations[1] = keccak256(abi.encode(workers[1].wallet, workers[1].amount));
        bytes32 workersHash = keccak256(abi.encode(allocations));
        bytes32 stateHash = keccak256(abi.encode(payrollId, employer, reserve, payDay, sourceChainId, workersHash));
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(dispatchKey, keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", stateHash)));
        bytes memory dispatchSignature = abi.encodePacked(r, s, v);

        dock.routePayroll(
            bytes("attestation"), dispatchSignature, payrollId, employer, reserve, payDay, sourceChainId, workers
        );

        assertEq(cash.balanceOf(address(0xA1)), 400e6);
        assertEq(cash.balanceOf(address(0xB2)), 600e6);
        assertTrue(dock.routed(payrollId));

        vm.expectRevert(CrosslinkPayoutDock.PayrollAlreadyRouted.selector);
        dock.routePayroll(
            bytes("attestation"), dispatchSignature, payrollId, employer, reserve, payDay, sourceChainId, workers
        );
    }

    function testRejectsUntrustedDispatchSignature() public {
        CrosslinkPayoutDock.Worker[] memory workers = new CrosslinkPayoutDock.Worker[](1);
        workers[0] = CrosslinkPayoutDock.Worker({wallet: address(0xA1), amount: 1_000e6});

        uint256 payrollId = 8;
        address employer = address(0xE3);
        uint64 payDay = uint64(block.timestamp);
        uint256 sourceChainId = 84532;
        uint128 reserve = 1_000e6;

        bytes32[] memory allocations = new bytes32[](1);
        allocations[0] = keccak256(abi.encode(workers[0].wallet, workers[0].amount));
        bytes32 workersHash = keccak256(abi.encode(allocations));
        bytes32 stateHash = keccak256(abi.encode(payrollId, employer, reserve, payDay, sourceChainId, workersHash));
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(0xBAD, keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", stateHash)));
        bytes memory badSignature = abi.encodePacked(r, s, v);

        vm.expectRevert(CrosslinkPayoutDock.SignatureNotAccepted.selector);
        dock.routePayroll(
            bytes("attestation"), badSignature, payrollId, employer, reserve, payDay, sourceChainId, workers
        );
    }
}
