import assert from "node:assert/strict";
import test from "node:test";
import { parseRecipientsCsv, resolveRecipientRows } from "../src/recipients.js";

test("parses recipient CSV and resolves direct addresses", async () => {
  const rows = parseRecipientsCsv(
    "wallet,amount\n0x0000000000000000000000000000000000000001,400\n0x0000000000000000000000000000000000000002,600\n",
  );
  const recipients = await resolveRecipientRows(rows);

  assert.equal(recipients.length, 2);
  assert.equal(recipients[0].amount, 400_000_000n);
  assert.equal(recipients[1].amount, 600_000_000n);
});

test("rejects CSV without required headers", () => {
  assert.throws(
    () => parseRecipientsCsv("name,pay\nAlice,400"),
    /wallet\/address and amount/,
  );
});
