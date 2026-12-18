import type {
  ActiveTopic,
  Agent,
  AgentWorkItem,
  Channel,
  Decision,
  Message,
  SavedMessage,
  Task,
  ThreadActivity,
} from "./types";

export type TopicsFilter = "active" | "working" | "prs" | "pinned" | "saved" | "archive";

export type EnrichedTopic = ActiveTopic & {
  workingAgents: Agent[];
  openDecisions: Decision[];
  liveUnreadCount: number;
  liveReplyCount: number;
  liveLatestAt: string;
  legacyTask: Task | null;
};

export type TopicFilterCriteria = {
  filter: TopicsFilter;
  channelId?: string | null;
  agentId?: string | null;
  query?: string;
};

const ACTIVE_WORK_STATUSES = new Set(["queued", "running", "cancelling"]);
export const MULTI_TURN_TOPIC_DECAY_MS = 48 * 60 * 60 * 1000;
export const SINGLE_REPLY_TOPIC_DECAY_MS = 12 * 60 * 60 * 1000;

function timestampMs(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function isDecayedByActivity(replyCount: number, latestAt: string, nowMs: number): boolean {
  const latestMs = timestampMs(latestAt);
  if (latestMs <= 0) return true;
  const limitMs = replyCount >= 2 ? MULTI_TURN_TOPIC_DECAY_MS : SINGLE_REPLY_TOPIC_DECAY_MS;
  return nowMs - latestMs > limitMs;
}

export function isOpenGithubTopic(topic: Pick<ActiveTopic, "github_url" | "github_state">): boolean {
  if (!topic.github_url) return false;
  const state = topic.github_state?.toLowerCase();
  return state !== "merged" && state !== "closed";
}

export function githubStateLabel(state: string | null | undefined): string {
  switch (state?.toLowerCase()) {
    case "draft":
      return "Draft";
    case "open":
      return "Open";
    case "merged":
      return "Merged";
    case "closed":
      return "Closed";
    default:
      return "PR";
  }
}

export function shortGithubRef(topic: Pick<ActiveTopic, "github_repository" | "github_number">): string | null {
  if (!topic.github_number) return null;
  if (!topic.github_repository) return `#${topic.github_number}`;
  const repoShort = topic.github_repository.split("/").pop() ?? topic.github_repository;
  return `${repoShort}#${topic.github_number}`;
}

/** Merges server-fetched ActiveTopic snapshots with live in-memory work items,
 * decisions, thread activities, and tasks so Working / Decision / Unread
 * signals update immediately on SSE/Tauri events. */
export function enrichActiveTopics(input: {
  topics: readonly ActiveTopic[];
  agents: readonly Agent[];
  workItems: readonly AgentWorkItem[];
  decisions: readonly Decision[];
  threadActivities: readonly ThreadActivity[];
  tasks: readonly Task[];
}): EnrichedTopic[] {
  const agentsById = new Map(input.agents.map((agent) => [agent.id, agent]));
  const activitiesByRoot = new Map(
    input.threadActivities.map((activity) => [activity.thread_root_id, activity]),
  );
  const tasksById = new Map(
    input.tasks.map((task) => [task.id, task]),
  );
  const tasksByRoot = new Map(
    input.tasks.map((task) => [task.message_id, task]),
  );

  const workingAgentsByRoot = new Map<string, Agent[]>();
  for (const item of input.workItems) {
    if (!ACTIVE_WORK_STATUSES.has(item.status)) continue;
    const rootId = item.thread_root_id ?? item.source_message_id;
    if (!rootId) continue;
    const agent = agentsById.get(item.agent_id);
    if (!agent) continue;
    const list = workingAgentsByRoot.get(rootId);
    if (list) {
      if (!list.some((existing) => existing.id === agent.id)) list.push(agent);
    } else {
      workingAgentsByRoot.set(rootId, [agent]);
    }
  }

  const decisionsByRoot = new Map<string, Decision[]>();
  for (const decision of input.decisions) {
    if (decision.status !== "open") continue;
    const rootId = decision.thread_root_id ?? decision.message_id;
    if (!rootId) continue;
    const list = decisionsByRoot.get(rootId);
    if (list) list.push(decision);
    else decisionsByRoot.set(rootId, [decision]);
  }

  if (!Array.isArray(input.topics)) return [];

  return input.topics.map((topic) => {
    const activity = activitiesByRoot.get(topic.thread_root_id);
    const workingAgents = workingAgentsByRoot.get(topic.thread_root_id) ?? [];
    const openDecisions = decisionsByRoot.get(topic.thread_root_id) ?? [];
    const liveUnreadCount = activity ? (activity.agent_unread_count ?? 0) : topic.agent_unread_count;
    const liveReplyCount = activity?.reply_count != null
      ? Math.max(topic.reply_count, activity.reply_count)
      : topic.reply_count;
    const liveLatestAt = activity && timestampMs(activity.latest_activity_at) > timestampMs(topic.latest_activity_at)
      ? activity.latest_activity_at
      : topic.latest_activity_at;
    const legacyTask = !topic.github_url
      ? ((topic.task_id ? tasksById.get(topic.task_id) : undefined) ?? tasksByRoot.get(topic.thread_root_id) ?? null)
      : null;
    const hasLiveAttention = workingAgents.length > 0 || openDecisions.length > 0;
    const archivedCutoffMs = timestampMs(topic.archived_at);
    const liveLatestMs = timestampMs(liveLatestAt);
    const topicLatestMs = timestampMs(topic.latest_activity_at);
    const manuallyArchived = Boolean(topic.archived_at) && !topic.pinned && liveLatestMs <= archivedCutoffMs;
    const githubState = topic.github_state?.toLowerCase();
    const githubClosed = githubState === "merged" || githubState === "closed";
    const reawakenedByLiveReply = !githubClosed && liveLatestMs > topicLatestMs && liveReplyCount >= 1;
    const isArchived = manuallyArchived
      ? true
      : topic.pinned || hasLiveAttention || reawakenedByLiveReply
        ? false
        : topic.is_archived;

    return {
      ...topic,
      has_active_work: workingAgents.length > 0 || topic.has_active_work,
      open_decision_count: openDecisions.length,
      agent_unread_count: liveUnreadCount,
      is_archived: isArchived,
      workingAgents,
      openDecisions,
      liveUnreadCount,
      liveReplyCount,
      liveLatestAt,
      legacyTask,
    };
  });
}

function matchesQuery(topic: EnrichedTopic, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const tokens = needle.split(/\s+/).filter(Boolean);
  const haystack = [
    topic.title,
    topic.root_preview,
    topic.latest_preview,
    topic.channel_name,
    topic.latest_sender_name,
    topic.github_repository ?? "",
    topic.github_number ? `#${topic.github_number}` : "",
    shortGithubRef(topic) ?? "",
    topic.task_number ? `#${topic.task_number}` : "",
    ...topic.participants.map((p) => p.sender_name),
    ...topic.workingAgents.flatMap((a) => [a.display_name, `@${a.handle}`]),
  ].join(" ").toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

export function compareTopics(left: EnrichedTopic, right: EnrichedTopic): number {
  if (left.is_archived !== right.is_archived) return left.is_archived ? 1 : -1;
  if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
  const leftLive = (left.openDecisions.length > 0 ? 2 : 0) + (left.workingAgents.length > 0 ? 1 : 0);
  const rightLive = (right.openDecisions.length > 0 ? 2 : 0) + (right.workingAgents.length > 0 ? 1 : 0);
  if (leftLive !== rightLive) return rightLive - leftLive;
  return timestampMs(right.liveLatestAt) - timestampMs(left.liveLatestAt);
}

export function filterActiveTopics(
  topics: readonly EnrichedTopic[],
  criteria: TopicFilterCriteria,
): EnrichedTopic[] {
  const { filter, channelId, agentId, query = "" } = criteria;
  return topics
    .filter((topic) => {
      if (channelId && topic.channel_id !== channelId) return false;
      if (agentId) {
        const hasAgent = topic.workingAgents.some((a) => a.id === agentId)
          || topic.participants.some((p) => p.sender_agent_id === agentId)
          || topic.task_assignee_id === agentId;
        if (!hasAgent) return false;
      }
      if (filter === "saved") return false;
      if (filter === "archive") {
        if (!topic.is_archived) return false;
      } else {
        if (topic.is_archived) return false;
        if (filter === "working" && topic.workingAgents.length === 0 && topic.openDecisions.length === 0) {
          return false;
        }
        if (filter === "prs" && !isOpenGithubTopic(topic)) return false;
        if (filter === "pinned" && !topic.pinned) return false;
      }
      return matchesQuery(topic, query);
    })
    .sort(compareTopics);
}

export function countTopicsByFilter(
  topics: readonly EnrichedTopic[],
  channelId?: string | null,
): Record<Exclude<TopicsFilter, "saved">, number> {
  const scoped = channelId ? topics.filter((topic) => topic.channel_id === channelId) : topics;
  let active = 0;
  let working = 0;
  let prs = 0;
  let pinned = 0;
  let archive = 0;
  for (const topic of scoped) {
    if (topic.is_archived) {
      archive += 1;
      continue;
    }
    active += 1;
    if (topic.workingAgents.length > 0 || topic.openDecisions.length > 0) working += 1;
    if (isOpenGithubTopic(topic)) prs += 1;
    if (topic.pinned) pinned += 1;
  }
  return { active, working, prs, pinned, archive };
}

export function filterSavedMessages(
  items: readonly SavedMessage[],
  options: { channelId?: string | null; query?: string } = {},
): SavedMessage[] {
  const { channelId = null, query = "" } = options;
  const needle = query.trim().toLowerCase();
  const tokens = needle ? needle.split(/\s+/).filter(Boolean) : [];
  return items.filter((item) => {
    if (channelId && item.channel_id !== channelId) return false;
    if (tokens.length === 0) return true;
    const haystack = [
      item.body,
      item.sender_name,
      item.channel_name,
    ].join(" ").toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

/** Lightweight client-side fallback shown only while `/api/load_active_topics`
 * has not landed yet (or against minimal synthetic servers without that route). */
export function fallbackTopicsFromBootstrap(input: {
  channels: readonly Channel[];
  tasks: readonly Task[];
  threadActivities: readonly ThreadActivity[];
  messages: readonly Message[];
  nowMs?: number;
}): ActiveTopic[] {
  const nowMs = input.nowMs ?? Date.now();
  const channelsById = new Map(input.channels.map((channel) => [channel.id, channel]));
  const activitiesByRoot = new Map(
    input.threadActivities.map((activity) => [activity.thread_root_id, activity]),
  );
  const messagesById = new Map(input.messages.map((message) => [message.id, message]));
  const seenRoots = new Set<string>();
  const topics: ActiveTopic[] = [];

  for (const task of input.tasks) {
    const channel = channelsById.get(task.channel_id);
    if (!channel) continue;
    seenRoots.add(task.message_id);
    const activity = activitiesByRoot.get(task.message_id);
    const root = messagesById.get(task.message_id);
    const replyCount = activity?.reply_count ?? 0;
    const latestAt = activity?.latest_activity_at ?? task.updated_at;
    topics.push({
      thread_root_id: task.message_id,
      channel_id: task.channel_id,
      channel_name: channel.name,
      channel_kind: channel.kind,
      title: task.title,
      custom_title: false,
      title_source: "",
      root_preview: root?.body ?? task.title,
      latest_preview: "",
      latest_sender_name: task.assignee_name ?? root?.sender_name ?? "",
      latest_sender_role: "agent",
      reply_count: replyCount,
      agent_unread_count: activity?.agent_unread_count ?? 0,
      open_decision_count: 0,
      has_active_work: false,
      created_at: task.created_at,
      latest_activity_at: latestAt,
      pinned: false,
      archived_at: null,
      is_archived: task.status === "done" || isDecayedByActivity(replyCount, latestAt, nowMs),
      participants: activity?.participants ?? [],
      github_url: task.github_url ?? null,
      github_kind: null,
      github_number: null,
      github_repository: null,
      github_state: task.github_url ? "open" : null,
      github_review_decision: null,
      github_checks_status: null,
      task_id: task.id,
      task_number: task.number,
      task_status: task.status,
      task_assignee_id: task.assignee_id,
    });
  }

  for (const activity of input.threadActivities) {
    if (seenRoots.has(activity.thread_root_id)) continue;
    const channel = channelsById.get(activity.channel_id);
    if (!channel) continue;
    const root = messagesById.get(activity.thread_root_id);
    const firstLine = root?.body.split("\n").map((s) => s.trim()).find(Boolean) ?? "Active thread";
    const replyCount = activity.reply_count ?? 0;
    topics.push({
      thread_root_id: activity.thread_root_id,
      channel_id: activity.channel_id,
      channel_name: channel.name,
      channel_kind: channel.kind,
      title: firstLine.slice(0, 120),
      custom_title: false,
      title_source: "",
      root_preview: root?.body ?? "",
      latest_preview: "",
      latest_sender_name: root?.sender_name ?? "",
      latest_sender_role: root?.sender_role ?? "owner",
      reply_count: replyCount,
      agent_unread_count: activity.agent_unread_count ?? 0,
      open_decision_count: 0,
      has_active_work: false,
      created_at: root?.created_at ?? activity.latest_activity_at,
      latest_activity_at: activity.latest_activity_at,
      pinned: false,
      archived_at: null,
      is_archived: replyCount === 0 || isDecayedByActivity(replyCount, activity.latest_activity_at, nowMs),
      participants: activity.participants ?? [],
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
    });
  }

  return topics;
}
