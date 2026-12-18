import assert from "node:assert/strict";
import test from "node:test";
import {
  countTopicsByFilter,
  enrichActiveTopics,
  filterActiveTopics,
  filterSavedMessages,
  githubStateLabel,
  isOpenGithubTopic,
  shortGithubRef,
} from "../src/topics";
import type { ActiveTopic, Agent, AgentWorkItem, Decision, SavedMessage, Task, ThreadActivity } from "../src/types";

const at = (hoursAgo: number) => new Date(Date.UTC(2026, 11, 18, 10, 0, 0) - hoursAgo * 3_600_000).toISOString();

function makeAgent(id: string, handle: string): Agent {
  return {
    id,
    handle,
    display_name: handle,
    role: "agent",
    status: "idle",
    runtime: "codex",
    model: "",
    reasoning_effort: "",
    service_tier: "",
    avatar: handle[0] ?? "A",
    description: "",
    launch_command: "",
    environment_variables: "",
    working_directory: "",
    workspace_exists: false,
    workspace_memory_path: "",
    workspace_memory_exists: false,
    workspace_entries: [],
    details_loaded: true,
    daily_budget_micros: 0,
    subscription_status: null,
  };
}

function makeTopic(rootId: string, overrides: Partial<ActiveTopic> = {}): ActiveTopic {
  return {
    thread_root_id: rootId,
    channel_id: "ch-vllm",
    channel_name: "vllm-dev",
    channel_kind: "channel",
    title: `Topic ${rootId}`,
    custom_title: false,
    root_preview: `Root ${rootId}`,
    latest_preview: `Latest ${rootId}`,
    latest_sender_name: "Speed",
    latest_sender_role: "agent",
    reply_count: 5,
    agent_unread_count: 0,
    open_decision_count: 0,
    has_active_work: false,
    created_at: at(10),
    latest_activity_at: at(2),
    pinned: false,
    archived_at: null,
    is_archived: false,
    participants: [{ sender_role: "agent", sender_name: "Speed", sender_agent_id: "agent-speed" }],
    github_url: null,
    github_kind: null,
    github_number: null,
    github_repository: null,
    github_state: null,
    github_review_decision: null,
    github_checks_status: null,
    task_id: null,
    task_number: null,
    task_status: null,
    task_assignee_id: null,
    ...overrides,
  };
}

test("enrichActiveTopics merges live working agents, open decisions, unread counts, and legacy tasks", () => {
  const speed = makeAgent("agent-speed", "Speed");
  const arch = makeAgent("agent-arch", "arch");
  const openPr = makeTopic("pr-75219", {
    title: "[Rust Frontend] LoRA prefix support",
    github_url: "https://github.com/vllm-project/vllm/pull/75219",
    github_kind: "pull_request",
    github_number: 75219,
    github_repository: "vllm-project/vllm",
    github_state: "draft",
  });
  const mergedPr = makeTopic("pr-74264", {
    title: "Merged cleanup PR",
    github_url: "https://github.com/vllm-project/vllm/pull/74264",
    github_kind: "pull_request",
    github_number: 74264,
    github_repository: "vllm-project/vllm",
    github_state: "merged",
    is_archived: true,
  });
  const chatTopic = makeTopic("chat-roadmap", {
    channel_id: "ch-lantor",
    channel_name: "lantor-dev",
    title: "Task model first-principles redesign",
    pinned: true,
    latest_activity_at: at(48),
  });

  const workItems: AgentWorkItem[] = [
    {
      id: "wi-1",
      agent_id: speed.id,
      agent_handle: speed.handle,
      agent_display_name: speed.display_name,
      channel_id: "ch-vllm",
      channel_name: "vllm-dev",
      thread_root_id: openPr.thread_root_id,
      source_message_id: openPr.thread_root_id,
      task_id: null,
      task_number: null,
      kind: "mention",
      title: "Review PR",
      status: "running",
      priority: 80,
      attempt_count: 1,
      last_error: "",
      context: "",
      source_kind: "manual",
      created_at: at(1),
      started_at: at(1),
      finished_at: null,
    },
  ];
  const decisions: Decision[] = [
    {
      id: "dec-1",
      message_id: "msg-dec",
      channel_id: "ch-vllm",
      channel_name: "vllm-dev",
      thread_root_id: openPr.thread_root_id,
      requester_agent_id: arch.id,
      requester_handle: arch.handle,
      task_id: null,
      task_number: null,
      title: "Approve fallback strategy?",
      context: "",
      options: [],
      status: "open",
      answer_option_id: null,
      answer_note: "",
      answer_message_id: null,
      resolved_at: null,
      created_at: at(1),
      updated_at: at(1),
    },
  ];
  const threadActivities: ThreadActivity[] = [
    {
      thread_root_id: openPr.thread_root_id,
      channel_id: "ch-vllm",
      reply_count: 14,
      unread_count: 2,
      agent_unread_count: 2,
      latest_message_id: "m-latest",
      latest_activity_at: at(0.1),
    },
  ];
  const tasks: Task[] = [
    {
      id: "task-pr",
      number: 168,
      message_id: openPr.thread_root_id,
      channel_id: "ch-vllm",
      title: "Review vllm#75219",
      status: "in_progress",
      version: 1,
      channel_name: "vllm-dev",
      assignee_id: speed.id,
      assignee_name: "Speed",
      github_url: openPr.github_url,
      created_at: at(10),
      updated_at: at(1),
    },
  ];

  const enriched = enrichActiveTopics({
    topics: [openPr, mergedPr, chatTopic],
    agents: [speed, arch],
    workItems,
    decisions,
    threadActivities,
    tasks,
  });

  const prRow = enriched.find((t) => t.thread_root_id === openPr.thread_root_id)!;
  assert.equal(prRow.workingAgents.length, 1);
  assert.equal(prRow.openDecisions.length, 1);
  assert.equal(prRow.liveUnreadCount, 2);
  assert.equal(prRow.liveReplyCount, 14);
  assert.equal(prRow.legacyTask, null, "GitHub-linked topics do not surface legacy task controls");
  assert.equal(shortGithubRef(prRow), "vllm#75219");
  assert.equal(githubStateLabel(prRow.github_state), "Draft");
  assert.equal(isOpenGithubTopic(prRow), true);
  assert.equal(isOpenGithubTopic(mergedPr), false);

  assert.deepEqual(countTopicsByFilter(enriched), {
    active: 2,
    working: 1,
    prs: 1,
    pinned: 1,
    archive: 1,
  });

  // Pinned topics always sort first in Active, followed by live attention.
  assert.deepEqual(
    filterActiveTopics(enriched, { filter: "active" }).map((t) => t.thread_root_id),
    [chatTopic.thread_root_id, openPr.thread_root_id],
  );
  // Instant search matches PR numbers, handles, and keywords.
  assert.deepEqual(
    filterActiveTopics(enriched, { filter: "active", query: "#75219 @speed" }).map((t) => t.thread_root_id),
    [openPr.thread_root_id],
  );
  assert.deepEqual(
    filterActiveTopics(enriched, { filter: "archive" }).map((t) => t.thread_root_id),
    [mergedPr.thread_root_id],
  );
});

test("filterSavedMessages scopes by channel and filters across body, sender, and channel", () => {
  const saved: SavedMessage[] = [
    {
      id: "s1",
      message_id: "m1",
      channel_id: "ch-vllm",
      channel_name: "vllm-dev",
      thread_root_id: "pr-75219",
      sender_name: "Pro-Speed",
      sender_role: "agent",
      body: "LoRA cache eviction benchmark notes",
      message_created_at: at(2),
      created_at: at(1),
    },
    {
      id: "s2",
      message_id: "m2",
      channel_id: "ch-lantor",
      channel_name: "lantor-dev",
      thread_root_id: null,
      sender_name: "Dylan",
      sender_role: "owner",
      body: "First-principles Topics checklist",
      message_created_at: at(4),
      created_at: at(3),
    },
  ];
  assert.deepEqual(filterSavedMessages(saved).map((s) => s.id), ["s1", "s2"]);
  assert.deepEqual(filterSavedMessages(saved, { channelId: "ch-vllm" }).map((s) => s.id), ["s1"]);
  assert.deepEqual(filterSavedMessages(saved, { query: "checklist dylan" }).map((s) => s.id), ["s2"]);
  assert.deepEqual(filterSavedMessages(saved, { channelId: "ch-vllm", query: "checklist" }), []);
});
