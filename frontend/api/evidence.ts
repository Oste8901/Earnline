import { createPublicClient, getAddress, http, isAddress, parseAbi } from "viem";

export const config = {
  runtime: "nodejs",
};

type Req = { method?: string };
type Res = { status(code: number): Res; json(body: unknown): void };

const vaultAbi = parseAbi([
  "event PayrollDelivered(uint256 indexed payrollId, uint256 recovered, uint256 delivered)",
]);

export default async function handler(_req: Req, res: Res) {
  const rpcUrl = process.env.QDAY_RPC_URL || process.env.VITE_QDAY_RPC_URL || "https://rpc-test.qday.info";
  const vaultEnv = process.env.QDAY_VAULT_ADDRESS || process.env.VITE_QDAY_VAULT_ADDRESS || "";
  const qdayAgentEnabled = process.env.QDAY_AGENT_ENABLED === "true";

  if (!isAddress(vaultEnv)) {
    res.status(200).json({
      network: "QDay Aevum Testnet",
      chainId: 44_005,
      qdayAgentEnabled,
      lastExecution: null,
      executions: [],
    });
    return;
  }

  try {
    const client = createPublicClient({ transport: http(rpcUrl) });
    const latestBlock = await client.getBlockNumber();
    const chunkSize = 950n;
    const ranges: { fromBlock: bigint; toBlock: bigint }[] = [];
    for (let i = 0; i < 5; i++) {
      const toBlock = latestBlock - BigInt(i) * chunkSize;
      if (toBlock < 0n) break;
      const fromBlock = toBlock > chunkSize - 1n ? toBlock - (chunkSize - 1n) : 0n;
      ranges.push({ fromBlock, toBlock });
      if (fromBlock === 0n) break;
    }

    const logChunks = await Promise.all(
      ranges.map(({ fromBlock, toBlock }) =>
        client.getLogs({
          address: getAddress(vaultEnv),
          event: vaultAbi[0],
          fromBlock,
          toBlock,
        }),
      ),
    );
    const logs = logChunks.flat();

    const executions = logs
      .map((log) => ({
        network: "QDay Aevum Testnet",
        chainId: 44_005,
        payrollId: Number(log.args.payrollId ?? 0n),
        reserve: (log.args.delivered ?? 0n).toString(),
        transactionHash: log.transactionHash,
        blockNumber: log.blockNumber.toString(),
      }))
      .reverse();

    const lastExecution = executions[0]
      ? {
          payrollId: executions[0].payrollId,
          transactionHash: executions[0].transactionHash,
          blockNumber: executions[0].blockNumber,
        }
      : null;

    res.status(200).json({
      network: "QDay Aevum Testnet",
      chainId: 44_005,
      qdayAgentEnabled,
      lastExecution,
      executions,
    });
  } catch (error) {
    res.status(502).json({
      error: error instanceof Error ? error.message : "Could not load QDay execution evidence",
    });
  }
}
