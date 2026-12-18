import assert from "node:assert/strict";
import test from "node:test";
import {
  buildActivityFeedItems,
  buildOwnerMentionHandles,
  countActivityFeedUnread,
  dedupeActivityFeedForAll,
  messageMentionsOwner,
} from "../src/activity-feed";
import type { Agent, Channel, Message, ThreadActivity } from "../src/types";

const at = (seconds: number) => new Date(Date.UTC(2026, 11, 16, 8, 0, seconds)).toISOString();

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

function makeChannel(id: string, overrides: Partial<Channel> = {}): Channel {
  return {
    id,
    name: id,
    description: "",
    kind: "channel",
    dm_agent_id: null,
    unread_count: 0,
    agent_unread_count: 0,
    first_unread_root_seq: null,
    github_unread_count: 0,
    github_unread_from_inbox: false,
    github_review_synced_at: null,
    github_issue_synced_at: null,
    latest_message_at: at(10),
    ...overrides,
  };
}

function makeMessage(id: string, channelId: string, seq: number, overrides: Partial<Message> = {}): Message {
  return {
    id,
    seq,
    channel_id: channelId,
    thread_root_id: null,
    sender_agent_id: "agent-arch",
    sender_name: "arch",
    sender_role: "agent",
    body: `Message ${id}`,
    is_task: false,
    thread_followed: true,
    delivery_state: "complete",
    stream_key: "",
    task_number: null,
    task_status: null,
    attachments: [],
    artifacts: [],
    created_at: at(seq),
    updated_at: at(seq),
    ...overrides,
  };
}

function makeActivity(threadRootId: string, channelId: string, overrides: Partial<ThreadActivity> = {}): ThreadActivity {
  return {
    thread_root_id: threadRootId,
    channel_id: channelId,
    reply_count: 1,
    unread_count: 0,
    agent_unread_count: 0,
    first_unread_agent_message_id: null,
    latest_message_id: `${threadRootId}-latest`,
    latest_activity_at: at(20),
    ...overrides,
  };
}

test("countActivityFeedUnread is accurate before messages are hydrated across channels and old threads", () => {
  const channels = [
    makeChannel("vllm-dev", { unread_count: 3, agent_unread_count: 3, latest_message_at: at(50) }),
    makeChannel("dm-arch", { kind: "dm", dm_agent_id: "agent-arch", unread_count: 1, agent_unread_count: 1, latest_message_at: at(40) }),
    makeChannel("system-only", { unread_count: 2, agent_unread_count: 0, latest_message_at: at(60) }),
  ];
  // Two unread threads in #vllm-dev (roots outside compact bootstrap window) + 1 top-level unread in DM.
  const threadActivities = [
    makeActivity("old-root-1", "vllm-dev", { unread_count: 1, agent_unread_count: 1, latest_activity_at: at(30) }),
    makeActivity("old-root-2", "vllm-dev", { unread_count: 2, agent_unread_count: 2, latest_activity_at: at(50) }),
    makeActivity("deleted-channel-root", "missing-channel", { unread_count: 5, agent_unread_count: 5, latest_activity_at: at(55) }),
  ];

  // Zero messages hydrated (mobile cold start or user sitting in another channel).
  assert.equal(
    countActivityFeedUnread({
      channels,
      threadActivities,
      messages: [],
      unfollowedThreadIds: new Set(),
      dismissedItems: {},
      readItems: {},
    }),
    3,
  );

  // Optimistically marking old-root-1 read must NOT synthesize a phantom channel unread
  // while channels still holds the pre-refresh agent_unread_count of 3.
  assert.equal(
    countActivityFeedUnread({
      channels,
      threadActivities,
      messages: [],
      unfollowedThreadIds: new Set(),
      dismissedItems: {},
      readItems: { "thread:old-root-1": at(30) },
    }),
    2,
  );

  // Dismissing dm-arch clears it until a newer message arrives.
  assert.equal(
    countActivityFeedUnread({
      channels,
      threadActivities,
      messages: [],
      unfollowedThreadIds: new Set(),
      dismissedItems: { "dm:dm-arch": at(40) },
      readItems: { "thread:old-root-1": at(30) },
    }),
    1,
  );
});

test("countActivityFeedUnread counts both top-level and thread unreads in the same channel", () => {
  const channels = [
    // 1 unread top-level message + 2 unread replies in thread-a = 3 total agent_unread_count.
    makeChannel("lantor-dev", { unread_count: 3, agent_unread_count: 3, latest_message_at: at(30) }),
  ];
  const threadActivities = [
    makeActivity("thread-a", "lantor-dev", { unread_count: 2, agent_unread_count: 2, latest_activity_at: at(25) }),
  ];

  assert.equal(
    countActivityFeedUnread({
      channels,
      threadActivities,
      messages: [],
      unfollowedThreadIds: new Set(),
      dismissedItems: {},
      readItems: {},
    }),
    2,
  );
});

test("buildActivityFeedItems keeps unread threads whose roots were not loaded in compact bootstrap", () => {
  const arch = makeAgent("agent-arch", "arch");
  const vllm = makeChannel("vllm-dev", { unread_count: 1, agent_unread_count: 1, latest_message_at: at(45) });
  // Only the live SSE reply is in visibleMessages; its root (22 roots older) is absent.
  const liveReply = makeMessage("reply-live", "vllm-dev", 45, {
    thread_root_id: "older-root",
    body: "Live investigation result",
  });
  const activity = makeActivity("older-root", "vllm-dev", {
    unread_count: 1,
    agent_unread_count: 1,
    first_unread_agent_message_id: liveReply.id,
    latest_message_id: liveReply.id,
    latest_activity_at: at(45),
  });

  const items = buildActivityFeedItems({
    channels: [vllm],
    agents: [arch],
    messages: [liveReply],
    threadActivities: [activity],
    unfollowedThreadIds: new Set(),
    ownerMentionHandles: ["@Dylan"],
  });

  assert.deepEqual(items.map((item) => [item.id, item.unread, item.newCount]), [
    ["thread:older-root", true, 1],
  ]);
});

test("buildOwnerMentionHandles excludes agent handles such as @Theo and matches boundaries", () => {
  const agents = [makeAgent("a1", "Theo"), makeAgent("a2", "arch")];
  assert.deepEqual(buildOwnerMentionHandles("Dylan", agents), ["@Dylan"]);
  assert.deepEqual(buildOwnerMentionHandles("Dylan Chen", agents), ["@Dylan Chen", "@Dylan"]);
  assert.deepEqual(buildOwnerMentionHandles("Theo", agents), []);
  assert.deepEqual(buildOwnerMentionHandles("Me", agents), []);

  assert.equal(messageMentionsOwner("Ping @Dylan for review", ["@Dylan"]), true);
  assert.equal(messageMentionsOwner("@Dylan，看一下", ["@Dylan"]), true);
  assert.equal(messageMentionsOwner("Contact foo@dylan.com", ["@Dylan"]), false);
  assert.equal(messageMentionsOwner("Mentioning @Theo only", ["@Dylan"]), false);
});

test("mentions check per-message unreadness and dedupe against their parent conversation", () => {
  const arch = makeAgent("agent-arch", "arch");
  const channel = makeChannel("vllm-dev", { unread_count: 1, agent_unread_count: 1, latest_message_at: at(30) });
  const root = makeMessage("root-1", "vllm-dev", 10, { sender_role: "owner", sender_agent_id: null, sender_name: "Dylan" });
  const oldMention = makeMessage("reply-old", "vllm-dev", 20, {
    thread_root_id: root.id,
    body: "@Dylan old report from yesterday",
  });
  const newReply = makeMessage("reply-new", "vllm-dev", 30, {
    thread_root_id: root.id,
    body: "Follow-up without mention",
  });
  const activity = makeActivity(root.id, "vllm-dev", {
    reply_count: 2,
    unread_count: 1,
    agent_unread_count: 1,
    first_unread_agent_message_id: newReply.id,
    latest_message_id: newReply.id,
    latest_activity_at: at(30),
  });

  const items = buildActivityFeedItems({
    channels: [channel],
    agents: [arch],
    messages: [root, oldMention, newReply],
    threadActivities: [activity],
    unfollowedThreadIds: new Set(),
    ownerMentionHandles: ["@Dylan"],
  });

  const oldMentionItem = items.find((item) => item.id === `mention:${oldMention.id}`);
  assert.ok(oldMentionItem);
  assert.equal(oldMentionItem.unread, false, "old mention must not revive when a later reply arrives");
  assert.equal(oldMentionItem.newCount, 0);

  // Now test a brand-new unread mention: it is unread in Mentions tab, but deduped in All/Unread.
  const freshMention = makeMessage("reply-mention", "vllm-dev", 40, {
    thread_root_id: root.id,
    body: "@Dylan please take a look",
  });
  const updatedItems = buildActivityFeedItems({
    channels: [makeChannel("vllm-dev", { unread_count: 2, agent_unread_count: 2, latest_message_at: at(40) })],
    agents: [arch],
    messages: [root, oldMention, newReply, freshMention],
    threadActivities: [
      makeActivity(root.id, "vllm-dev", {
        reply_count: 3,
        unread_count: 2,
        agent_unread_count: 2,
        first_unread_agent_message_id: newReply.id,
        latest_message_id: freshMention.id,
        latest_activity_at: at(40),
      }),
    ],
    unfollowedThreadIds: new Set(),
    ownerMentionHandles: ["@Dylan"],
  });

  const freshMentionItem = updatedItems.find((item) => item.id === `mention:${freshMention.id}`);
  assert.ok(freshMentionItem);
  assert.equal(freshMentionItem.unread, true);
  assert.equal(freshMentionItem.newCount, 1);
  assert.equal(freshMentionItem.threadId, root.id);

  const dedupedAll = dedupeActivityFeedForAll(updatedItems);
  assert.deepEqual(dedupedAll.map((item) => item.id), [`thread:${root.id}`]);
  assert.equal(dedupedAll.filter((item) => item.unread).length, 1);
});
