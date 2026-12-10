import { createPublicClient, getAddress, http, isAddress, parseUnits } from "viem";
import { mainnet } from "viem/chains";
import { normalize } from "viem/ens";

export const config = {
  runtime: "nodejs",
};

type Req = { method?: string; body?: { csv?: unknown } };
type Res = { status(code: number): Res; json(body: unknown): void };

function parseCsvRows(csv: string): string[][] {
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
      if (row.some((v) => v !== "")) rows.push(row);
      row = [];
      field = "";
    } else {
      field += char;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field.trim());
    if (row.some((v) => v !== "")) rows.push(row);
  }
  return rows;
}

export default async function handler(req: Req, res: Res) {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  try {
    const csv = typeof req.body?.csv === "string" ? req.body.csv : "";
    const rows = parseCsvRows(csv);
    if (rows.length === 0) throw new Error("Recipient CSV is empty");

    const first = rows[0].map((v) => v.toLowerCase());
    const walletIndex = first.findIndex((v) => ["wallet", "address", "ens", "recipient"].includes(v));
    const amountIndex = first.findIndex((v) => ["amount", "usdc", "allocation", "pay"].includes(v));
    if (walletIndex < 0 || amountIndex < 0) {
      throw new Error("Recipient CSV requires wallet/address and amount columns");
    }

    const tokenDecimals = Number(process.env.QDAY_TUSD8_DECIMALS ?? process.env.VITE_QDAY_TUSD8_DECIMALS ?? 6);
    if (!Number.isInteger(tokenDecimals) || tokenDecimals < 0 || tokenDecimals > 18) {
      throw new Error("QDAY_TUSD8_DECIMALS must be an integer from 0 to 18");
    }

    const ensClient = createPublicClient({
      chain: mainnet,
      transport: http(process.env.MAINNET_RPC_URL || "https://ethereum-rpc.publicnode.com"),
    });

    const recipients = await Promise.all(
      rows.slice(1).map(async (row) => {
        const rawWallet = (row[walletIndex] ?? "").trim();
        const rawAmount = (row[amountIndex] ?? "").trim();
        if (!rawWallet) throw new Error("Recipient wallet is missing");

        const amount = parseUnits(rawAmount, tokenDecimals);
        if (amount <= 0n) throw new Error(`Invalid recipient amount: ${rawAmount}`);

        let wallet: string;
        if (isAddress(rawWallet)) {
          wallet = getAddress(rawWallet);
        } else if (rawWallet.endsWith(".eth")) {
          const resolved = await ensClient.getEnsAddress({ name: normalize(rawWallet) });
          if (!resolved) throw new Error(`ENS name could not be resolved: ${rawWallet}`);
          wallet = getAddress(resolved);
        } else {
          throw new Error(`Invalid wallet or ENS name: ${rawWallet}`);
        }

        return { wallet, amount: amount.toString() };
      }),
    );

    res.status(200).json({ recipients });
  } catch (error) {
    res.status(400).json({
      error: error instanceof Error ? error.message : "Could not parse recipients",
    });
  }
}
