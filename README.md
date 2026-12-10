# Earnline

**Earnline** is an AI-native, non-custodial on-chain payroll platform deployed on **QDay Aevum Testnet**. Employers can draft and edit payrolls in plain English using the **AI Payroll Copilot**, resolve ENS names automatically, review allocations, and lock funds into an audited-pattern on-chain vault. A dedicated dispatcher agent automatically releases funds on payday, while employers retain full wallet custody and can cancel/withdraw awaiting batches before payday.

- **Live App (Vercel):** https://earnline-payroll.vercel.app
- **Network:** QDay Aevum Testnet (Chain ID `44005`)
- **Deployed `EarnlineVault`:** [`0xa57b4E62b857dAEc2c177AA87C75Bf2Cc008BA33`](https://explorer-test.qday.info/address/0xa57b4E62b857dAEc2c177AA87C75Bf2Cc008BA33)
- **Payroll Asset (`tUSD8`, 6 decimals):** [`0x456569838f1d43009A91ebA4263147Afd7233483`](https://explorer-test.qday.info/address/0x456569838f1d43009A91ebA4263147Afd7233483)

---

## Core Product Features

### 1. AI Payroll Copilot (`✦ AI Copilot` Page)
- Dedicated ChatGPT-style conversational interface to **draft and edit payrolls in plain English** (e.g., *"Pay vitalik.eth 500 tUSD8 and nick.eth 750 tUSD8 tomorrow at 9am"* or *"Give everyone a 10% bonus"*).
- Multi-turn editing in place, automatic Ethereum mainnet **ENS resolution**, deterministic validation against vault limits, and one-click wallet signing from the inline draft bar.
- **Non-custodial by design:** The AI has zero access to private keys and can never sign or submit transactions (`canSignTransactions: false`). Every transaction requires explicit employer wallet approval.

### 2. Full 5-Page Payroll Workspace
- **`✦ AI Copilot`:** Conversational payroll drafting with realistic ENS prompt starters and inline signing bar.
- **`Schedule Payroll`:** Interactive Row Builder + `.csv` file upload/paste, payday presets (`+5m`, `+1h`, `+1d`, `+7d`), live daily cap usage (`scheduledForDay`), pre-flight balance & limit checks, smart `approve()` skipping when allowance is sufficient, and optional privacy-preserving **AI Advisory Review** (checks aggregate totals only—never sends worker names or addresses).
- **`Payrolls`:** Live on-chain explorer reading all batches from `EarnlineVault` with status filters (`All`, `Awaiting`, `Due Now`, `Completed`, `Cancelled`), live countdowns, expandable worker allocations, employer **Withdraw & Cancel** (`withdrawPayroll`), and dispatcher **Deliver Now** (`deliverPayroll`).
- **`Agent & Evidence`:** Live dispatcher status and confirmed on-chain execution history linked to QDay Explorer.
- **`Vault Admin`:** On-chain governance for the vault controller—update per-payroll and daily reserve caps (`setPayrollLimits`), rotate the dispatcher (`replaceDispatcher`), and initiate/accept 2-step ownership transfer (`Ownable2Step`).

### 3. On-Chain Vault & Autonomous Dispatcher
- Exact-transfer ERC-20 reserve accounting using OpenZeppelin `Ownable2Step`, `ReentrancyGuard`, and `SafeERC20`.
- Enforces owner-configured per-payroll and per-day reserve caps (`maxPayrollReserve`, `dailyPayrollLimit`).
- Returns any adapter surplus above the reserve to the employer and divides any shortfall proportionally across workers.
- Autonomous dispatcher agent scans due batches, verifies its signer matches `vault.dispatcher()`, executes `deliverPayroll(payrollId)`, and exposes verifiable transaction evidence via `/api/evidence`.

---

## Repository Structure

```text
├── src/
│   ├── EarnlineVault.sol          # Core scheduled payroll vault + IHarvestAdapter boundary
│   ├── StablePoolHarvester.sol    # Local Uniswap V4 USDC/USDT yield adapter prototype
│   ├── CrosslinkBridgeRelay.sol   # Source-chain Gateway bridge relay prototype
│   └── CrosslinkPayoutDock.sol    # Destination-chain signature-verified payout prototype
├── script/
│   └── DeployEarnline.s.sol       # QDay Aevum Testnet (44005) deployment script
├── test/                          # Foundry test suites (13 tests)
├── agent/                         # Standalone Express + Cron dispatcher & AI service
└── frontend/                      # React + Vite + Viem app & Vercel serverless API routes (/api/*)
```

> **Prototype Note:** `StablePoolHarvester.sol`, `CrosslinkBridgeRelay.sol`, and `CrosslinkPayoutDock.sol` are locally tested Foundry prototypes and are intentionally excluded from the QDay direct-settlement deployment (`harvestAdapter = address(0)`).

---

## Contract Interface (`EarnlineVault.sol`)

- `schedulePayroll(uint64 payDay, Worker[] calldata workers)` — Transfers the exact sum of worker allocations into the vault and schedules the batch (1–64 workers, nonzero addresses other than the vault, combined max `2^128 - 1` base units).
- `deliverPayroll(uint256 payrollId)` — Callable only by `dispatcher` once `block.timestamp >= payDay`.
- `withdrawPayroll(uint256 payrollId)` — Lets the batch's `employer` cancel and recover funds before payday.
- `workerCount(uint256 payrollId)` / `workerAt(uint256 payrollId, uint256 index)` — Read stored worker allocations.
- `setPayrollLimits(uint128 maxPayrollReserve_, uint128 dailyPayrollLimit_)` — Owner-only cap configuration.
- `replaceDispatcher(address newDispatcher)` — Owner-only dispatcher rotation.
- `reassignControl(address newController)` / `acceptOwnership()` — Two-step ownership transfer.

---

## Build & Test

### Smart Contracts (Foundry)
```sh
forge build
forge test
forge fmt --check
```

### Agent (Node.js + TypeScript)
```sh
cd agent
npm install
npm test
npx tsc --noEmit
```

### Frontend (React + Vite)
```sh
cd frontend
npm install
npm run build
```

---

## Running Locally

1. **Configure environment files** (copy `.env.example` in root, `agent/`, and `frontend/` to `.env` — never commit populated `.env` files).
2. **Start the agent** (port `3001`):
   ```sh
   cd agent
   npm run dev
   ```
3. **Start the frontend** (port `5173`, proxies `/api/*` to `http://localhost:3001`):
   ```sh
   cd frontend
   npm run dev
   ```

### AI Provider Configuration
Both `agent/.env` and Vercel support any **OpenAI-compatible** `/chat/completions` endpoint (e.g., Groq, OpenAI, OpenRouter, Gemini OpenAI-compatible, or local Ollama):

```env
AI_API_KEY=<your-api-key>
AI_BASE_URL=https://api.groq.com/openai/v1
AI_MODEL=openai/gpt-oss-120b
```

---

## Deploying Contracts to QDay Aevum Testnet

QDay Aevum Testnet (chain ID `44005`) uses `tUSD8` (`0x456569838f1d43009A91ebA4263147Afd7233483`), which reports **6 decimals** on-chain. The deployment script verifies both chain ID (`44005`) and `decimals() == 6` before deploying.

```sh
set -a
. ./.env
set +a
./deploy.sh
```

---

## Full-Stack Vercel Deployment

`frontend/` includes [vercel.json](frontend/vercel.json) and serverless Node.js API routes under `frontend/api/`:
- `GET /api/health` — Agent health and chain status
- `GET /api/evidence` — On-chain `PayrollDelivered` event logs from QDay (chunked within QDay RPC's 1,000-block limit)
- `GET /api/ai/status` — AI provider readiness
- `POST /api/ai/payroll-chat` — Natural-language AI Payroll Copilot drafting & editing
- `POST /api/ai/payroll-review` — Privacy-preserving aggregate AI advisory review
- `POST /api/recipients/csv` — CSV parsing + Ethereum mainnet ENS resolution
- `GET /api/cron/dispatch` — Automated due-payroll dispatcher wired to Vercel Cron

Deploy from `frontend/`:
```sh
cd frontend
vercel --prod
```

Required Vercel environment variables: `VITE_QDAY_RPC_URL`, `VITE_QDAY_EXPLORER_URL`, `VITE_QDAY_TUSD8_ADDRESS`, `VITE_QDAY_TUSD8_DECIMALS`, `VITE_QDAY_VAULT_ADDRESS`, `QDAY_RPC_URL`, `QDAY_VAULT_ADDRESS`, `QDAY_DISPATCHER_PRIVATE_KEY`, `QDAY_AGENT_ENABLED`, `QDAY_MAX_PAYROLL_AMOUNT`, `QDAY_TUSD8_DECIMALS`, `MAINNET_RPC_URL`, `AI_API_KEY`, `AI_BASE_URL`, `AI_MODEL`.
