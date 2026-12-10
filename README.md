# Earnline

Earnline is a scheduled, on-chain payroll vault. An employer funds a reserve, names the workers and their allocations, and sets a payday. A designated dispatcher releases the payroll when the date arrives, while the employer can withdraw an awaiting payroll before that date.

The current milestone is intentionally chain-local and does not depend on a specific DeFi protocol. Deploy it with a yield adapter implementing `IHarvestAdapter`, or omit the adapter to hold the reserve directly. No production yield adapter is included yet.

## What is implemented

- Fund a payroll by transferring exactly the sum of its worker allocations.
- Keep the employer, payday, workers, reserve, and lifecycle stage on-chain.
- Let only the configured dispatcher deliver an eligible payroll.
- Return recovered surplus above the reserve to the employer.
- Divide any adapter shortfall proportionally across workers.
- Let the employer withdraw an awaiting payroll before payday.
- Let the controller replace the dispatcher or transfer control.
- Enforce owner-configured per-payroll and per-payday reserve caps.
- Deploy a direct-settlement tUSD8 vault on QDay Aevum Testnet.
- Create QDay payrolls from the frontend and connect a QDay-compatible wallet.
- Dispatch due payrolls with a QDay agent and expose confirmed transaction evidence.
- Request an AI-assisted payroll review before the employer signs the QDay transaction.

Each batch is independent. A failed token transfer or strategy call reverts the entire release, leaving the batch open to retry. Settled and reclaimed batches remain queryable and cannot be processed again.

## QDay scope and future integrations

The judged QDay MVP uses QDay Aevum Testnet tUSD8 for direct payroll settlement. The Uniswap V4 and cross-chain Gateway contracts are separate prototypes and are deliberately excluded from QDay deployment. The payroll agent includes an optional AI review step; it is advisory only and cannot sign or submit transactions. ENS and CSV support are available in the agent; passkey wallets, streaming vesting, and production-grade hosted agent-key custody remain future work.

## Contract interface

`src/EarnlineVault.sol` contains the vault and the `IHarvestAdapter` integration boundary.

Ownership uses OpenZeppelin `Ownable2Step`, dispatcher changes are controller-only, and reentrancy plus ERC-20 transfers use OpenZeppelin `ReentrancyGuard` and `SafeERC20`.

`src/StablePoolHarvester.sol` is a locally tested Uniswap V4 prototype for a USDC/USDT pool. It is not deployed or configured for QDay; QDay's current payroll deployment uses no yield adapter.

`src/CrosslinkPayoutDock.sol` is the destination-chain payout milestone. It verifies a dispatcher signature over the payroll state, prevents replay, invokes the configured Gateway minter, and distributes the minted USDC to workers.

`src/CrosslinkBridgeRelay.sol` records and starts source-chain Gateway funding for a payroll. It is dispatcher-only and prevents the same payroll from starting bridge funding twice.

The `agent/` workspace now includes human-readable CSV recipient parsing and ENS/address resolution utilities for preparing payroll worker lists.

The agent also includes a payday scheduler that scans awaiting payrolls and dispatches only records whose payday has arrived. An optional OpenAI-compatible payroll reviewer checks aggregate allocation data and provides suggestions before the employer approves the transaction in their wallet. The AI provider does not receive worker names or wallet addresses, and it has no transaction-signing tools or access to the dispatcher key. The scheduled QDay dispatcher remains deterministic; the AI does not choose or trigger on-chain payments.

The local Foundry harness verifies direct harvester recovery and a complete Earnline payroll scheduled through the V4 adapter. See `test/StablePoolHarvester.t.sol`. Separate vault tests cover QDay-style payroll caps.

- `schedulePayroll(payDay, workers)` funds a payroll. The caller must first approve the vault to spend the token.
- `deliverPayroll(payrollId)` is callable only by the configured dispatcher once payday arrives.
- `withdrawPayroll(payrollId)` lets the employer recover an awaiting payroll before payday.
- `workerAt(payrollId, index)` and `workerCount(payrollId)` expose the stored allocation list.

Workers must be nonzero addresses other than the vault, and each allocation must be positive. A payroll supports at most 64 workers, with a combined maximum of `2^128 - 1` token base units. The token must have standard, exact-transfer ERC-20 behavior; fee-on-transfer and rebasing tokens are not supported. Amounts use the token's smallest unit.

When a harvest adapter is configured, it must implement `parkFunds(amount)` and `freeFunds(receipt, receiver)`. The vault approves only the amount being parked and clears that allowance afterward. The adapter is trusted code: review and test it separately before using real funds. Without an adapter, the vault holds the reserve directly.

## Build and test

Requires Foundry:

```sh
forge build
forge test
forge fmt --check
```

Tests for payroll scheduling, delivery, withdrawal, yield return, loss sharing, and role changes are in `test/EarnlineVault.t.sol`.

## QDay Aevum testnet

The QDay MVP uses QDay Aevum Testnet (chain ID `44005`) and tUSD8 as the payroll asset. The official testnet token contract is `0x456569838f1d43009A91ebA4263147Afd7233483` and reports **6 decimals** on-chain despite its tUSD8 name. This is corroborated by the [QDay testnet explorer token record](https://explorer-test.qday.info/api/v2/tokens/0x456569838f1d43009A91ebA4263147Afd7233483) and the [Aevum starter-kit token configuration](https://github.com/qday-io/aevum-starter-kit/blob/e87bcff10fbaffcc920df658b2fdf79b4586b277/packages/aevum/src/contracts.ts). It deploys the direct vault only; the V4 harvester and cross-chain prototypes are not part of this testnet deployment.

The dispatcher is the agent's on-chain signer. The vault allows only this address to call `deliverPayroll`, so the agent cannot deliver payrolls early or redirect their listed allocations. The dispatcher account still needs testnet QDAY for transaction gas; it does not need a tUSD8 balance or token approval.

Create a fresh, dedicated account using a wallet or key-management tool you trust. Keep its private key private, record its public address, and fund that address with testnet QDAY for gas. Do not use the deployer or an employee's account, and do not paste or commit the private key. Set the public address as `DISPATCHER_ADDRESS` before deployment. After deployment, put the matching private key in `agent/.env` as `QDAY_DISPATCHER_PRIVATE_KEY`; the agent derives its address from that key and refuses to dispatch if it does not match the vault's dispatcher.

Copy `.env.example` to `.env`. Set a funded deployer key, the dedicated dispatcher's public address, and base-unit payroll limits. The token address is prefilled with the official testnet address; verify it and its decimals before deployment. Then run:

```sh
set -a
. ./.env
set +a
cast chain-id --rpc-url https://rpc-test.qday.info
cast code "$QDAY_TUSD8_ADDRESS" --rpc-url https://rpc-test.qday.info
cast call "$QDAY_TUSD8_ADDRESS" "decimals()(uint8)" --rpc-url https://rpc-test.qday.info
./deploy.sh
```

The deployment script refuses to run on any chain other than QDay Aevum Testnet, deploys the direct-settlement vault, and applies its per-payroll and per-day reserve limits. Never commit a populated `.env` file.

After deployment, set `QDAY_VAULT_ADDRESS`, the same tUSD8 address, and the dispatcher's private key in `agent/.env`; set the vault and token addresses in `frontend/.env`. Set `QDAY_AGENT_ENABLED=true` to start automatic due-payroll scanning and dispatch. The agent checks its signer matches the on-chain dispatcher, enforces a configured maximum payroll amount, waits for transaction confirmation, and writes JSONL evidence with transaction hashes and block numbers. `/health` and `/evidence` expose the latest confirmed dispatch, which the frontend links to the explorer.

To enable AI payroll reviews, set `AI_API_KEY`, `AI_BASE_URL`, and `AI_MODEL` in `agent/.env`. The default endpoint and model are OpenAI-compatible; a compatible local endpoint can be configured with `AI_BASE_URL`. The frontend requires explicit consent before sending the payday and aggregate allocation amounts for review. The provider receives worker count, total/smallest/largest allocation, duplicate-recipient count, and any deterministic limit findings—but not recipient addresses or names. Review output is untrusted advice: verify recipients and allocations yourself. The employer must still approve and sign the schedule transaction, and only the separate dispatcher can execute a due payroll. Keep provider keys and dispatcher keys private and never commit `.env` files.

The initial setup notes contained a malformed tUSD8 address. Use the verified address above; the agent and frontend default to 6 decimals, and the deployment script rejects tokens reporting a different decimal count.
