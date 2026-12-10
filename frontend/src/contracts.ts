import {
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  getAddress,
  http,
  isAddress,
  parseAbi,
  type Address,
} from "viem";

export const QDAY_CHAIN_ID = 44_005;
export const QDAY_CHAIN_HEX = "0xabe5";

export const qdayRpcUrl = import.meta.env.VITE_QDAY_RPC_URL || "https://rpc-test.qday.info";
export const qdayExplorerUrl = import.meta.env.VITE_QDAY_EXPLORER_URL || "https://explorer-test.qday.info";
export const tokenDecimals = Number(import.meta.env.VITE_QDAY_TUSD8_DECIMALS ?? 6);
export const apiBase = (import.meta.env.VITE_AGENT_API_URL || "/api").replace(/\/+$/, "");

export const configuredTokenAddress: Address | null =
  import.meta.env.VITE_QDAY_TUSD8_ADDRESS && isAddress(import.meta.env.VITE_QDAY_TUSD8_ADDRESS)
    ? getAddress(import.meta.env.VITE_QDAY_TUSD8_ADDRESS)
    : null;

export const configuredVaultAddress: Address | null =
  import.meta.env.VITE_QDAY_VAULT_ADDRESS && isAddress(import.meta.env.VITE_QDAY_VAULT_ADDRESS)
    ? getAddress(import.meta.env.VITE_QDAY_VAULT_ADDRESS)
    : null;

export const qday = defineChain({
  id: QDAY_CHAIN_ID,
  name: "QDay Aevum Testnet",
  nativeCurrency: { name: "tQDAY", symbol: "tQDAY", decimals: 18 },
  rpcUrls: { default: { http: [qdayRpcUrl] } },
  blockExplorers: {
    default: {
      name: "QDay Explorer",
      url: qdayExplorerUrl,
    },
  },
});

export const publicClient = createPublicClient({
  chain: qday,
  transport: http(qdayRpcUrl),
});

export function getWalletClient(account: Address) {
  if (!window.ethereum) {
    throw new Error("Install a QDay-compatible wallet such as MetaMask");
  }
  return createWalletClient({
    account,
    chain: qday,
    transport: custom(window.ethereum),
  });
}

export const tokenAbi = parseAbi([
  "function approve(address spender,uint256 amount) returns (bool)",
  "function allowance(address owner,address spender) view returns (uint256)",
  "function balanceOf(address owner) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
]);

export const vaultAbi = parseAbi([
  "function owner() view returns (address)",
  "function pendingOwner() view returns (address)",
  "function dispatcher() view returns (address)",
  "function cash() view returns (address)",
  "function payrollCount() view returns (uint256)",
  "function maxPayrollReserve() view returns (uint128)",
  "function dailyPayrollLimit() view returns (uint128)",
  "function scheduledForDay(uint64 payDayBucket) view returns (uint128)",
  "function payrolls(uint256) view returns (address employer,uint64 payDay,uint128 reserve,uint256 adapterReceipt,uint8 stage)",
  "function workerCount(uint256 payrollId) view returns (uint256)",
  "function workerAt(uint256 payrollId,uint256 index) view returns (address wallet,uint128 amount)",
  "function schedulePayroll(uint64 payDay,(address wallet,uint128 amount)[] workers) returns (uint256 payrollId)",
  "function withdrawPayroll(uint256 payrollId)",
  "function deliverPayroll(uint256 payrollId)",
  "function replaceDispatcher(address newDispatcher)",
  "function setPayrollLimits(uint128 maxPayrollReserve_,uint128 dailyPayrollLimit_)",
  "function reassignControl(address newController)",
  "function acceptOwnership()",
]);

export type PlanStage = "Vacant" | "Awaiting" | "Completed" | "Cancelled";

const STAGE_NAMES: PlanStage[] = ["Vacant", "Awaiting", "Completed", "Cancelled"];

export type WorkerAllocation = {
  wallet: Address;
  amount: bigint;
};

export type OnChainPayroll = {
  id: number;
  employer: Address;
  payDay: number;
  reserve: bigint;
  stage: PlanStage;
  workers: WorkerAllocation[];
};

export type VaultSummary = {
  owner: Address;
  pendingOwner: Address;
  dispatcher: Address;
  cash: Address;
  payrollCount: number;
  maxPayrollReserve: bigint;
  dailyPayrollLimit: bigint;
  tokenSymbol: string;
  tokenDecimals: number;
};

export type WalletBalances = {
  nativeBalance: bigint;
  tokenBalance: bigint;
  tokenAllowance: bigint;
};

export type AgentEvidenceItem = {
  payrollId: number;
  reserve?: string;
  transactionHash: string;
  blockNumber: string;
  confirmedAt?: string;
};

export type AiPayrollReview = {
  model: string;
  reviewedAt: string;
  recommendation: "ready_for_employer_review" | "needs_attention";
  summary: string;
  concerns: string[];
  suggestions: string[];
  limitations: string[];
};

export async function loadVaultSummary(): Promise<VaultSummary | null> {
  if (!configuredVaultAddress || !configuredTokenAddress) return null;
  const [owner, pendingOwner, dispatcher, cash, count, maxPayrollReserve, dailyPayrollLimit, symbol, decimals] =
    await Promise.all([
      publicClient.readContract({ address: configuredVaultAddress, abi: vaultAbi, functionName: "owner" }),
      publicClient.readContract({ address: configuredVaultAddress, abi: vaultAbi, functionName: "pendingOwner" }),
      publicClient.readContract({ address: configuredVaultAddress, abi: vaultAbi, functionName: "dispatcher" }),
      publicClient.readContract({ address: configuredVaultAddress, abi: vaultAbi, functionName: "cash" }),
      publicClient.readContract({ address: configuredVaultAddress, abi: vaultAbi, functionName: "payrollCount" }),
      publicClient.readContract({ address: configuredVaultAddress, abi: vaultAbi, functionName: "maxPayrollReserve" }),
      publicClient.readContract({ address: configuredVaultAddress, abi: vaultAbi, functionName: "dailyPayrollLimit" }),
      publicClient.readContract({ address: configuredTokenAddress, abi: tokenAbi, functionName: "symbol" }),
      publicClient.readContract({ address: configuredTokenAddress, abi: tokenAbi, functionName: "decimals" }),
    ]);

  return {
    owner,
    pendingOwner,
    dispatcher,
    cash,
    payrollCount: Number(count),
    maxPayrollReserve,
    dailyPayrollLimit,
    tokenSymbol: symbol,
    tokenDecimals: Number(decimals),
  };
}

export async function loadWalletBalances(account: Address): Promise<WalletBalances | null> {
  if (!configuredVaultAddress || !configuredTokenAddress) return null;
  const [nativeBalance, tokenBalance, tokenAllowance] = await Promise.all([
    publicClient.getBalance({ address: account }),
    publicClient.readContract({
      address: configuredTokenAddress,
      abi: tokenAbi,
      functionName: "balanceOf",
      args: [account],
    }),
    publicClient.readContract({
      address: configuredTokenAddress,
      abi: tokenAbi,
      functionName: "allowance",
      args: [account, configuredVaultAddress],
    }),
  ]);
  return { nativeBalance, tokenBalance, tokenAllowance };
}

export async function loadScheduledForDay(payDaySeconds: number): Promise<bigint> {
  if (!configuredVaultAddress || !Number.isFinite(payDaySeconds) || payDaySeconds <= 0) return 0n;
  const bucket = BigInt(Math.floor(payDaySeconds / 86_400));
  return publicClient.readContract({
    address: configuredVaultAddress,
    abi: vaultAbi,
    functionName: "scheduledForDay",
    args: [bucket],
  });
}

export async function loadAllPayrolls(limit = 50): Promise<OnChainPayroll[]> {
  if (!configuredVaultAddress) return [];
  const count = Number(
    await publicClient.readContract({
      address: configuredVaultAddress,
      abi: vaultAbi,
      functionName: "payrollCount",
    }),
  );
  if (count === 0) return [];

  const start = Math.max(1, count - limit + 1);
  const ids: number[] = [];
  for (let id = count; id >= start; id--) ids.push(id);

  const plans = await Promise.all(
    ids.map(async (id) => {
      const [employer, payDay, reserve, , stageIndex] = await publicClient.readContract({
        address: configuredVaultAddress,
        abi: vaultAbi,
        functionName: "payrolls",
        args: [BigInt(id)],
      });
      const wCount = Number(
        await publicClient.readContract({
          address: configuredVaultAddress,
          abi: vaultAbi,
          functionName: "workerCount",
          args: [BigInt(id)],
        }),
      );
      const workers = await Promise.all(
        Array.from({ length: wCount }, async (_, index) => {
          const [wallet, amount] = await publicClient.readContract({
            address: configuredVaultAddress,
            abi: vaultAbi,
            functionName: "workerAt",
            args: [BigInt(id), BigInt(index)],
          });
          return { wallet, amount };
        }),
      );
      return {
        id,
        employer,
        payDay: Number(payDay),
        reserve,
        stage: STAGE_NAMES[stageIndex] ?? "Vacant",
        workers,
      };
    }),
  );
  return plans;
}

export function txUrl(hash: string): string {
  return `${qdayExplorerUrl}/tx/${hash}`;
}

export function addressUrl(address: string): string {
  return `${qdayExplorerUrl}/address/${address}`;
}

export function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}
