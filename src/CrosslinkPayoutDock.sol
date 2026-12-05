// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable2Step, Ownable} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

interface IGatewayMint {
    function gatewayMint(bytes calldata attestation, bytes calldata gatewaySignature) external returns (bytes memory);
}

contract CrosslinkPayoutDock is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant MAX_WORKERS = 64;

    struct Worker {
        address wallet;
        uint128 amount;
    }

    IERC20 public immutable USDC;
    IGatewayMint public immutable GATEWAY_MINTER;
    address public dispatchSigner;

    mapping(uint256 payrollId => bool) public routed;
    mapping(bytes32 stateHash => bool) public processedStates;

    error MissingAddress();
    error InvalidUSDC();
    error InvalidGateway();
    error InvalidWorkers();
    error InvalidAllocation();
    error InvalidReserve();
    error AmountOverflow();
    error PayrollAlreadyRouted();
    error StateAlreadyProcessed();
    error SignatureNotAccepted();
    error MintMismatch();

    event DispatchSignerChanged(address indexed previousSigner, address indexed currentSigner);
    event PayrollRouted(
        uint256 indexed payrollId, address indexed employer, uint256 sourceChainId, uint256 minted, uint256 workerCount
    );

    constructor(IERC20 usdc, IGatewayMint gatewayMinter, address dispatchSigner_) Ownable(msg.sender) {
        if (address(usdc).code.length == 0) revert InvalidUSDC();
        if (address(gatewayMinter).code.length == 0) revert InvalidGateway();
        if (dispatchSigner_ == address(0)) revert MissingAddress();

        USDC = usdc;
        GATEWAY_MINTER = gatewayMinter;
        dispatchSigner = dispatchSigner_;
    }

    function replaceDispatchSigner(address newSigner) external onlyOwner {
        if (newSigner == address(0)) revert MissingAddress();
        emit DispatchSignerChanged(dispatchSigner, newSigner);
        dispatchSigner = newSigner;
    }

    function routePayroll(
        bytes calldata attestation,
        bytes calldata gatewaySignature,
        uint256 payrollId,
        address employer,
        uint128 reserve,
        uint64 payDay,
        uint256 sourceChainId,
        Worker[] calldata workers
    ) external nonReentrant {
        if (routed[payrollId]) revert PayrollAlreadyRouted();
        if (workers.length == 0 || workers.length > MAX_WORKERS) revert InvalidWorkers();
        if (reserve == 0) revert InvalidReserve();

        uint256 declaredTotal;
        bytes32[] memory allocations = new bytes32[](workers.length);
        for (uint256 i; i < workers.length; ++i) {
            Worker calldata worker = workers[i];
            if (worker.wallet == address(0) || worker.wallet == address(this)) revert MissingAddress();
            if (worker.amount == 0) revert InvalidAllocation();
            declaredTotal += worker.amount;
            if (declaredTotal > type(uint128).max) revert AmountOverflow();
            allocations[i] = keccak256(abi.encode(worker.wallet, worker.amount));
        }
        if (declaredTotal != reserve) revert InvalidReserve();

        bytes32 workersHash = keccak256(abi.encode(allocations));
        bytes32 stateHash = keccak256(abi.encode(payrollId, employer, reserve, payDay, sourceChainId, workersHash));
        if (processedStates[stateHash]) revert StateAlreadyProcessed();

        address signer = ECDSA.recover(MessageHashUtils.toEthSignedMessageHash(stateHash), gatewaySignature);
        if (signer != dispatchSigner) revert SignatureNotAccepted();

        uint256 balanceBefore = USDC.balanceOf(address(this));
        GATEWAY_MINTER.gatewayMint(attestation, gatewaySignature);
        uint256 minted = USDC.balanceOf(address(this)) - balanceBefore;
        if (minted == 0) revert MintMismatch();

        processedStates[stateHash] = true;
        routed[payrollId] = true;

        uint256 delivered;
        for (uint256 i; i < workers.length; ++i) {
            Worker calldata worker = workers[i];
            uint256 payout;
            if (i == workers.length - 1) {
                payout = minted - delivered;
            } else {
                payout = minted * worker.amount / reserve;
            }
            delivered += payout;
            if (payout != 0) USDC.safeTransfer(worker.wallet, payout);
        }

        emit PayrollRouted(payrollId, employer, sourceChainId, minted, workers.length);
    }
}
