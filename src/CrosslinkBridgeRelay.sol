// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable2Step, Ownable} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IGatewayCashWallet {
    function depositFor(address token, address depositor, uint256 amount) external returns (uint256);
}

contract CrosslinkBridgeRelay is Ownable2Step, ReentrancyGuard {
    IGatewayCashWallet public immutable GATEWAY_WALLET;
    address public dispatcher;

    mapping(uint256 payrollId => bool) public bridgeStarted;
    mapping(uint256 payrollId => uint256) public bridgedAmount;

    error MissingAddress();
    error InvalidGateway();
    error UnauthorizedDispatcher();
    error InvalidAmount();
    error BridgeAlreadyStarted();
    event DispatcherChanged(address indexed previousDispatcher, address indexed currentDispatcher);
    event PayrollFundedForBridge(uint256 indexed payrollId, address indexed token, uint256 amount);

    constructor(IGatewayCashWallet gatewayWallet, address dispatcher_) Ownable(msg.sender) {
        if (address(gatewayWallet).code.length == 0) revert InvalidGateway();
        if (dispatcher_ == address(0)) revert MissingAddress();

        GATEWAY_WALLET = gatewayWallet;
        dispatcher = dispatcher_;
    }

    function replaceDispatcher(address newDispatcher) external onlyOwner {
        if (newDispatcher == address(0)) revert MissingAddress();
        emit DispatcherChanged(dispatcher, newDispatcher);
        dispatcher = newDispatcher;
    }

    function fundBridge(uint256 payrollId, address token, address depositor, uint256 amount) external nonReentrant {
        if (msg.sender != dispatcher) revert UnauthorizedDispatcher();
        if (bridgeStarted[payrollId]) revert BridgeAlreadyStarted();
        if (token == address(0) || depositor == address(0) || amount == 0) revert InvalidAmount();

        bridgeStarted[payrollId] = true;
        GATEWAY_WALLET.depositFor(token, depositor, amount);
        bridgedAmount[payrollId] = amount;

        emit PayrollFundedForBridge(payrollId, token, amount);
    }
}
