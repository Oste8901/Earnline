import assert from "node:assert/strict";
import test from "node:test";
import { PayrollCron, type ScheduledPayroll } from "../src/payroll-cron.js";

test("cron dispatches only awaiting payrolls due by current time", async () => {
  const payrolls: ScheduledPayroll[] = [
    { id: 1, payDay: 1, reserve: 100n, stage: "awaiting" },
    { id: 2, payDay: 4_102_444_800, reserve: 200n, stage: "awaiting" },
    { id: 3, payDay: 1, reserve: 300n, stage: "completed" },
  ];
  const dispatched: number[] = [];
  const cron = new PayrollCron(
    () => payrolls,
    async (payroll) => {
      dispatched.push(payroll.id);
    },
  );

  assert.equal(await cron.scan(), 1);
  assert.deepEqual(dispatched, [1]);
});
