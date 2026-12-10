import { formatUnits, isAddress } from "viem";

export const config = {
  runtime: "nodejs",
};

type Req = {
  method?: string;
  body?: { workers?: { wallet?: unknown; amount?: unknown }[]; payDaySeconds?: unknown };
};
type Res = { status(code: number): Res; json(body: unknown): void };

const MAX_WORKERS = 64;
const MAX_RESPONSE_TEXT = 1_500;

class ReviewError extends Error {
  constructor(message: string, readonly statusCode: number) {
    super(message);
  }
}

function isText(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= MAX_RESPONSE_TEXT;
}

function isTextList(v: unknown): v is string[] {
  return Array.isArray(v) && v.length <= 8 && v.every(isText);
}

export default async function handler(req: Req, res: Res) {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  try {
    const apiKey = process.env.AI_API_KEY?.trim();
    if (!apiKey) throw new ReviewError("AI payroll review is not configured", 503);

    const baseUrl = (process.env.AI_BASE_URL?.trim() || "https://api.openai.com/v1").replace(/\/+$/, "");
    const model = process.env.AI_MODEL?.trim() || "gpt-4o-mini";
    const tokenDecimals = Number(process.env.QDAY_TUSD8_DECIMALS ?? process.env.VITE_QDAY_TUSD8_DECIMALS ?? 6);
    const maxPayrollAmount = process.env.QDAY_MAX_PAYROLL_AMOUNT?.trim();

    const workers = req.body?.workers;
    const payDaySeconds = req.body?.payDaySeconds;
    if (
      !Array.isArray(workers) ||
      workers.length === 0 ||
      workers.length > MAX_WORKERS ||
      typeof payDaySeconds !== "number" ||
      !Number.isSafeInteger(payDaySeconds) ||
      payDaySeconds <= Math.floor(Date.now() / 1000)
    ) {
      throw new ReviewError("Expected valid workers and a future payday timestamp", 400);
    }

    const recipients = new Set<string>();
    const allocations: bigint[] = [];
    let repeatedRecipientCount = 0;

    for (const w of workers) {
      if (typeof w?.wallet !== "string" || !isAddress(w.wallet) || /^0x0{40}$/i.test(w.wallet)) {
        throw new ReviewError("Every payroll worker must have a valid, nonzero address", 400);
      }
      if (typeof w.amount !== "string" || w.amount.length > 39 || !/^[1-9]\d*$/.test(w.amount)) {
        throw new ReviewError("Every worker amount must be a positive integer in token base units", 400);
      }
      const key = w.wallet.toLowerCase();
      if (recipients.has(key)) repeatedRecipientCount++;
      recipients.add(key);
      allocations.push(BigInt(w.amount));
    }

    const total = allocations.reduce((s, a) => s + a, 0n);
    if (total > (1n << 128n) - 1n) {
      throw new ReviewError("Payroll total exceeds the contract's uint128 limit", 400);
    }

    const findings: string[] = [];
    if (repeatedRecipientCount > 0) {
      findings.push(`${repeatedRecipientCount} recipient address occurrence(s) are duplicated.`);
    }
    if (maxPayrollAmount && /^[1-9]\d*$/.test(maxPayrollAmount) && total > BigInt(maxPayrollAmount)) {
      findings.push("Payroll total exceeds the configured agent maximum.");
    }
    if (workers.length === 1) findings.push("This payroll has only one recipient.");

    const sorted = [...allocations].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const snapshot = {
      workerCount: workers.length,
      totalAmount: formatUnits(total, tokenDecimals),
      smallestAllocation: formatUnits(sorted[0], tokenDecimals),
      largestAllocation: formatUnits(sorted[sorted.length - 1], tokenDecimals),
      repeatedRecipientCount,
      payDay: new Date(payDaySeconds * 1000).toISOString(),
      tokenSymbol: "tUSD8",
      tokenDecimals,
      deterministicFindings: findings,
    };

    const aiResponse = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(20_000),
      body: JSON.stringify({
        model,
        temperature: 0.1,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content:
              "You are Earnline's payroll review assistant. Review only the supplied aggregate and deterministic checks. Do not invent facts or addresses. You cannot authorize or execute payments. Return only JSON with recommendation (ready_for_employer_review or needs_attention), summary, concerns (array of strings), and suggestions (array of strings). Recommend needs_attention when deterministic findings raise an issue; otherwise use ready_for_employer_review. Mention uncertainty plainly.",
          },
          { role: "user", content: JSON.stringify(snapshot) },
        ],
      }),
    });

    if (!aiResponse.ok) {
      throw new ReviewError(`AI provider request failed with HTTP ${aiResponse.status}`, 502);
    }

    const payload = (await aiResponse.json()) as {
      choices?: { message?: { content?: unknown } }[];
    };
    const content = payload?.choices?.[0]?.message?.content;
    if (typeof content !== "string") throw new ReviewError("AI provider returned no review content", 502);

    const parsed = JSON.parse(content) as Record<string, unknown>;
    if (
      (parsed.recommendation !== "ready_for_employer_review" && parsed.recommendation !== "needs_attention") ||
      !isText(parsed.summary) ||
      !isTextList(parsed.concerns) ||
      !isTextList(parsed.suggestions)
    ) {
      throw new ReviewError("AI provider returned a review outside the supported format", 502);
    }

    const concerns =
      findings.length > 0
        ? [...new Set([...findings, ...parsed.concerns])].slice(0, 8)
        : parsed.concerns;

    res.status(200).json({
      model,
      reviewedAt: new Date().toISOString(),
      recommendation: findings.length > 0 ? "needs_attention" : parsed.recommendation,
      summary: parsed.summary,
      concerns,
      suggestions: parsed.suggestions,
      limitations: [
        "This is an AI-generated advisory, not authorization or financial advice.",
        "The AI cannot approve, sign, schedule, cancel, or dispatch a transaction.",
        "Verify every recipient, amount, and payday yourself before approving the wallet transaction.",
      ],
    });
  } catch (error) {
    const status = error instanceof ReviewError ? error.statusCode : 502;
    res.status(status).json({
      error: error instanceof Error ? error.message : "AI payroll review failed",
    });
  }
}
