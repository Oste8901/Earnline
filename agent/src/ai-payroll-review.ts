import { formatUnits, isAddress } from "viem";

type PayrollWorker = {
  wallet: string;
  amount: string;
};

type ReviewSnapshot = {
  workerCount: number;
  totalAmount: string;
  smallestAllocation: string;
  largestAllocation: string;
  repeatedRecipientCount: number;
  payDay: string;
  tokenSymbol: "tUSD8";
  tokenDecimals: number;
  deterministicFindings: string[];
}

export type PayrollReview = {
  model: string;
  reviewedAt: string;
  recommendation: "ready_for_employer_review" | "needs_attention";
  summary: string;
  concerns: string[];
  suggestions: string[];
  limitations: string[];
};

type ReviewConfig = {
  apiKey: string;
  baseUrl: string;
  model: string;
  tokenDecimals: number;
  maxPayrollAmount?: string;
};

const MAX_WORKERS = 64;
const MAX_RESPONSE_TEXT = 1_500;

function isReviewRecommendation(value: unknown): value is PayrollReview["recommendation"] {
  return value === "ready_for_employer_review" || value === "needs_attention";
}

function isReviewText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_RESPONSE_TEXT;
}

function isReviewTextList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 8 && value.every(isReviewText);
}

export class AiReviewError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
  }
}

function readConfig(env: NodeJS.ProcessEnv): ReviewConfig {
  const apiKey = env.AI_API_KEY?.trim();
  if (!apiKey) throw new AiReviewError("AI payroll review is not configured", 503);

  const baseUrl = env.AI_BASE_URL?.trim() || "https://api.openai.com/v1";
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(baseUrl);
  } catch {
    throw new AiReviewError("AI_BASE_URL must be a valid HTTP(S) URL", 503);
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.hostname !== "localhost" && parsedUrl.hostname !== "127.0.0.1") {
    throw new AiReviewError("AI_BASE_URL must use HTTPS except for a local model endpoint", 503);
  }

  const model = env.AI_MODEL?.trim() || "gpt-4o-mini";
  const tokenDecimals = Number(env.QDAY_TUSD8_DECIMALS ?? 6);
  if (!Number.isInteger(tokenDecimals) || tokenDecimals < 0 || tokenDecimals > 18) {
    throw new AiReviewError("QDAY_TUSD8_DECIMALS must be an integer from 0 to 18", 503);
  }
  const maxPayrollAmount = env.QDAY_MAX_PAYROLL_AMOUNT?.trim();
  if (maxPayrollAmount && (!/^[1-9]\d*$/.test(maxPayrollAmount) || BigInt(maxPayrollAmount) > (1n << 128n) - 1n)) {
    throw new AiReviewError("QDAY_MAX_PAYROLL_AMOUNT must be a positive uint128 base-unit amount", 503);
  }

  return {
    apiKey,
    baseUrl: baseUrl.replace(/\/+$/, ""),
    model,
    tokenDecimals,
    maxPayrollAmount,
  };
}

function createSnapshot(
  workers: PayrollWorker[],
  payDaySeconds: number,
  config: ReviewConfig,
): ReviewSnapshot {
  if (!Array.isArray(workers) || workers.length === 0 || workers.length > MAX_WORKERS) {
    throw new AiReviewError(`Payroll must contain between 1 and ${MAX_WORKERS} workers`, 400);
  }
  if (!Number.isSafeInteger(payDaySeconds) || payDaySeconds <= Math.floor(Date.now() / 1000)) {
    throw new AiReviewError("Payday must be a future Unix timestamp in seconds", 400);
  }
  const payDayDate = new Date(payDaySeconds * 1000);
  if (!Number.isFinite(payDayDate.getTime())) {
    throw new AiReviewError("Payday is outside the supported date range", 400);
  }
  const recipients = new Set<string>();
  const allocations: bigint[] = [];
  let repeatedRecipientCount = 0;
  for (const worker of workers) {
    if (!worker || !isAddress(worker.wallet) || /^0x0{40}$/i.test(worker.wallet)) {
      throw new AiReviewError("Every payroll worker must have a valid, nonzero address", 400);
    }
    if (
      typeof worker.amount !== "string"
      || worker.amount.length > 39
      || !/^[1-9]\d*$/.test(worker.amount)
    ) {
      throw new AiReviewError("Every worker amount must be a positive integer in token base units", 400);
    }
    const wallet = worker.wallet.toLowerCase();
    if (recipients.has(wallet)) repeatedRecipientCount++;
    recipients.add(wallet);
    allocations.push(BigInt(worker.amount));
  }

  const total = allocations.reduce((sum, amount) => sum + amount, 0n);
  if (total > (1n << 128n) - 1n) {
    throw new AiReviewError("Payroll total exceeds the contract's uint128 limit", 400);
  }

  const findings: string[] = [];
  if (repeatedRecipientCount > 0) {
    findings.push(`${repeatedRecipientCount} recipient address occurrence(s) are duplicated.`);
  }
  if (config.maxPayrollAmount) {
    if (total > BigInt(config.maxPayrollAmount)) {
      findings.push("Payroll total exceeds the configured agent maximum.");
    }
  }
  if (workers.length === 1) findings.push("This payroll has only one recipient.");

  const sorted = [...allocations].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    workerCount: workers.length,
    totalAmount: formatUnits(total, config.tokenDecimals),
    smallestAllocation: formatUnits(sorted[0], config.tokenDecimals),
    largestAllocation: formatUnits(sorted[sorted.length - 1], config.tokenDecimals),
    repeatedRecipientCount,
    payDay: payDayDate.toISOString(),
    tokenSymbol: "tUSD8",
    tokenDecimals: config.tokenDecimals,
    deterministicFindings: findings,
  };
}

function readModelReview(content: unknown, model: string): PayrollReview {
  if (typeof content !== "string") throw new Error("AI provider returned no review content");
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error("AI provider returned invalid JSON");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("AI provider returned an invalid review");
  }

  const result = parsed as Record<string, unknown>;
  const recommendation = result.recommendation;
  const summary = result.summary;
  const concerns = result.concerns;
  const suggestions = result.suggestions;

  if (
    !isReviewRecommendation(recommendation)
    || !isReviewText(summary)
    || !isReviewTextList(concerns)
    || !isReviewTextList(suggestions)
  ) {
    throw new Error("AI provider returned a review outside the supported format");
  }

  return {
    model,
    reviewedAt: new Date().toISOString(),
    recommendation,
    summary,
    concerns,
    suggestions,
    limitations: [
      "This is an AI-generated advisory, not authorization or financial advice.",
      "The AI cannot approve, sign, schedule, cancel, or dispatch a transaction.",
      "Verify every recipient, amount, and payday yourself before approving the wallet transaction.",
    ],
  };
}

export async function reviewPayrollWithAi(
  env: NodeJS.ProcessEnv,
  input: { workers: PayrollWorker[]; payDaySeconds: number },
  fetcher: typeof fetch = fetch,
): Promise<PayrollReview> {
  const config = readConfig(env);
  const snapshot = createSnapshot(input.workers, input.payDaySeconds, config);
  let response: Response;
  try {
    response = await fetcher(`${config.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(20_000),
      body: JSON.stringify({
        model: config.model,
        temperature: 0.1,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content:
              "You are Earnline's payroll review assistant. Review only the supplied aggregate and deterministic checks. Do not invent facts or addresses. You cannot authorize or execute payments. Return only JSON with recommendation (ready_for_employer_review or needs_attention), summary, concerns (array of strings), and suggestions (array of strings). Recommend needs_attention when deterministic findings raise an issue; otherwise use ready_for_employer_review. Mention uncertainty plainly.",
          },
          {
            role: "user",
            content: JSON.stringify(snapshot),
          },
        ],
      }),
    });
  } catch {
    throw new AiReviewError("Could not reach the configured AI provider", 502);
  }

  if (!response.ok) {
    throw new AiReviewError(`AI provider request failed with HTTP ${response.status}`, 502);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new AiReviewError("AI provider returned invalid JSON", 502);
  }
  if (typeof payload !== "object" || payload === null || !("choices" in payload)) {
    throw new AiReviewError("AI provider returned an unexpected response", 502);
  }
  const choices = payload.choices;
  if (!Array.isArray(choices) || !choices[0] || typeof choices[0] !== "object") {
    throw new AiReviewError("AI provider returned no review choice", 502);
  }
  const message = choices[0].message;
  if (typeof message !== "object" || message === null || !("content" in message)) {
    throw new AiReviewError("AI provider returned no review message", 502);
  }

  try {
    const review = readModelReview(message.content, config.model);
    if (snapshot.deterministicFindings.length === 0) return review;
    return {
      ...review,
      recommendation: "needs_attention",
      concerns: [...new Set([...snapshot.deterministicFindings, ...review.concerns])].slice(0, 8),
    };
  } catch (error) {
    throw new AiReviewError(error instanceof Error ? error.message : "AI provider review was invalid", 502);
  }
}
