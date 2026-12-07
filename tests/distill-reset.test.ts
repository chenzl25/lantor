import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildDistillPrompt, deriveContextXray, MEMORY_SNAPSHOT_CHAR_LIMIT } from "../src/distill-reset";
import type { Agent, AgentActivity, AgentRun, AgentWorkItem, Channel } from "../src/types";

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "agent-1",
    handle: "Aster",
    display_name: "Aster",
    role: "engineer",
    status: "idle",
    runtime: "antigravity",
    model: "gemini-4-carbon",
    reasoning_effort: "high",
    service_tier: "",
    avatar: "A",
    description: "Systems engineer",
    launch_command: "",
    environment_variables: "",
    working_directory: "/tmp/aster",
    workspace_exists: true,
    workspace_memory_path: "/tmp/aster/MEMORY.md",
    workspace_memory_exists: true,
    workspace_entries: [],
    daily_budget_micros: 0,
    context_limit_tokens: 300_000,
    subscription_status: null,
    context_tokens: 246_000,
    session_reset_at: "2026-12-05T08:00:00.000Z",
    ...overrides,
  };
}

function makeChannel(overrides: Partial<Channel> = {}): Channel {
  return {
    id: "ch-lantor",
    name: "lantor-dev",
    description: "",
    kind: "channel",
    dm_agent_id: null,
    unread_count: 0,
    github_unread_count: 0,
    github_unread_from_inbox: false,
    github_review_synced_at: null,
    github_issue_synced_at: null,
    ...overrides,
  };
}

describe("deriveContextXray", () => {
  it("counts only runs, tool totals, and non-DM channels since session_reset_at", () => {
    const agent = makeAgent();
    const channels = [
      makeChannel({ id: "ch-lantor", name: "lantor-dev" }),
      makeChannel({ id: "ch-vllm", name: "vllm-dev" }),
      makeChannel({ id: "ch-dm", name: "Aster", kind: "dm", dm_agent_id: agent.id }),
    ];
    const runs: AgentRun[] = [
      {
        id: "run-old",
        agent_id: agent.id,
        agent_handle: agent.handle,
        work_item_id: null,
        command: "",
        working_directory: "",
        status: "completed",
        pid: null,
        exit_code: 0,
        log: "",
        started_at: "2026-12-05T07:00:00.000Z",
        stopped_at: "2026-12-05T07:02:00.000Z",
        input_tokens: 10_000,
        output_tokens: 1_000,
        cost_micros: 0,
      },
      {
        id: "run-1",
        agent_id: agent.id,
        agent_handle: agent.handle,
        work_item_id: null,
        command: "",
        working_directory: "",
        status: "completed",
        pid: null,
        exit_code: 0,
        log: "",
        started_at: "2026-12-05T09:00:00.000Z",
        stopped_at: "2026-12-05T09:03:00.000Z",
        input_tokens: 50_000,
        output_tokens: 4_000,
        cost_micros: 0,
      },
      {
        id: "run-2",
        agent_id: agent.id,
        agent_handle: agent.handle,
        work_item_id: null,
        command: "",
        working_directory: "",
        status: "completed",
        pid: null,
        exit_code: 0,
        log: "",
        started_at: "2026-12-05T10:00:00.000Z",
        stopped_at: "2026-12-05T10:02:00.000Z",
        input_tokens: 60_000,
        output_tokens: 5_000,
        cost_micros: 0,
      },
    ];
    const activities: AgentActivity[] = [
      {
        id: "a-old",
        agent_id: agent.id,
        agent_handle: agent.handle,
        run_id: "run-old",
        kind: "command",
        phase: "command",
        status: "success",
        title: "Old cmd",
        summary: "",
        detail: "",
        metadata: { run_command_count: 99, run_file_edit_count: 42 },
        created_at: "2026-12-05T07:01:00.000Z",
      },
      {
        id: "a-1",
        agent_id: agent.id,
        agent_handle: agent.handle,
        run_id: "run-1",
        kind: "command",
        phase: "command",
        status: "success",
        title: "Run tests",
        summary: "",
        detail: "",
        metadata: { run_command_count: 7, run_file_edit_count: 3 },
        created_at: "2026-12-05T09:01:00.000Z",
      },
      {
        id: "a-2",
        agent_id: agent.id,
        agent_handle: agent.handle,
        run_id: "run-2",
        kind: "file_edit",
        phase: "file_edit",
        status: "success",
        title: "Edit file",
        summary: "",
        detail: "",
        metadata: { run_command_count: 5, run_file_edit_count: 2 },
        created_at: "2026-12-05T10:01:00.000Z",
      },
    ];
    const workItems: AgentWorkItem[] = [
      {
        id: "w-old",
        agent_id: agent.id,
        agent_handle: agent.handle,
        channel_id: "ch-vllm",
        thread_root_id: null,
        source_message_id: null,
        task_id: null,
        task_number: null,
        source_kind: "mention",
        title: "Old",
        status: "completed",
        priority: 80,
        run_id: "run-old",
        attempt_count: 1,
        last_error: "",
        created_at: "2026-12-05T07:00:00.000Z",
        started_at: null,
        finished_at: null,
        updated_at: "2026-12-05T07:02:00.000Z",
      },
      {
        id: "w-1",
        agent_id: agent.id,
        agent_handle: agent.handle,
        channel_id: "ch-lantor",
        thread_root_id: null,
        source_message_id: null,
        task_id: null,
        task_number: null,
        source_kind: "mention",
        title: "Build",
        status: "completed",
        priority: 80,
        run_id: "run-1",
        attempt_count: 1,
        last_error: "",
        created_at: "2026-12-05T09:00:00.000Z",
        started_at: null,
        finished_at: null,
        updated_at: "2026-12-05T09:03:00.000Z",
      },
      {
        id: "w-dm",
        agent_id: agent.id,
        agent_handle: agent.handle,
        channel_id: "ch-dm",
        thread_root_id: null,
        source_message_id: null,
        task_id: null,
        task_number: null,
        source_kind: "dm",
        title: "DM",
        status: "completed",
        priority: 80,
        run_id: "run-2",
        attempt_count: 1,
        last_error: "",
        created_at: "2026-12-05T10:00:00.000Z",
        started_at: null,
        finished_at: null,
        updated_at: "2026-12-05T10:02:00.000Z",
      },
    ];

    const memoryText = "# Aster\nKey preference: keep diffs minimal.\n";
    const xray = deriveContextXray({
      agent,
      contextTokens: 246_000,
      runs,
      activities,
      workItems,
      channels,
      memoryContent: memoryText,
    });

    assert.equal(xray.fillPercent, 82);
    assert.equal(xray.tone, "warn");
    assert.equal(xray.sessionRuns, 2);
    assert.equal(xray.sessionCommands, 12);
    assert.equal(xray.sessionEdits, 5);
    assert.deepEqual(xray.activeChannels, [{ id: "ch-lantor", name: "lantor-dev" }]);
    assert.equal(xray.memoryChars, memoryText.length);
    assert.equal(xray.memoryFillPercent, Math.round((memoryText.length / MEMORY_SNAPSHOT_CHAR_LIMIT) * 100));
  });

  it("uses the 1.0M default guide window for unconfigured Antigravity agents and 500k for Claude/Codex", () => {
    const agyXray = deriveContextXray({
      agent: makeAgent({ runtime: "antigravity", context_limit_tokens: 0, context_tokens: 460_000 }),
      contextTokens: 460_000,
      runs: [],
      activities: [],
      workItems: [],
      channels: [],
    });
    assert.equal(agyXray.capTokens, 1_000_000);
    assert.equal(agyXray.hasExplicitCap, false);
    assert.equal(agyXray.fillPercent, 46);

    const claudeXray = deriveContextXray({
      agent: makeAgent({ runtime: "claude", context_limit_tokens: 0, context_tokens: 250_000 }),
      contextTokens: 250_000,
      runs: [],
      activities: [],
      workItems: [],
      channels: [],
    });
    assert.equal(claudeXray.capTokens, 500_000);
    assert.equal(claudeXray.fillPercent, 50);
  });
});

describe("buildDistillPrompt", () => {
  it("includes MEMORY.md, channel wiki commands, and optional focus note", () => {
    const prompt = buildDistillPrompt({
      updateMemory: true,
      channelWikiName: "#lantor-dev",
      focusNote: "Keep PR #327 worktree path and benchmark numbers",
    });
    assert.match(prompt, /MEMORY\.md/);
    assert.match(prompt, /wiki-read --channel "#lantor-dev"/);
    assert.match(prompt, /wiki-write/);
    assert.match(prompt, /Keep PR #327 worktree path and benchmark numbers/);
  });
});
