import assert from "node:assert/strict";
import test from "node:test";

import { creditsSummary, formatActivityCount } from "../src/components/AgentSubscriptionUsage";

test("activity counts format non-negative integers cleanly", () => {
  assert.equal(formatActivityCount(0), "0");
  assert.equal(formatActivityCount(42), "42");
  assert.equal(formatActivityCount(1_234), "1,234");
  assert.equal(formatActivityCount(-5), "0");
});

test("an account without windows names its credits, per-use billing, or unmetered quota", () => {
  assert.deepEqual(
    creditsSummary({ status: "available", billing: "credits", credits: { unlimited: true, balance: null } }),
    { label: "Credits", value: "Unlimited", note: "No usage windows" },
  );
  assert.deepEqual(
    creditsSummary({ status: "limited", billing: "credits", credits: { unlimited: false, balance: "62500.0000000000" } }),
    { label: "Credits", value: "62,500 left", note: "Spend limit reached" },
  );
  assert.deepEqual(
    creditsSummary({ status: "available", billing: "windows", credits: { unlimited: false, balance: "1250.5" } }, true),
    { label: "Credits", value: "1,250.5 left", note: "Extra credits" },
  );
  assert.deepEqual(
    creditsSummary({ status: "available", billing: "metered", credits: null }),
    { label: "Billing", value: "Pay as you go", note: "No usage windows" },
  );
  assert.deepEqual(
    creditsSummary({ status: "available", billing: "unmetered", credits: null }),
    { label: "Quota", value: "No account cap", note: "No quota summary" },
  );
});
