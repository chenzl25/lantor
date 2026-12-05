import assert from "node:assert/strict";
import test from "node:test";

import { creditsSummary, formatActivityCount, hasActionableQuota } from "../src/components/AgentSubscriptionUsage";

test("activity counts format non-negative integers cleanly", () => {
  assert.equal(formatActivityCount(0), "0");
  assert.equal(formatActivityCount(42), "42");
  assert.equal(formatActivityCount(1_234), "1,234");
  assert.equal(formatActivityCount(-5), "0");
});

test("an account without windows names its credits or per-use billing", () => {
  assert.deepEqual(
    creditsSummary({ status: "available", credits: { unlimited: true, balance: null } }),
    { label: "Credits", value: "Unlimited", note: "No usage windows" },
  );
  assert.deepEqual(
    creditsSummary({ status: "limited", credits: { unlimited: false, balance: "62500.0000000000" } }),
    { label: "Credits", value: "62,500 left", note: "Spend limit reached" },
  );
  assert.deepEqual(
    creditsSummary({ status: "available", credits: null }),
    { label: "Billing", value: "Pay as you go", note: "No usage windows" },
  );
});

test("hasActionableQuota keeps real credits/windows/limits and omits plain pay-as-you-go", () => {
  const base = {
    provider: "claude",
    plan: "enterprise",
    status: "available",
    windows: [],
    observed_at: "2026-12-05T12:00:00Z",
    billing: "metered",
    credits: null,
    account_id: null,
  };
  assert.equal(hasActionableQuota(null), false);
  assert.equal(hasActionableQuota(base), false);
  assert.equal(hasActionableQuota({ ...base, status: "limited" }), true);
  assert.equal(hasActionableQuota({ ...base, credits: { unlimited: false, balance: "3971.79" } }), true);
  assert.equal(hasActionableQuota({ ...base, credits: { unlimited: true, balance: null } }), true);
  assert.equal(hasActionableQuota({
    ...base,
    windows: [{ id: "5h", label: "5-hour", used_percent: 32, resets_at: null }],
  }), true);
});
