import { formatUnits, getAddress, isAddress, parseUnits } from "viem";
import { resolveRecipientWallet } from "./recipients.js";
import { AiReviewError } from "./ai-payroll-review.js";

export type ChatMessage = {
  role: "user" | "assistant";
  content: string;
};

export type DraftWorkerInput = {
  wallet: string;
  amount: string;
  label?: string;
};

export type ResolvedDraftWorker = {
  inputWallet: string;
  wallet: string | null;
  amountHuman: string;
  amountBaseUnits: string | null;
  label?: string;
  error?: string;
};

export type PayrollChatResult = {
  model: string;
  reply: string;
  payDayIso: string | null;
  payDaySeconds: number | null;
  workers: ResolvedDraftWorker[];
  totalHuman: string;
  totalBaseUnits: string;
  changesSummary: string[];
  warnings: string[];
  readyToSchedule: boolean;
  canSignTransactions: false;
};

const MAX_WORKERS = 64;
const MAX_MESSAGES = 20;

export async function chatDraftPayrollWithAi(
  env: NodeJS.ProcessEnv,
  input: {
    messages: ChatMessage[];
    currentDraft?: { payDayIso?: string | null; workers?: DraftWorkerInput[] };
    nowIso?: string;
  },
  fetcher: typeof fetch = fetch,
  resolveWallet: (walletOrName: string, rpcUrl?: string) => Promise<`0x${string}`> = resolveRecipientWallet,
): Promise<PayrollChatResult> {
  const apiKey = env.AI_API_KEY?.trim();
  if (!apiKey) throw new AiReviewError("AI payroll copilot is not configured (missing AI_API_KEY)", 503);

  const baseUrl = (env.AI_BASE_URL?.trim() || "https://api.openai.com/v1").replace(/\/+$/, "");
  const model = env.AI_MODEL?.trim() || "gpt-4o-mini";
  const tokenDecimals = Number(env.QDAY_TUSD8_DECIMALS ?? 6);
  const maxPayrollAmount = env.QDAY_MAX_PAYROLL_AMOUNT?.trim();

  if (!Array.isArray(input.messages) || input.messages.length === 0) {
    throw new AiReviewError("At least one chat message is required", 400);
  }

  const trimmedMessages = input.messages
    .slice(-MAX_MESSAGES)
    .filter(
      (m): m is ChatMessage =>
        (m?.role === "user" || m?.role === "assistant")
        && typeof m.content === "string"
        && m.content.trim().length > 0,
    )
    .map((m) => ({ role: m.role, content: m.content.trim().slice(0, 2_000) }));

  if (trimmedMessages.length === 0) {
    throw new AiReviewError("Chat message content cannot be empty", 400);
  }

  const nowIso = input.nowIso && Number.isFinite(Date.parse(input.nowIso))
    ? new Date(input.nowIso).toISOString()
    : new Date().toISOString();

  const currentDraft = {
    payDayIso: input.currentDraft?.payDayIso ?? null,
    workers: Array.isArray(input.currentDraft?.workers)
      ? input.currentDraft.workers.slice(0, MAX_WORKERS).map((w) => ({
          wallet: String(w.wallet ?? "").trim(),
          amount: String(w.amount ?? "").trim(),
          ...(w.label ? { label: String(w.label).trim() } : {}),
        }))
      : [],
  };

  const systemPrompt = [
    "You are Earnline's AI Payroll Copilot for QDay Aevum Testnet (token: tUSD8, 6 decimals, max 64 workers).",
    `Current UTC time: ${nowIso}.`,
    `Current payroll draft JSON: ${JSON.stringify(currentDraft)}.`,
    "Your job is to interpret the employer's natural-language instructions to create or edit the payroll draft (workers, human tUSD8 amounts, and payday).",
    "You CANNOT sign, approve, or submit blockchain transactions; the employer always reviews and signs in their wallet.",
    "Rules:",
    "- Always return ONLY valid JSON with keys: reply (string), payDayIso (ISO-8601 UTC string or null), workers (array of {wallet, amount, label?}), changesSummary (array of short strings), warnings (array of short strings).",
    "- Keep existing workers/payDayIso from the current draft unless the user asks to change, add, adjust, or remove them. When editing existing workers (such as applying a bonus or percentage change), modify them in place — NEVER duplicate existing workers.",
    "- 'amount' must be a plain positive decimal string in human tUSD8 units (e.g. '500' or '1250.50', never commas or symbols).",
    "- 'wallet' must be a 0x address or .eth ENS name from the user/draft. Never invent fake private keys or random addresses; if a user only gives a person's name without an address/ENS, keep wallet as empty string '' and add a warning asking for their wallet or ENS.",
    "- Resolve relative times (like 'in 15 minutes', 'tomorrow at 9am', 'next Friday') using the current UTC time above and output an ISO-8601 UTC string in payDayIso.",
    "- Keep reply concise, clear, and helpful.",
  ].join("\n");

  let response: Response;
  try {
    response = await fetcher(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(25_000),
      body: JSON.stringify({
        model,
        temperature: 0.1,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: systemPrompt },
          ...trimmedMessages,
        ],
      }),
    });
  } catch {
    throw new AiReviewError("Could not reach the configured AI provider", 502);
  }

  if (!response.ok) {
    throw new AiReviewError(`AI provider request failed with HTTP ${response.status}`, 502);
  }

  const payload = (await response.json()) as {
    choices?: { message?: { content?: unknown } }[];
  };
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== "string") {
    throw new AiReviewError("AI provider returned no response content", 502);
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(content) as Record<string, unknown>;
  } catch {
    throw new AiReviewError("AI provider returned invalid JSON", 502);
  }

  const reply = typeof parsed.reply === "string" && parsed.reply.trim()
    ? parsed.reply.trim().slice(0, 1_500)
    : "Updated your payroll draft.";
  const changesSummary = Array.isArray(parsed.changesSummary)
    ? parsed.changesSummary.filter((s): s is string => typeof s === "string" && s.trim().length > 0).slice(0, 10)
    : [];
  const warnings = Array.isArray(parsed.warnings)
    ? parsed.warnings.filter((s): s is string => typeof s === "string" && s.trim().length > 0).slice(0, 10)
    : [];

  let payDayIso: string | null = null;
  let payDaySeconds: number | null = null;
  if (typeof parsed.payDayIso === "string" && parsed.payDayIso.trim()) {
    const ms = Date.parse(parsed.payDayIso);
    if (Number.isFinite(ms)) {
      payDayIso = new Date(ms).toISOString();
      payDaySeconds = Math.floor(ms / 1000);
      if (payDaySeconds <= Math.floor(Date.now() / 1000)) {
        warnings.push("Payday is in the past; pick a future date/time before scheduling.");
      }
    } else {
      warnings.push("Could not parse payday timestamp returned by AI.");
    }
  }

  const rawWorkers = Array.isArray(parsed.workers) ? parsed.workers.slice(0, MAX_WORKERS) : [];
  const resolvedWorkers: ResolvedDraftWorker[] = [];
  let totalBaseUnits = 0n;
  const seenWallets = new Set<string>();
  let duplicates = 0;

  for (const item of rawWorkers) {
    const rec = item as Record<string, unknown>;
    const inputWallet = typeof rec?.wallet === "string" ? rec.wallet.trim() : "";
    const amountHuman = typeof rec?.amount === "string"
      ? rec.amount.trim().replace(/[$,\s]/g, "")
      : typeof rec?.amount === "number"
        ? String(rec.amount)
        : "";
    const label = typeof rec?.label === "string" && rec.label.trim() ? rec.label.trim() : undefined;

    let wallet: string | null = null;
    let amountBaseUnits: string | null = null;
    let error: string | undefined;

    if (!inputWallet) {
      error = "Wallet address or .eth ENS name is missing";
    } else if (isAddress(inputWallet)) {
      if (/^0x0{40}$/i.test(inputWallet)) {
        error = "Zero address is not allowed";
      } else {
        wallet = getAddress(inputWallet);
      }
    } else if (inputWallet.endsWith(".eth")) {
      try {
        wallet = await resolveWallet(inputWallet, env.MAINNET_RPC_URL);
      } catch (err) {
        error = err instanceof Error ? err.message : `Could not resolve ${inputWallet}`;
      }
    } else {
      error = `Invalid wallet or ENS name: ${inputWallet}`;
    }

    if (amountHuman) {
      try {
        const units = parseUnits(amountHuman, tokenDecimals);
        if (units <= 0n) {
          error = error ?? "Amount must be greater than 0";
        } else {
          amountBaseUnits = units.toString();
          totalBaseUnits += units;
        }
      } catch {
        error = error ?? `Invalid amount: ${amountHuman}`;
      }
    } else {
      error = error ?? "Amount is missing";
    }

    if (wallet) {
      const lower = wallet.toLowerCase();
      if (seenWallets.has(lower)) duplicates++;
      seenWallets.add(lower);
    }

    resolvedWorkers.push({
      inputWallet,
      wallet,
      amountHuman,
      amountBaseUnits,
      ...(label ? { label } : {}),
      ...(error ? { error } : {}),
    });
  }

  if (duplicates > 0) {
    warnings.push(`${duplicates} duplicate recipient address(es) detected.`);
  }
  if (maxPayrollAmount && /^[1-9]\d*$/.test(maxPayrollAmount) && totalBaseUnits > BigInt(maxPayrollAmount)) {
    warnings.push("Total exceeds the configured per-payroll limit.");
  }

  const allWorkersValid =
    resolvedWorkers.length > 0 && resolvedWorkers.every((w) => w.wallet !== null && w.amountBaseUnits !== null && !w.error);
  const futurePayDay = payDaySeconds !== null && payDaySeconds > Math.floor(Date.now() / 1000);

  return {
    model,
    reply,
    payDayIso,
    payDaySeconds,
    workers: resolvedWorkers,
    totalHuman: formatUnits(totalBaseUnits, tokenDecimals),
    totalBaseUnits: totalBaseUnits.toString(),
    changesSummary,
    warnings: [...new Set(warnings)],
    readyToSchedule: allWorkersValid && futurePayDay,
    canSignTransactions: false,
  };
}
