// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable2Step, Ownable} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IHarvestAdapter {
    function parkFunds(uint256 amount) external returns (uint256 receipt);
    function freeFunds(uint256 receipt, address receiver) external returns (uint256 assets);
}

contract EarnlineVault is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant MAX_WORKERS = 64;

    enum PlanStage {
        Vacant,
        Awaiting,
        Completed,
        Cancelled
    }

    struct Worker {
        address wallet;
        uint128 amount;
    }

    struct PayrollPlan {
        address employer;
        uint64 payDay;
        uint128 reserve;
        uint256 adapterReceipt;
        PlanStage stage;
    }

    IERC20 public immutable cash;
    IHarvestAdapter public immutable harvestAdapter;
    address public dispatcher;
    uint256 public payrollCount;
    uint128 public maxPayrollReserve = type(uint128).max;
    uint128 public dailyPayrollLimit = type(uint128).max;

    mapping(uint256 payrollId => PayrollPlan) public payrolls;
    mapping(uint256 payrollId => Worker[]) private _workers;
    mapping(uint64 payDayBucket => uint128) public scheduledForDay;

    error NotPermitted();
    error MissingAddress();
    error InvalidCash();
    error InvalidAdapter();
    error InvalidPayDay();
    error InvalidWorkerList();
    error InvalidAllocation();
    error AllocationOverflow();
    error PayrollMissing();
    error PayrollNotWaiting();
    error PayDayNotReached();
    error UnsupportedCash();
    error AdapterMismatch();
    error CashCallFailed();
    error GuardTriggered();
    error PayrollLimitExceeded();

    event PayrollScheduled(
        uint256 indexed payrollId, address indexed employer, uint256 reserve, uint64 payDay, uint256 workerCount
    );
    event PayrollDelivered(uint256 indexed payrollId, uint256 recovered, uint256 delivered);
    event PayrollWithdrawn(uint256 indexed payrollId, uint256 returnedAmount);
    event DispatcherReplaced(address indexed previousDispatcher, address indexed currentDispatcher);
    event ControllerChanged(address indexed previousController, address indexed currentController);
    event PayrollLimitsChanged(uint128 maxPayrollReserve, uint128 dailyPayrollLimit);

    modifier onlyDispatcher() {
        if (msg.sender != dispatcher) revert NotPermitted();
        _;
    }

    constructor(IERC20 cash_, IHarvestAdapter adapter_, address dispatcher_) Ownable(msg.sender) {
        if (address(cash_).code.length == 0) revert InvalidCash();
        if (address(adapter_) != address(0) && address(adapter_).code.length == 0) {
            revert InvalidAdapter();
        }
        if (dispatcher_ == address(0)) revert MissingAddress();

        cash = cash_;
        harvestAdapter = adapter_;
        dispatcher = dispatcher_;
    }

    function controller() external view returns (address) {
        return owner();
    }

    function schedulePayroll(uint64 payDay, Worker[] calldata workers)
        external
        nonReentrant
        returns (uint256 payrollId)
    {
        if (payDay <= block.timestamp) revert InvalidPayDay();
        if (workers.length == 0 || workers.length > MAX_WORKERS) revert InvalidWorkerList();

        uint256 reserve;
        for (uint256 i; i < workers.length; ++i) {
            Worker calldata worker = workers[i];
            if (worker.wallet == address(0) || worker.wallet == address(this)) revert MissingAddress();
            if (worker.amount == 0) revert InvalidAllocation();
            reserve += worker.amount;
        }
        if (reserve > type(uint128).max) revert AllocationOverflow();
        if (reserve > maxPayrollReserve) revert PayrollLimitExceeded();

        uint64 payDayBucket = payDay / 1 days;
        uint256 dayTotal = uint256(scheduledForDay[payDayBucket]) + reserve;
        if (dayTotal > dailyPayrollLimit) revert PayrollLimitExceeded();
        scheduledForDay[payDayBucket] = uint128(dayTotal);

        uint256 balanceBefore = cash.balanceOf(address(this));
        _pullCash(msg.sender, address(this), reserve);
        if (cash.balanceOf(address(this)) - balanceBefore != reserve) revert UnsupportedCash();

        uint256 receipt = reserve;
        if (address(harvestAdapter) != address(0)) {
            _setAdapterAllowance(0);
            _setAdapterAllowance(reserve);
            uint256 vaultBefore = cash.balanceOf(address(this));
            receipt = harvestAdapter.parkFunds(reserve);
            _setAdapterAllowance(0);
            if (cash.balanceOf(address(this)) != vaultBefore - reserve) revert AdapterMismatch();
            if (receipt == 0) revert AdapterMismatch();
        }

        payrollId = ++payrollCount;
        payrolls[payrollId] = PayrollPlan({
            employer: msg.sender,
            payDay: payDay,
            reserve: uint128(reserve),
            adapterReceipt: receipt,
            stage: PlanStage.Awaiting
        });

        for (uint256 i; i < workers.length; ++i) {
            _workers[payrollId].push(workers[i]);
        }

        emit PayrollScheduled(payrollId, msg.sender, reserve, payDay, workers.length);
    }

    function deliverPayroll(uint256 payrollId) external onlyDispatcher nonReentrant {
        PayrollPlan storage payroll = payrolls[payrollId];
        if (payroll.stage == PlanStage.Vacant) revert PayrollMissing();
        if (payroll.stage != PlanStage.Awaiting) revert PayrollNotWaiting();
        if (block.timestamp < payroll.payDay) revert PayDayNotReached();

        payroll.stage = PlanStage.Completed;
        uint256 recovered = _freePayrollFunds(payroll);
        uint256 payableAmount = recovered < payroll.reserve ? recovered : payroll.reserve;
        uint256 delivered;
        uint256 count = _workers[payrollId].length;

        for (uint256 i; i < count; ++i) {
            Worker storage worker = _workers[payrollId][i];
            uint256 allocation;

            if (recovered >= payroll.reserve) {
                allocation = worker.amount;
            } else if (i == count - 1) {
                allocation = payableAmount - delivered;
            } else {
                allocation = uint256(worker.amount) * recovered / payroll.reserve;
            }

            delivered += allocation;
            if (allocation != 0) _sendExact(worker.wallet, allocation);
        }

        if (recovered > delivered) _sendExact(payroll.employer, recovered - delivered);
        emit PayrollDelivered(payrollId, recovered, delivered);
    }

    function withdrawPayroll(uint256 payrollId) external nonReentrant {
        PayrollPlan storage payroll = payrolls[payrollId];
        if (payroll.stage == PlanStage.Vacant) revert PayrollMissing();
        if (payroll.stage != PlanStage.Awaiting) revert PayrollNotWaiting();
        if (msg.sender != payroll.employer) revert NotPermitted();
        if (block.timestamp >= payroll.payDay) revert PayDayNotReached();

        scheduledForDay[payroll.payDay / 1 days] -= payroll.reserve;
        payroll.stage = PlanStage.Cancelled;
        uint256 recovered = _freePayrollFunds(payroll);
        if (recovered != 0) _sendExact(payroll.employer, recovered);
        emit PayrollWithdrawn(payrollId, recovered);
    }

    function workerAt(uint256 payrollId, uint256 index) external view returns (Worker memory) {
        if (payrolls[payrollId].stage == PlanStage.Vacant) revert PayrollMissing();
        return _workers[payrollId][index];
    }

    function workerCount(uint256 payrollId) external view returns (uint256) {
        if (payrolls[payrollId].stage == PlanStage.Vacant) revert PayrollMissing();
        return _workers[payrollId].length;
    }

    function replaceDispatcher(address newDispatcher) external onlyOwner {
        if (newDispatcher == address(0)) revert MissingAddress();
        emit DispatcherReplaced(dispatcher, newDispatcher);
        dispatcher = newDispatcher;
    }

    function setPayrollLimits(uint128 maxPayrollReserve_, uint128 dailyPayrollLimit_) external onlyOwner {
        if (maxPayrollReserve_ == 0 || dailyPayrollLimit_ < maxPayrollReserve_) {
            revert PayrollLimitExceeded();
        }
        maxPayrollReserve = maxPayrollReserve_;
        dailyPayrollLimit = dailyPayrollLimit_;
        emit PayrollLimitsChanged(maxPayrollReserve_, dailyPayrollLimit_);
    }

    function reassignControl(address newController) external onlyOwner {
        if (newController == address(0)) revert MissingAddress();
        transferOwnership(newController);
    }

    function _freePayrollFunds(PayrollPlan storage payroll) private returns (uint256 recovered) {
        if (address(harvestAdapter) == address(0)) return payroll.reserve;

        uint256 balanceBefore = cash.balanceOf(address(this));
        uint256 reported = harvestAdapter.freeFunds(payroll.adapterReceipt, address(this));
        recovered = cash.balanceOf(address(this)) - balanceBefore;
        if (reported != recovered) revert AdapterMismatch();
    }

    function _sendExact(address recipient, uint256 amount) private {
        uint256 senderBefore = cash.balanceOf(address(this));
        uint256 recipientBefore = cash.balanceOf(recipient);
        cash.safeTransfer(recipient, amount);
        if (
            senderBefore - cash.balanceOf(address(this)) != amount
                || cash.balanceOf(recipient) - recipientBefore != amount
        ) revert UnsupportedCash();
    }

    function _safeTransfer(address to, uint256 amount) private {
        cash.safeTransfer(to, amount);
    }

    function _pullCash(address from, address to, uint256 amount) private {
        cash.safeTransferFrom(from, to, amount);
    }

    function _setAdapterAllowance(uint256 amount) private {
        cash.forceApprove(address(harvestAdapter), amount);
    }
}
