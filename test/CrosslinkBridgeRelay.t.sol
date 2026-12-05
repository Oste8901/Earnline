// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {CrosslinkBridgeRelay, IGatewayCashWallet} from "../src/CrosslinkBridgeRelay.sol";

contract MockGatewayCashWallet is IGatewayCashWallet {
    address public lastToken;
    address public lastDepositor;
    uint256 public lastAmount;

    function depositFor(address token, address depositor, uint256 amount) external override returns (uint256) {
        lastToken = token;
        lastDepositor = depositor;
        lastAmount = amount;
        return amount;
    }
}

contract CrosslinkBridgeRelayTest is Test {
    CrosslinkBridgeRelay private relay;
    MockGatewayCashWallet private gateway;

    function setUp() public {
        gateway = new MockGatewayCashWallet();
        relay = new CrosslinkBridgeRelay(gateway, address(this));
    }

    function testDispatcherStartsBridgeOnce() public {
        address token = address(0xCA55);
        address depositor = address(0xD3F);
        relay.fundBridge(42, token, depositor, 1_000e6);

        assertEq(gateway.lastToken(), token);
        assertEq(gateway.lastDepositor(), depositor);
        assertEq(gateway.lastAmount(), 1_000e6);
        assertTrue(relay.bridgeStarted(42));
        assertEq(relay.bridgedAmount(42), 1_000e6);
    }

    function testCannotRestartBridgeOrUseAnotherDispatcher() public {
        address token = address(0xCA55);
        address depositor = address(0xD3F);
        relay.fundBridge(42, token, depositor, 1_000e6);

        vm.expectRevert(CrosslinkBridgeRelay.BridgeAlreadyStarted.selector);
        relay.fundBridge(42, token, depositor, 1_000e6);

        relay.replaceDispatcher(address(0xD15));
        vm.expectRevert(CrosslinkBridgeRelay.UnauthorizedDispatcher.selector);
        relay.fundBridge(43, token, depositor, 1_000e6);
    }
}
