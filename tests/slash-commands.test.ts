import assert from "node:assert/strict";
import test from "node:test";

import {
  filterSlashCommands,
  getSlashCommandState,
  insertSlashCommand,
  shouldOfferSlashCommands,
} from "../src/slash-commands";
import type { Agent, AntigravitySlashCommand } from "../src/types";

const SAMPLE_COMMANDS: AntigravitySlashCommand[] = [
  { name: "plan", description: "Plan carefully before executing a task." },
  { name: "boost", description: "Invoke the Boost multi-agent orchestrator." },
  { name: "compact", description: "Compact the conversation now." },
  { name: "grill-me", description: "Interview me to align on a plan." },
  { name: "pinky", description: "Control phone over MCP." },
];

function fakeAgent(handle: string, runtime: string): Agent {
  return {
    id: handle,
    handle,
    display_name: handle,
    role: "agent",
    status: "idle",
    runtime,
    model: "gemini-4-neon",
    reasoning_effort: "high",
    service_tier: "",
    avatar: "",
    description: "",
    launch_command: "",
    environment_variables: "",
    working_directory: "",
    workspace_exists: true,
    workspace_memory_path: "",
    workspace_memory_exists: false,
    workspace_entries: [],
    daily_budget_micros: 0,
    subscription_status: null,
  };
}

test("getSlashCommandState recognizes leading / and @mention / triggers and ignores paths", () => {
  assert.deepEqual(getSlashCommandState("/", 1), { start: 0, end: 1, query: "" });
  assert.deepEqual(getSlashCommandState("/pl", 3), { start: 0, end: 3, query: "pl" });
  assert.deepEqual(getSlashCommandState("@Neon /bo", 9), { start: 6, end: 9, query: "bo" });
  assert.deepEqual(getSlashCommandState("@Neon, /grill", 13), { start: 7, end: 13, query: "grill" });
  assert.equal(getSlashCommandState("/Users/dylan", 12), null);
  assert.equal(getSlashCommandState("please check /plan", 18), null);
  assert.equal(getSlashCommandState("/plan build it", 14), null);
});

test("filterSlashCommands prioritizes prefix matches before description matches", () => {
  assert.deepEqual(
    filterSlashCommands(SAMPLE_COMMANDS, "pl").map((c) => c.name),
    ["plan", "grill-me"],
  );
  assert.deepEqual(
    filterSlashCommands(SAMPLE_COMMANDS, "pin").map((c) => c.name),
    ["pinky"],
  );
  assert.equal(filterSlashCommands(SAMPLE_COMMANDS, "").length, SAMPLE_COMMANDS.length);
});

test("insertSlashCommand replaces the trigger cleanly with a trailing space", () => {
  const state = getSlashCommandState("@Neon /co", 9)!;
  assert.deepEqual(insertSlashCommand("@Neon /co", state, "compact"), {
    nextText: "@Neon /compact ",
    nextCursor: 15,
  });
  const mid = getSlashCommandState("/pl", 3)!;
  assert.deepEqual(insertSlashCommand("/pl next task", mid, "plan"), {
    nextText: "/plan next task",
    nextCursor: 5,
  });
});

test("shouldOfferSlashCommands restricts to Antigravity targets", () => {
  const neon = fakeAgent("Neon", "antigravity");
  const hancock = fakeAgent("Hancock", "codex");

  assert.equal(
    shouldOfferSlashCommands({ isDm: true, dmAgent: neon, mentionAgents: [neon], text: "/" }),
    true,
  );
  assert.equal(
    shouldOfferSlashCommands({ isDm: true, dmAgent: hancock, mentionAgents: [hancock], text: "/" }),
    false,
  );
  assert.equal(
    shouldOfferSlashCommands({ isDm: false, dmAgent: null, mentionAgents: [hancock], text: "/" }),
    false,
  );
  assert.equal(
    shouldOfferSlashCommands({ isDm: false, dmAgent: null, mentionAgents: [neon, hancock], text: "@Neon /" }),
    true,
  );
  assert.equal(
    shouldOfferSlashCommands({ isDm: false, dmAgent: null, mentionAgents: [neon, hancock], text: "@Hancock /" }),
    false,
  );
});
