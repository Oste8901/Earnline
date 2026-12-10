import { createPublicClient, getAddress, http, isAddress, parseUnits } from "viem";
import { normalize } from "viem/ens";
import { mainnet } from "viem/chains";

export type RecipientInput = {
  wallet: string;
  amount: string;
};

export type PayrollRecipient = {
  wallet: `0x${string}`;
  amount: bigint;
};

export function parseCsvRows(csv: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;

  for (let i = 0; i < csv.length; i++) {
    const char = csv[i];
    if (char === '"') {
      if (quoted && csv[i + 1] === '"') {
        field += '"';
        i++;
      } else {
        quoted = !quoted;
      }
    } else if (char === "," && !quoted) {
      row.push(field.trim());
      field = "";
    } else if ((char === "\n" || char === "\r") && !quoted) {
      if (char === "\r" && csv[i + 1] === "\n") i++;
      row.push(field.trim());
      if (row.some((value) => value !== "")) rows.push(row);
      row = [];
      field = "";
    } else {
      field += char;
    }
  }

  if (field !== "" || row.length > 0) {
    row.push(field.trim());
    if (row.some((value) => value !== "")) rows.push(row);
  }
  return rows;
}

export function parseRecipientsCsv(csv: string): RecipientInput[] {
  const rows = parseCsvRows(csv);
  if (rows.length === 0) throw new Error("Recipient CSV is empty");

  const first = rows[0].map((value) => value.toLowerCase());
  const walletIndex = first.findIndex((value) => ["wallet", "address", "ens", "recipient"].includes(value));
  const amountIndex = first.findIndex((value) => ["amount", "usdc", "allocation", "pay"].includes(value));
  if (walletIndex < 0 || amountIndex < 0) {
    throw new Error("Recipient CSV requires wallet/address and amount columns");
  }

  return rows.slice(1).map((row) => ({
    wallet: row[walletIndex] ?? "",
    amount: row[amountIndex] ?? "",
  }));
}

export async function resolveRecipientWallet(
  walletOrName: string,
  rpcUrl = process.env.MAINNET_RPC_URL ?? "https://ethereum-rpc.publicnode.com",
): Promise<`0x${string}`> {
  const value = walletOrName.trim();
  if (isAddress(value)) return getAddress(value);
  if (!value.endsWith(".eth")) throw new Error(`Invalid wallet or ENS name: ${value}`);

  const client = createPublicClient({
    chain: mainnet,
    transport: http(rpcUrl),
  });
  const resolved = await client.getEnsAddress({ name: normalize(value) });
  if (!resolved) throw new Error(`ENS name could not be resolved: ${value}`);
  return getAddress(resolved);
}

export async function resolveRecipientRows(
  rows: RecipientInput[],
  rpcUrl?: string,
  tokenDecimals = 6,
): Promise<PayrollRecipient[]> {
  return Promise.all(
    rows.map(async (row) => {
      if (!row.wallet) throw new Error("Recipient wallet is missing");
      const amount = parseUnits(row.amount, tokenDecimals);
      if (amount <= 0n) throw new Error(`Invalid recipient amount: ${row.amount}`);
      return {
        wallet: await resolveRecipientWallet(row.wallet, rpcUrl),
        amount,
      };
    }),
  );
}
