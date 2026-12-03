import assert from "node:assert/strict";
import test from "node:test";
import { AgentContextStore, formatTokenCount, latestContextTokens } from "../src/agent-context";
import type { Agent, AgentRun } from "../src/types";

const agent = (id: string, context_tokens?: number, session_reset_at?: string | null) =>
  ({ id, context_tokens, session_reset_at }) as Agent;
const run = (agent_id: string, started_at: string, current_input_tokens: number) =>
  ({ agent_id, started_at, current_input_tokens }) as AgentRun;

test("an agent's context is its newest run that reported one", () => {
  const contexts = latestContextTokens([agent("a", 100_000)], [
    run("a", "2026-12-01T09:00:00.000Z", 310_000),
    // A run that has not finished a request yet keeps the last size.
    run("a", "2026-12-01T10:00:00.000Z", 0),
    run("a", "2026-12-01T08:00:00.000Z", 250_000),
  ]);
  assert.deepEqual([...contexts], [["a", 310_000]]);
});

test("an agent without a recent run keeps the size it loaded with", () => {
  const contexts = latestContextTokens(
    [agent("a", 425_408), agent("b", 0), agent("c")],
    [run("other", "2026-12-01T10:00:00.000Z", 50_000)],
  );
  assert.deepEqual([...contexts], [["a", 425_408]]);
});

test("the store tells readers only when a size changes", () => {
  const store = new AgentContextStore();
  let notified = 0;
  store.subscribe(() => { notified += 1; });
  store.set(new Map([["a", 310_000]]));
  store.set(new Map([["a", 310_000]]));
  assert.equal(notified, 1);
  assert.equal(store.get("a"), 310_000);
  store.set(new Map([["a", 320_000]]));
  assert.equal(notified, 2);
  store.set(new Map());
  assert.equal(notified, 3);
  assert.equal(store.get("a"), null);
});

test("sizes read as thousands and millions", () => {
  assert.equal(formatTokenCount(425_408), "425.4k");
  assert.equal(formatTokenCount(1_250_000), "1.3M");
  assert.equal(formatTokenCount(900), "900");
});

test("a session reset ignores older runs until a newer run reports context", () => {
  const resetAt = "2026-12-01T10:30:00.000+00:00";
  const oldRuns = [
    run("a", "2026-12-01T10:00:00.000Z", 310_000),
    run("a", "2026-12-01T10:30:00.000Z", 320_000),
  ];
  assert.deepEqual([...latestContextTokens([agent("a", 0, resetAt)], oldRuns)], []);
  assert.deepEqual(
    [...latestContextTokens(
      [agent("a", 0, resetAt)],
      [...oldRuns, run("a", "2026-12-01T10:31:00.000Z", 18_500)],
    )],
    [["a", 18_500]],
  );
});
