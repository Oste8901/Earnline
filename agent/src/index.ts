import express from "express";
import { appendFile, readFile } from "node:fs/promises";
import { parseRecipientsCsv, resolveRecipientRows } from "./recipients.js";
import { PayrollCron } from "./payroll-cron.js";
import { createQdayDispatcher } from "./qday-dispatcher.js";
import { AiReviewError, reviewPayrollWithAi } from "./ai-payroll-review.js";
import { chatDraftPayrollWithAi, type ChatMessage, type DraftWorkerInput } from "./ai-payroll-chat.js";

type ExecutionEvidence = {
  network?: string;
  chainId?: number;
  payrollId: number;
  reserve?: string;
  transactionHash: string;
  blockNumber: string;
  confirmedAt?: string;
};

const app = express();
const corsOrigin = process.env.CORS_ORIGIN?.trim() || "*";
app.use((request, response, next) => {
  response.setHeader("Access-Control-Allow-Origin", corsOrigin);
  response.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  response.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (request.method === "OPTIONS") {
    response.status(204).end();
    return;
  }
  next();
});
app.use(express.json({ limit: "1mb" }));
let qdayAgentEnabled = false;
let lastExecution: { payrollId: number; transactionHash: string; blockNumber: string } | null = null;
const executionHistory: ExecutionEvidence[] = [];
const aiReviewRequests = new Map<string, { count: number; resetAt: number }>();
const aiReviewDailyBudget = { day: new Date().toISOString().slice(0, 10), count: 0 };

async function restoreLastExecution(): Promise<void> {
  const file = process.env.QDAY_EVIDENCE_FILE ?? "qday-execution-evidence.jsonl";
  try {
    const contents = await readFile(file, "utf8");
    const lines = contents.trim().split("\n").filter(Boolean);
    if (lines.length === 0) return;
    for (const line of lines) {
      const evidence = JSON.parse(line) as ExecutionEvidence;
      if (
        Number.isSafeInteger(evidence.payrollId)
        && /^0x[0-9a-fA-F]{64}$/.test(evidence.transactionHash)
        && /^\d+$/.test(evidence.blockNumber)
      ) {
        executionHistory.push(evidence);
        lastExecution = {
          payrollId: evidence.payrollId,
          transactionHash: evidence.transactionHash,
          blockNumber: evidence.blockNumber,
        };
      } else {
        throw new Error("Persisted QDay execution evidence has an invalid shape");
      }
    }
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return;
    }
    throw error;
  }
}

app.get("/health", (_request, response) => {
  response.json({
    service: "earnline-agent",
    status: "ready",
    qdayChainId: 44_005,
    qdayAgentEnabled,
    lastExecution,
  });
});

app.get("/evidence", (_request, response) => {
  response.json({
    network: "QDay Aevum Testnet",
    chainId: 44_005,
    qdayAgentEnabled,
    lastExecution,
    executions: [...executionHistory].reverse(),
  });
});

app.get("/ai/status", (_request, response) => {
  response.json({
    configured: Boolean(process.env.AI_API_KEY?.trim()),
    model: process.env.AI_MODEL ?? "gpt-4o-mini",
    capabilities: ["advisory-payroll-review", "natural-language-payroll-drafting"],
    canSignTransactions: false,
  });
});

app.post("/ai/payroll-review", async (request, response) => {
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  if (aiReviewDailyBudget.day !== today) {
    aiReviewDailyBudget.day = today;
    aiReviewDailyBudget.count = 0;
  }
  const dailyLimit = Number(process.env.AI_DAILY_REVIEW_LIMIT ?? 20);
  if (!Number.isSafeInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > 1_000) {
    response.status(503).json({ error: "AI_DAILY_REVIEW_LIMIT must be an integer from 1 to 1000" });
    return;
  }
  if (aiReviewDailyBudget.count >= dailyLimit) {
    response.status(429).json({ error: "Daily AI payroll review limit reached" });
    return;
  }
  for (const [ip, entry] of aiReviewRequests) {
    if (entry.resetAt <= now) aiReviewRequests.delete(ip);
  }
  const clientIp = request.ip || request.socket.remoteAddress || "unknown";
  const current = aiReviewRequests.get(clientIp);
  if (current && current.count >= 5 && current.resetAt > now) {
    response.status(429).json({ error: "AI review limit reached; wait a minute and try again" });
    return;
  }
  if (!current && aiReviewRequests.size >= 1_000) {
    response.status(503).json({ error: "AI review capacity is temporarily unavailable" });
    return;
  }
  aiReviewRequests.set(clientIp, {
    count: current && current.resetAt > now ? current.count + 1 : 1,
    resetAt: current && current.resetAt > now ? current.resetAt : now + 60_000,
  });
  aiReviewDailyBudget.count++;

  try {
    const body = request.body as {
      workers?: { wallet?: unknown; amount?: unknown }[];
      payDaySeconds?: unknown;
    };
    if (
      !Array.isArray(body?.workers)
      || !body.workers.every(
        (worker) =>
          typeof worker?.wallet === "string"
          && typeof worker.amount === "string",
      )
      || typeof body.payDaySeconds !== "number"
    ) {
      response.status(400).json({ error: "Expected workers and a future payday timestamp" });
      return;
    }

    const review = await reviewPayrollWithAi(process.env, {
      workers: body.workers.map((worker) => ({
        wallet: worker.wallet as string,
        amount: worker.amount as string,
      })),
      payDaySeconds: body.payDaySeconds,
    });
    response.json(review);
  } catch (error) {
    const statusCode = error instanceof AiReviewError ? error.statusCode : 502;
    response.status(statusCode).json({
      error: error instanceof Error ? error.message : "AI payroll review failed",
    });
  }
});

app.post("/ai/payroll-chat", async (request, response) => {
  try {
    const body = request.body as {
      messages?: ChatMessage[];
      currentDraft?: { payDayIso?: string | null; workers?: DraftWorkerInput[] };
      nowIso?: string;
    };
    const result = await chatDraftPayrollWithAi(process.env, {
      messages: body?.messages ?? [],
      currentDraft: body?.currentDraft,
      nowIso: body?.nowIso,
    });
    response.json(result);
  } catch (error) {
    const statusCode = error instanceof AiReviewError ? error.statusCode : 502;
    response.status(statusCode).json({
      error: error instanceof Error ? error.message : "AI payroll chat failed",
    });
  }
});

app.post("/recipients/csv", async (request, response) => {
  try {
    const csv = typeof request.body?.csv === "string" ? request.body.csv : "";
    const rows = parseRecipientsCsv(csv);
    const tokenDecimals = Number(process.env.QDAY_TUSD8_DECIMALS ?? 6);
    if (!Number.isInteger(tokenDecimals) || tokenDecimals < 0 || tokenDecimals > 18) {
      throw new Error("QDAY_TUSD8_DECIMALS must be an integer from 0 to 18");
    }
    const recipients = await resolveRecipientRows(rows, process.env.MAINNET_RPC_URL, tokenDecimals);
    response.json({
      recipients: recipients.map((recipient) => ({
        wallet: recipient.wallet,
        amount: recipient.amount.toString(),
      })),
    });
  } catch (error) {
    response.status(400).json({
      error: error instanceof Error ? error.message : "Could not parse recipients",
    });
  }
});

const port = Number(process.env.PORT ?? 3001);
await restoreLastExecution();
const server = app.listen(port, () => {
  console.log(`Earnline agent listening on port ${port}`);
});

if (process.env.QDAY_AGENT_ENABLED === "true") {
  try {
    const { getDuePayrolls, dispatch } = createQdayDispatcher(process.env, (receipt) => {
      const evidence = {
        network: "QDay Aevum Testnet",
        chainId: 44_005,
        payrollId: receipt.payrollId,
        reserve: receipt.reserve.toString(),
        transactionHash: receipt.transactionHash,
        blockNumber: receipt.blockNumber.toString(),
        confirmedAt: new Date().toISOString(),
      };
      lastExecution = {
        payrollId: evidence.payrollId,
        transactionHash: evidence.transactionHash,
        blockNumber: evidence.blockNumber,
      };
      executionHistory.push(evidence);
      console.log("QDAY_PAYROLL_EXECUTION", JSON.stringify(evidence));
      void appendFile(
        process.env.QDAY_EVIDENCE_FILE ?? "qday-execution-evidence.jsonl",
        `${JSON.stringify(evidence)}\n`,
      ).catch((error: unknown) => {
        console.error("Could not persist QDay execution evidence", error);
      });
    });

    const payrollCron = new PayrollCron(getDuePayrolls, dispatch, Number(process.env.QDAY_SCAN_INTERVAL_MS ?? 60_000));
    payrollCron.start();
    qdayAgentEnabled = true;

    const shutdown = () => {
      payrollCron.stop();
      server.close(() => process.exit(0));
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  } catch (error) {
    server.close();
    throw error;
  }
} else {
  console.warn("QDay dispatcher is disabled; set QDAY_AGENT_ENABLED=true to enable on-chain execution.");
}
