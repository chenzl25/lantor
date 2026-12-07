import assert from "node:assert/strict";
import test from "node:test";
import { deriveNeedsYou } from "../src/decisions";
import { deriveFleetSnapshot, deriveFleetSurfaceSummary } from "../src/fleet-status";
import {
  addTriageSwipeSample,
  clampDeckIndex,
  compactTriageSnippet,
  deriveTriageItems,
  deriveTriageSwipeCapabilities,
  filterTriageItems,
  groupTriageItems,
  isDelayedDirectTouchMouseDown,
  orderTriageItems,
  resolveTriageSwipeRelease,
  triageSwipeDisplacement,
  triageSwipeReleaseVelocity,
  triageSwipeThreshold,
} from "../src/triage-deck";
import type { Agent, AgentActivity, AgentRun, AgentWorkItem, Artifact, Channel, Decision, Message, Task, ThreadActivity } from "../src/types";
import { formatChannelNameLabel, isDmChannelName } from "../src/ui-utils";

const NOW = Date.parse("2026-12-05T12:00:00Z");

const agent = (overrides: Partial<Agent> = {}): Agent => ({
  id: "agent-1",
  handle: "Theo",
  display_name: "Theo",
  role: "agent",
  status: "idle",
  runtime: "antigravity",
  model: "gemini-3",
  reasoning_effort: "high",
  service_tier: "",
  avatar: "T",
  description: "",
  launch_command: "",
  environment_variables: "",
  working_directory: "",
  workspace_exists: true,
  workspace_memory_path: "",
  workspace_memory_exists: true,
  workspace_entries: [],
  ...overrides,
});

const channel = (overrides: Partial<Channel> = {}): Channel => ({
  id: "ch-1",
  name: "lantor-dev",
  kind: "channel",
  dm_agent_id: null,
  description: "",
  unread_count: 0,
  github_unread_count: 0,
  ...overrides,
});

const decision = (overrides: Partial<Decision> = {}): Decision => ({
  id: "dec-1",
  message_id: "msg-dec-1",
  channel_id: "ch-1",
  channel_name: "lantor-dev",
  thread_root_id: "root-1",
  task_number: 12,
  requester_agent_id: "agent-1",
  requester_handle: "Theo",
  title: "Ship Triage Deck first?",
  context: "Zero backend changes needed.",
  options: [
    { id: "a", label: "Ship MVP 1", detail: "Fast value", recommended: true },
    { id: "b", label: "Wait for MVP 2", detail: "Larger PR", recommended: false },
  ],
  status: "open",
  answer_option_id: null,
  answer_note: "",
  resolved_at: null,
  created_at: "2026-12-05T11:50:00Z",
  ...overrides,
});

const task = (overrides: Partial<Task> = {}): Task => ({
  id: "task-1",
  number: 42,
  message_id: "root-task-1",
  channel_id: "ch-1",
  channel_name: "lantor-dev",
  title: "Upgrade mobile GitHub cache",
  status: "in_review",
  version: 1,
  assignee_id: "agent-1",
  assignee_name: "Theo",
  created_at: "2026-12-05T09:00:00Z",
  updated_at: "2026-12-05T11:00:00Z",
  ...overrides,
});

const message = (overrides: Partial<Message> = {}): Message => ({
  id: "msg-1",
  seq: 1,
  channel_id: "ch-1",
  thread_root_id: null,
  sender_agent_id: "agent-1",
  sender_name: "Theo",
  sender_role: "agent",
  body: "Body",
  is_task: false,
  thread_followed: false,
  delivery_state: "complete",
  stream_key: "",
  task_number: null,
  task_status: null,
  attachments: [],
  artifacts: [],
  created_at: "2026-12-05T11:10:00Z",
  updated_at: "2026-12-05T11:10:00Z",
  ...overrides,
});

test("compactTriageSnippet strips markdown noise and truncates cleanly", () => {
  const result = compactTriageSnippet(
    "### Verdict\n**All 554 tests passed** in [inbox.rs](file:///tmp/inbox.rs) with `staleWhileRevalidate: true`.\n```rust\nfn main() {}\n```",
    90,
  );
  assert.ok(result);
  assert.equal(result.includes("###"), false);
  assert.equal(result.includes("**"), false);
  assert.equal(result.includes("```"), false);
  assert.ok(result.startsWith("Verdict All 554 tests passed in inbox.rs"));
  assert.ok(result.length <= 90);
});

test("deriveTriageItems prioritizes decisions before reviews and attaches thread context slices", () => {
  const agents = [agent()];
  const tasks = [
    task({ id: "task-review", number: 42, message_id: "root-42", status: "in_review", updated_at: "2026-12-05T10:00:00Z" }),
    task({ id: "task-stalled", number: 43, message_id: "root-43", status: "in_progress", created_at: "2026-12-01T10:00:00Z", updated_at: "2026-12-01T10:00:00Z" }),
  ];
  const needsYou = deriveNeedsYou([decision()], tasks, [], NOW);
  const messages: Message[] = [
    message({ id: "root-42", body: "Upgrade mobile GitHub cache" }),
    message({ id: "reply-42", thread_root_id: "root-42", body: "All 554 Rust tests and 10 Playwright scenarios passed; ready for merge.", created_at: "2026-12-05T11:30:00Z" }),
  ];
  const threadActivities: ThreadActivity[] = [
    { thread_root_id: "root-42", channel_id: "ch-1", unread_count: 1, reply_count: 4, latest_message_id: "reply-42", latest_activity_at: "2026-12-05T11:30:00Z" },
  ];
  const artifacts: Artifact[] = [
    { id: "art-1", channel_id: "ch-1", thread_root_id: "root-42", message_id: "reply-42", kind: "markdown", title: "Benchmarks", summary: "", content: "", metadata: {}, created_at: "2026-12-05T11:30:00Z" },
  ];

  const items = deriveTriageItems({ needsYou, agents, messages, threadActivities, artifacts });
  assert.deepEqual(items.map((item) => item.kind), ["decision", "review", "stalled"]);
  assert.equal(items[1].kind, "review");
  if (items[1].kind === "review") {
    assert.equal(items[1].latestSummary, "All 554 Rust tests and 10 Playwright scenarios passed; ready for merge.");
    assert.equal(items[1].replyCount, 4);
    assert.equal(items[1].artifactCount, 1);
  }

  // Deferring the first item moves it to the back while preserving relative order of the rest.
  const reordered = orderTriageItems(items, [items[0].id]);
  assert.deepEqual(reordered.map((item) => item.kind), ["review", "stalled", "decision"]);
  assert.equal(clampDeckIndex(5, reordered.length), 2);
  assert.equal(clampDeckIndex(-1, reordered.length), 0);
  assert.equal(clampDeckIndex(1, 0), 0);

  // Filtering and grouping preserve 1:1 linear navigation order, placing deferred items in a tail group.
  assert.deepEqual(filterTriageItems(items, "all").map((item) => item.kind), ["decision", "review", "stalled"]);
  assert.deepEqual(filterTriageItems(items, "review").map((item) => item.kind), ["review"]);
  const baseGroups = groupTriageItems(items);
  assert.deepEqual(baseGroups.map((g) => [g.kind, g.entries.map((e) => e.index)]), [
    ["decision", [0]],
    ["review", [1]],
    ["stalled", [2]],
  ]);
  const deferredGroups = groupTriageItems(reordered, [items[0].id]);
  assert.deepEqual(deferredGroups.map((g) => [g.kind, g.entries.map((e) => e.index)]), [
    ["review", [0]],
    ["stalled", [1]],
    ["deferred", [2]],
  ]);
});

test("deriveFleetSnapshot stays hidden when workspace is idle and aggregates working, queued, and errored agents", () => {
  const idleNeeds = deriveNeedsYou([], [], [], NOW);
  const idleFleet = deriveFleetSnapshot({
    agents: [agent()],
    runs: [],
    workItems: [],
    activities: [],
    channels: [channel()],
    needsYou: idleNeeds,
  });
  assert.equal(idleFleet.visible, false);
  assert.equal(idleFleet.totalActive, 0);

  // Needs-you items alone never show the live fleet indicator (Needs you owns its own primary nav entry).
  const needsOnlyFleet = deriveFleetSnapshot({
    agents: [agent()],
    runs: [],
    workItems: [],
    activities: [],
    channels: [channel()],
    needsYou: deriveNeedsYou([decision()], [task()], [], NOW),
  });
  assert.equal(needsOnlyFleet.visible, false);
  assert.equal(needsOnlyFleet.needsYouCount, 2);

  const agents = [
    agent({ id: "a-theo", handle: "Theo", status: "running" }),
    agent({ id: "a-neon", handle: "Neon", status: "idle" }),
    agent({ id: "a-arch", handle: "arch", status: "error" }),
  ];
  const runs: AgentRun[] = [
    { id: "run-1", agent_id: "a-theo", provider: "antigravity", status: "running", summary: "", started_at: "2026-12-05T11:58:00Z", stopped_at: null },
  ];
  const workItems: AgentWorkItem[] = [
    {
      id: "wi-1", agent_id: "a-theo", agent_handle: "Theo", channel_id: "ch-1", thread_root_id: "root-1",
      source_message_id: "root-1", source_kind: "mention", title: "Build Triage Deck", status: "running",
      priority: 80, task_number: 51, run_id: "run-1", created_at: "2026-12-05T11:58:00Z", updated_at: "2026-12-05T11:59:30Z",
    },
    {
      id: "wi-2", agent_id: "a-neon", agent_handle: "Neon", channel_id: "ch-1", thread_root_id: null,
      source_message_id: "root-2", source_kind: "mention", title: "Review PR #324", status: "queued",
      priority: 50, task_number: null, run_id: null, created_at: "2026-12-05T11:59:00Z", updated_at: "2026-12-05T11:59:00Z",
    },
  ];
  const activities: AgentActivity[] = [
    {
      id: "act-1", agent_id: "a-theo", agent_handle: "Theo", run_id: "run-1",
      kind: "command", phase: "command", status: "active",
      title: "Running Playwright E2E", summary: "", detail: "npm run test:triage-deck",
      metadata: { run_command_count: 5, run_file_edit_count: 3 }, created_at: "2026-12-05T11:59:45Z",
    },
  ];
  const activeNeeds = deriveNeedsYou([decision()], [task()], [], NOW);
  const fleet = deriveFleetSnapshot({
    agents,
    runs,
    workItems,
    activities,
    channels: [channel()],
    needsYou: activeNeeds,
  });

  assert.equal(fleet.visible, true);
  assert.equal(fleet.working.length, 1);
  assert.equal(fleet.working[0].agent.handle, "Theo");
  assert.equal(fleet.working[0].channelName, "#lantor-dev");
  assert.equal(fleet.working[0].headline, "Running Playwright E2E");
  assert.deepEqual(fleet.working[0].toolCalls, { commands: 5, edits: 3 });
  assert.equal(fleet.queued.length, 1);
  assert.equal(fleet.queued[0].agent.handle, "Neon");
  assert.equal(fleet.errors.length, 1);
  assert.equal(fleet.errors[0].agent.handle, "arch");
  assert.equal(fleet.needsYouCount, 2);

  // Surface partitioning distinguishes runs already visible on screen from off-surface work.
  assert.deepEqual(
    deriveFleetSurfaceSummary(fleet, "ch-1", "root-1"),
    { offSurfaceCount: 2, allOnCurrentSurface: false },
  );
  const localOnlyFleet = deriveFleetSnapshot({
    agents: [agent({ id: "a-theo", handle: "Theo", status: "running" })],
    runs,
    workItems: [workItems[0]],
    activities,
    channels: [channel()],
    needsYou: idleNeeds,
  });
  assert.deepEqual(
    deriveFleetSurfaceSummary(localOnlyFleet, "ch-1", "root-1"),
    { offSurfaceCount: 0, allOnCurrentSurface: true },
  );
  assert.deepEqual(
    deriveFleetSurfaceSummary(localOnlyFleet, "ch-1", null),
    { offSurfaceCount: 1, allOnCurrentSurface: false },
  );
});

test("triage swipe capabilities, thresholds, rubber-banding, and velocity release rules", () => {
  // Review & stalled tasks always support right-swipe Done, even as the final card;
  // left-swipe Defer requires another item to step to.
  assert.deepEqual(deriveTriageSwipeCapabilities({ kind: "review" }, 3, "card"), { left: "defer", right: "done" });
  assert.deepEqual(deriveTriageSwipeCapabilities({ kind: "stalled" }, 1, "card"), { left: null, right: "done" });
  assert.deepEqual(deriveTriageSwipeCapabilities({ kind: "review" }, 1, "rail"), { left: null, right: "done" });

  // Decisions never auto-submit on swipe: left defers, right steps back on cards only.
  assert.deepEqual(deriveTriageSwipeCapabilities({ kind: "decision" }, 3, "card"), { left: "defer", right: "prev" });
  assert.deepEqual(deriveTriageSwipeCapabilities({ kind: "decision" }, 1, "card"), { left: null, right: null });
  assert.deepEqual(deriveTriageSwipeCapabilities({ kind: "decision" }, 3, "rail"), { left: "defer", right: null });

  // Adaptive thresholds scale safely with surface width.
  assert.equal(triageSwipeThreshold(0, "card"), 76);
  assert.equal(triageSwipeThreshold(360, "card"), 76);
  assert.equal(triageSwipeThreshold(640, "card"), 112);
  assert.equal(triageSwipeThreshold(280, "rail"), 78);

  // Unsupported direction rubber-bands gently instead of claiming an action.
  const rubber = triageSwipeDisplacement(-180, { left: null, right: "done" }, 140);
  assert.equal(rubber.action, null);
  assert.ok(rubber.offset < 0 && Math.abs(rubber.offset) <= 26);

  // Supported direction tracks 1:1 up to maxTravel and softens smoothly past it.
  const linear = triageSwipeDisplacement(90, { left: "defer", right: "done" }, 140);
  assert.equal(linear.action, "done");
  assert.equal(linear.offset, 90);
  const overdrag = triageSwipeDisplacement(260, { left: "defer", right: "done" }, 140);
  assert.ok(overdrag.offset > 140 && overdrag.offset <= 164);

  // Recent velocity over the last 100ms commits quick flicks and cancels flick-backs.
  const samples: Array<{ x: number; t: number }> = [];
  addTriageSwipeSample(samples, { x: 100, t: 1000 });
  addTriageSwipeSample(samples, { x: 130, t: 1040 });
  addTriageSwipeSample(samples, { x: 165, t: 1080 });
  const rightVelocity = triageSwipeReleaseVelocity(samples, 1090);
  assert.ok(rightVelocity > 0.7);
  assert.deepEqual(
    resolveTriageSwipeRelease({
      dx: 48,
      velocity: rightVelocity,
      threshold: 104,
      capabilities: { left: "defer", right: "done" },
      surface: "card",
    }),
    { action: "done", direction: "right" },
  );

  // Flicking back toward center cancels even past the distance threshold.
  assert.equal(
    resolveTriageSwipeRelease({
      dx: 120,
      velocity: -0.6,
      threshold: 104,
      capabilities: { left: "defer", right: "done" },
      surface: "card",
    }),
    null,
  );

  // Distance past threshold commits even with zero release velocity (synthetic or paused release).
  assert.deepEqual(
    resolveTriageSwipeRelease({
      dx: -115,
      velocity: 0,
      threshold: 104,
      capabilities: { left: "defer", right: "done" },
      surface: "card",
    }),
    { action: "defer", direction: "left" },
  );

  // Unsupported direction never commits regardless of distance or speed.
  assert.equal(
    resolveTriageSwipeRelease({
      dx: -180,
      velocity: -1.2,
      threshold: 76,
      capabilities: { left: null, right: "done" },
      surface: "card",
    }),
    null,
  );

  // macOS 27 WKWebView direct-touch mousedown delay classification.
  assert.equal(isDelayedDirectTouchMouseDown(0), false);
  assert.equal(isDelayedDirectTouchMouseDown(2), false);
  assert.equal(isDelayedDirectTouchMouseDown(9), false);
  assert.equal(isDelayedDirectTouchMouseDown(10), true);
  assert.equal(isDelayedDirectTouchMouseDown(57), true);
  assert.equal(isDelayedDirectTouchMouseDown(127), true);
});

test("formatChannelNameLabel hides internal dm:<uuid> channel names behind a clean DM label", () => {
  assert.equal(isDmChannelName("dm:6d459443-8b58-4707-8100-febe65e4ae02"), true);
  assert.equal(isDmChannelName("DM:abc"), true);
  assert.equal(isDmChannelName("vllm-dev"), false);
  assert.equal(isDmChannelName(null), false);

  assert.equal(formatChannelNameLabel("dm:6d459443-8b58-4707-8100-febe65e4ae02"), "DM");
  assert.equal(formatChannelNameLabel("dm:6d459443-8b58-4707-8100-febe65e4ae02", "Direct message"), "Direct message");
  assert.equal(formatChannelNameLabel("vllm-dev"), "#vllm-dev");
  assert.equal(formatChannelNameLabel("#lantor-dev"), "#lantor-dev");
  assert.equal(formatChannelNameLabel(""), "");
});
