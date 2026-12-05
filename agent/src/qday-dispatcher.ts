import {
  createPublicClient,
  createWalletClient,
  defineChain,
  getAddress,
  http,
  isAddress,
  parseAbi,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { PayrollDispatcher, ScheduledPayroll } from "./payroll-cron.js";

const qdayTestnet = defineChain({
  id: 44_005,
  name: "QDay Aevum Testnet",
  nativeCurrency: { name: "tQDAY", symbol: "tQDAY", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc-test.qday.info"] } },
  blockExplorers: { default: { name: "QDay Explorer", url: "https://explorer-test.qday.info" } },
});

const vaultAbi = parseAbi([
  "function dispatcher() view returns (address)",
  "function payrollCount() view returns (uint256)",
  "function payrolls(uint256) view returns (address employer,uint64 payDay,uint128 reserve,uint256 adapterReceipt,uint8 stage)",
  "function deliverPayroll(uint256 payrollId)",
]);

export type QdayExecutionReceipt = {
  payrollId: number;
  reserve: bigint;
  transactionHash: Hex;
  blockNumber: bigint;
};

export function createQdayDispatcher(
  env: NodeJS.ProcessEnv,
  onReceipt: (receipt: QdayExecutionReceipt) => void,
): { getDuePayrolls: () => Promise<ScheduledPayroll[]>; dispatch: PayrollDispatcher } {
  const rpcUrl = env.QDAY_RPC_URL ?? "https://rpc-test.qday.info";
  const vaultAddress = env.QDAY_VAULT_ADDRESS;
  const privateKey = env.QDAY_DISPATCHER_PRIVATE_KEY;
  const maxPayrollAmount = env.QDAY_MAX_PAYROLL_AMOUNT;

  if (!vaultAddress || !isAddress(vaultAddress)) {
    throw new Error("QDAY_VAULT_ADDRESS must be a valid deployed vault address");
  }
  if (!privateKey || !/^0x[0-9a-fA-F]{64}$/.test(privateKey)) {
    throw new Error("QDAY_DISPATCHER_PRIVATE_KEY must be a 32-byte hex key");
  }
  if (!maxPayrollAmount || !/^[1-9]\d*$/.test(maxPayrollAmount)) {
    throw new Error("QDAY_MAX_PAYROLL_AMOUNT must be a positive base-unit integer");
  }

  const account = privateKeyToAccount(privateKey as Hex);
  const publicClient = createPublicClient({ chain: qdayTestnet, transport: http(rpcUrl) });
  const walletClient = createWalletClient({
    account,
    chain: qdayTestnet,
    transport: http(rpcUrl),
  });
  const address = getAddress(vaultAddress);
  const configuredMaxPayroll = BigInt(maxPayrollAmount);
  if (configuredMaxPayroll > (1n << 128n) - 1n) {
    throw new Error("QDAY_MAX_PAYROLL_AMOUNT exceeds the vault's uint128 maximum");
  }
  const scanLimit = Number(env.QDAY_SCAN_LIMIT ?? 500);

  if (!Number.isSafeInteger(scanLimit) || scanLimit < 1 || scanLimit > 10_000) {
    throw new Error("QDAY_SCAN_LIMIT must be an integer from 1 to 10000");
  }

  async function getDuePayrolls(): Promise<ScheduledPayroll[]> {
    const chainId = await publicClient.getChainId();
    if (chainId !== qdayTestnet.id) {
      throw new Error(`QDay RPC returned chain ${chainId}; expected ${qdayTestnet.id}`);
    }

    const count = await publicClient.readContract({
      address,
      abi: vaultAbi,
      functionName: "payrollCount",
    });
    if (count > BigInt(scanLimit)) {
      throw new Error(
        `Payroll count ${count} exceeds QDAY_SCAN_LIMIT ${scanLimit}; increase the explicit scan limit`,
      );
    }

    const now = BigInt(Math.floor(Date.now() / 1000));
    const due: ScheduledPayroll[] = [];
    for (let id = 1n; id <= count; id++) {
      const [, payDay, reserve, , stage] = await publicClient.readContract({
        address,
        abi: vaultAbi,
        functionName: "payrolls",
        args: [id],
      });
      if (stage === 1 && BigInt(payDay) <= now) {
        due.push({ id: Number(id), payDay: Number(payDay), reserve, stage: "awaiting" });
      }
    }
    return due;
  }

  const dispatch: PayrollDispatcher = async (payroll) => {
    if (payroll.reserve === undefined) {
      throw new Error(`Payroll ${payroll.id} is missing its reserve amount`);
    }
    if (payroll.reserve > configuredMaxPayroll) {
      throw new Error(
        `Payroll ${payroll.id} reserve ${payroll.reserve} exceeds QDAY_MAX_PAYROLL_AMOUNT ${configuredMaxPayroll}`,
      );
    }

    const configuredDispatcher = await publicClient.readContract({
      address,
      abi: vaultAbi,
      functionName: "dispatcher",
    });
    if (configuredDispatcher.toLowerCase() !== account.address.toLowerCase()) {
      throw new Error(
        `Agent ${account.address} is not the vault dispatcher (${configuredDispatcher})`,
      );
    }

    const transactionHash = await walletClient.writeContract({
      address,
      abi: vaultAbi,
      functionName: "deliverPayroll",
      args: [BigInt(payroll.id)],
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash: transactionHash });
    if (receipt.status !== "success") {
      throw new Error(`Payroll ${payroll.id} dispatch reverted in ${transactionHash}`);
    }

    const [, , , , stage] = await publicClient.readContract({
      address,
      abi: vaultAbi,
      functionName: "payrolls",
      args: [BigInt(payroll.id)],
    });
    if (stage !== 2) {
      throw new Error(`Payroll ${payroll.id} transaction succeeded but its stage is ${stage}`);
    }

    onReceipt({
      payrollId: payroll.id,
      reserve: payroll.reserve,
      transactionHash,
      blockNumber: receipt.blockNumber,
    });
  };

  return { getDuePayrolls, dispatch };
}
