import assert from "node:assert/strict";
import test from "node:test";
import { reviewPayrollWithAi } from "../src/ai-payroll-review.js";

const futurePayday = Math.floor(Date.now() / 1000) + 86_400;
const workers = [
  { wallet: "0x0000000000000000000000000000000000000001", amount: "250000000" },
  { wallet: "0x0000000000000000000000000000000000000002", amount: "750000000" },
];
const env = {
  AI_API_KEY: "test-only",
  AI_BASE_URL: "https://ai.example/v1",
  AI_MODEL: "test-model",
  QDAY_TUSD8_DECIMALS: "6",
};

function providerResponse(
  review: Record<string, unknown>,
): Response {
  return new Response(JSON.stringify({
    choices: [{ message: { content: JSON.stringify(review) } }],
  }), { status: 200 });
}

test("sends aggregate payroll data, never recipient addresses, to the AI provider", async () => {
  let requestBody = "";
  const review = await reviewPayrollWithAi(
    env,
    { workers, payDaySeconds: futurePayday },
    async (_input, init) => {
      requestBody = String(init?.body);
      return providerResponse({
        recommendation: "ready_for_employer_review",
        summary: "Review allocations before approval.",
        concerns: [],
        suggestions: ["Confirm the planned payday."],
      });
    },
  );

  assert.equal(review.recommendation, "ready_for_employer_review");
  assert.match(requestBody, /1000/);
  assert.doesNotMatch(requestBody, /0000000000000000000000000000000000000001/);
  assert.doesNotMatch(requestBody, /0000000000000000000000000000000000000002/);
  assert.equal(review.limitations.length, 3);
});

test("deterministic duplicate-recipient findings override a permissive AI recommendation", async () => {
  const duplicateWorkers = [
    workers[0],
    { ...workers[1], wallet: workers[0].wallet },
  ];
  const review = await reviewPayrollWithAi(
    { ...env, QDAY_MAX_PAYROLL_AMOUNT: "900000000" },
    { workers: duplicateWorkers, payDaySeconds: futurePayday },
    async () => providerResponse({
      recommendation: "ready_for_employer_review",
      summary: "The payroll appears ready.",
      concerns: [],
      suggestions: [],
    }),
  );

  assert.equal(review.recommendation, "needs_attention");
  assert.ok(review.concerns.some((finding) => finding.includes("duplicated")));
  assert.ok(review.concerns.some((finding) => finding.includes("configured agent maximum")));
});

test("rejects malformed payroll input before contacting the provider", async () => {
  let called = false;
  await assert.rejects(
    () => reviewPayrollWithAi(
      env,
      { workers: [{ wallet: "not-an-address", amount: "5" }], payDaySeconds: futurePayday },
      async () => {
        called = true;
        return providerResponse({});
      },
    ),
    /valid, nonzero address/,
  );
  assert.equal(called, false);
});

test("requires explicit AI provider configuration", async () => {
  await assert.rejects(
    () => reviewPayrollWithAi({}, { workers, payDaySeconds: futurePayday }),
    /not configured/,
  );
});
