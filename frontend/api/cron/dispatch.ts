import { createPublicClient, createWalletClient, defineChain, getAddress, http, isAddress, parseAbi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

export const config = {
  runtime: "nodejs",
};

type Req = { method?: string };
type Res = { status(code: number): Res; json(body: unknown): void };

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

export default async function handler(_req: Req, res: Res) {
  if (process.env.QDAY_AGENT_ENABLED !== "true") {
    res.status(200).json({ skipped: true, reason: "QDAY_AGENT_ENABLED is not true" });
    return;
  }

  const rpcUrl = process.env.QDAY_RPC_URL || "https://rpc-test.qday.info";
  const vaultEnv = process.env.QDAY_VAULT_ADDRESS || "";
  const privateKey = process.env.QDAY_DISPATCHER_PRIVATE_KEY || "";
  const maxPayrollEnv = process.env.QDAY_MAX_PAYROLL_AMOUNT || "";

  if (!isAddress(vaultEnv) || !/^0x[0-9a-fA-F]{64}$/.test(privateKey) || !/^[1-9]\d*$/.test(maxPayrollEnv)) {
    res.status(500).json({ error: "Dispatcher environment variables are incomplete" });
    return;
  }

  try {
    const account = privateKeyToAccount(privateKey as Hex);
    const publicClient = createPublicClient({ chain: qdayTestnet, transport: http(rpcUrl) });
    const walletClient = createWalletClient({ account, chain: qdayTestnet, transport: http(rpcUrl) });
    const vaultAddress = getAddress(vaultEnv);
    const maxPayroll = BigInt(maxPayrollEnv);

    const configuredDispatcher = await publicClient.readContract({
      address: vaultAddress,
      abi: vaultAbi,
      functionName: "dispatcher",
    });
    if (configuredDispatcher.toLowerCase() !== account.address.toLowerCase()) {
      res.status(500).json({ error: `Signer ${account.address} != vault dispatcher ${configuredDispatcher}` });
      return;
    }

    const count = await publicClient.readContract({
      address: vaultAddress,
      abi: vaultAbi,
      functionName: "payrollCount",
    });
    const now = BigInt(Math.floor(Date.now() / 1000));
    const dispatched: { payrollId: number; transactionHash: string; blockNumber: string }[] = [];

    for (let id = 1n; id <= count; id++) {
      const [, payDay, reserve, , stage] = await publicClient.readContract({
        address: vaultAddress,
        abi: vaultAbi,
        functionName: "payrolls",
        args: [id],
      });
      if (stage === 1 && BigInt(payDay) <= now && reserve <= maxPayroll) {
        const hash = await walletClient.writeContract({
          address: vaultAddress,
          abi: vaultAbi,
          functionName: "deliverPayroll",
          args: [id],
        });
        const receipt = await publicClient.waitForTransactionReceipt({ hash });
        if (receipt.status === "success") {
          dispatched.push({
            payrollId: Number(id),
            transactionHash: hash,
            blockNumber: receipt.blockNumber.toString(),
          });
        }
      }
    }

    res.status(200).json({ ok: true, scanned: Number(count), dispatched });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : "Dispatch cron failed" });
  }
}
