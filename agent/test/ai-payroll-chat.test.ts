import test from "node:test";
import assert from "node:assert/strict";
import { chatDraftPayrollWithAi } from "../src/ai-payroll-chat.js";

test("drafts a payroll from natural language and resolves ENS names", async () => {
  const futureIso = new Date(Date.now() + 3_600_000).toISOString();
  const mockFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                reply: "Drafted payroll for Alice and Bob.",
                payDayIso: futureIso,
                workers: [
                  { wallet: "alice.eth", amount: "500", label: "Alice" },
                  { wallet: "0x0000000000000000000000000000000000000002", amount: "750", label: "Bob" },
                ],
                changesSummary: ["Added Alice (500 tUSD8)", "Added Bob (750 tUSD8)"],
                warnings: [],
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );

  const mockResolve = async (name: string): Promise<`0x${string}`> => {
    if (name === "alice.eth") return "0x0000000000000000000000000000000000000001";
    throw new Error("not found");
  };

  const result = await chatDraftPayrollWithAi(
    { AI_API_KEY: "test-key", QDAY_TUSD8_DECIMALS: "6" },
    { messages: [{ role: "user", content: "Pay alice.eth 500 and 0x...0002 750 in 1 hour" }] },
    mockFetch,
    mockResolve,
  );

  assert.equal(result.readyToSchedule, true);
  assert.equal(result.canSignTransactions, false);
  assert.equal(result.totalHuman, "1250");
  assert.equal(result.totalBaseUnits, "1250000000");
  assert.equal(result.workers.length, 2);
  assert.equal(result.workers[0].wallet, "0x0000000000000000000000000000000000000001");
});

test("flags missing wallet addresses and marks draft not ready to schedule", async () => {
  const futureIso = new Date(Date.now() + 3_600_000).toISOString();
  const mockFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                reply: "Please provide Alice's wallet address.",
                payDayIso: futureIso,
                workers: [{ wallet: "", amount: "500", label: "Alice" }],
                changesSummary: ["Added Alice (500 tUSD8) — needs wallet"],
                warnings: ["Missing wallet address for Alice"],
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );

  const result = await chatDraftPayrollWithAi(
    { AI_API_KEY: "test-key", QDAY_TUSD8_DECIMALS: "6" },
    { messages: [{ role: "user", content: "Pay Alice 500 tomorrow" }] },
    mockFetch,
  );

  assert.equal(result.readyToSchedule, false);
  assert.equal(result.workers[0].wallet, null);
  assert.ok(result.workers[0].error);
});
