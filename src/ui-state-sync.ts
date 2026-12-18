import type { Bootstrap, ThreadActivity } from "./types";
import { removeChannelsFromBootstrap, savedMessagesWithState, type SnapshotOptimisticState } from "./state-sync";

export type UiStateScope = "owner_profile" | "channels" | "channel_members" | "thread_activities"
  | "agents" | "saved_messages" | "github_inbox" | "dismissed_inbox_items" | "read_inbox_items" | "artifacts"
  | "tasks" | "decisions" | "reminders" | "agent_runs" | "agent_work_items"
  | "agent_activities" | "supervisor" | "launch_agent";
export type UiStatePatch = Partial<Pick<Bootstrap, UiStateScope>>;
export type UiStatePatchOptions = {
  threadActivitiesChannelId?: string;
  invalidateAgentDetails?: boolean;
};

export function shallowEqualRecord<T>(current: Record<string, T>, next: Record<string, T>): boolean {
  if (current === next) return true;
  const currentKeys = Object.keys(current);
  const nextKeys = Object.keys(next);
  if (currentKeys.length !== nextKeys.length) return false;
  for (const key of currentKeys) {
    if (!Object.prototype.hasOwnProperty.call(next, key) || current[key] !== next[key]) return false;
  }
  return true;
}

export function reconcileShallowRecord<T>(current: Record<string, T>, next: Record<string, T>): Record<string, T> {
  return shallowEqualRecord(current, next) ? current : next;
}

export function buildThreadUnreadCounts(activities: readonly ThreadActivity[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const activity of activities) {
    if (activity.unread_count > 0) counts[activity.thread_root_id] = activity.unread_count;
  }
  return counts;
}

function mergeScopedThreadActivities(
  current: readonly ThreadActivity[],
  incoming: readonly ThreadActivity[],
  channelId: string,
): ThreadActivity[] {
  const replacedChannelIds = new Set<string>([channelId]);
  for (const activity of incoming) replacedChannelIds.add(activity.channel_id);
  const merged = current.filter((activity) => !replacedChannelIds.has(activity.channel_id));
  merged.push(...incoming);
  merged.sort((left, right) => {
    const timeDiff = right.latest_activity_at.localeCompare(left.latest_activity_at);
    return timeDiff !== 0 ? timeDiff : right.thread_root_id.localeCompare(left.thread_root_id);
  });
  return merged;
}

// A refresh event invalidates these collections, not the entire workspace.
// Unknown protocol events and expired replay cursors deliberately recover with a snapshot.
export function scopesForRefresh(reason?: string): UiStateScope[] | null {
  if (!reason || reason === "event_replay_gap") return null;
  if (reason === "message") return ["channels", "thread_activities", "tasks"];
  if (reason === "channel_read") return ["channels", "thread_activities"];
  if (reason === "saved_message_updated") return ["saved_messages"];
  if (reason === "thread_topic_updated") return [];
  if (reason === "owner_profile_updated") return ["owner_profile"];
  if (reason.startsWith("owner_inbox_")) return ["dismissed_inbox_items", "read_inbox_items", "channels", "thread_activities"];
  if (reason === "inbox_read" || reason === "inbox_archived") return ["agents"];
  // These only touch the tasks table; thread_activities is a full-history aggregate.
  if (reason === "task_status_updated" || reason === "task_title_updated" || reason === "task_claimed" || reason === "task_ready_for_review") return ["tasks"];
  if (reason.startsWith("task_")) return ["tasks", "channels", "thread_activities"];
  // A review or issue task links its pull request or issue in the GitHub inbox.
  if (/^github_(issue|review)_task_/.test(reason)) return ["tasks", "channels", "thread_activities", "github_inbox"];
  // Background detail prewarm / SWR completed: reload inbox details without touching channels.
  if (reason === "github_inbox_details_updated") return ["github_inbox"];
  // Bound channels count the inbox's unread threads; inbox threads name their channel.
  if (reason === "github_inbox_updated" || reason === "github_repository_bound") return ["github_inbox", "channels"];
  if (reason.startsWith("github_")) return ["channels"];
  if (reason.startsWith("reminder_")) return ["reminders"];
  if (reason.startsWith("decision_")) return ["decisions"];
  if (reason === "profile_update" || reason === "agent_updated" || reason === "agent_created") return ["agents", "channel_members"];
  if (reason === "agent_deleted") return ["agents", "channel_members", "channels", "tasks", "agent_work_items", "agent_runs", "reminders"];
  if (reason === "channel_deleted") return ["channels"];
  if (reason.startsWith("channel_") || reason === "dm_opened") return ["channels", "channel_members"];
  if (reason === "agent_queued" || reason === "supervisor_command") return ["agents", "supervisor"];
  if (reason.startsWith("supervisor_service_")) return ["launch_agent", "supervisor"];
  if (reason === "supervisor_update") return ["supervisor"];
  if (reason === "held_outputs_expired") return ["agent_work_items"];
  return null;
}

export function applyUiStatePatch(
  current: Bootstrap,
  patch: UiStatePatch,
  optimistic: SnapshotOptimisticState,
  options?: UiStatePatchOptions,
): Bootstrap {
  const nextThreadActivities = patch.thread_activities && options?.threadActivitiesChannelId
    ? mergeScopedThreadActivities(current.thread_activities, patch.thread_activities, options.threadActivitiesChannelId)
    : patch.thread_activities;
  const nextAgents = patch.agents
    ? (() => {
      const existingById = new Map(current.agents.map((agent) => [agent.id, agent]));
      return patch.agents.map((incoming) => {
        if (options?.invalidateAgentDetails || incoming.details_loaded !== false) return incoming;
        const existing = existingById.get(incoming.id);
        if (!existing || existing.details_loaded === false || existing.working_directory !== incoming.working_directory) {
          return incoming;
        }
        // Preserve detail-only fields hydrated via `load_agent_detail` while taking
        // fresh summary fields (status, model, subscription_status, context_tokens).
        return {
          ...incoming,
          launch_command: existing.launch_command,
          environment_variables: existing.environment_variables,
          workspace_exists: existing.workspace_exists,
          workspace_memory_path: existing.workspace_memory_path,
          workspace_memory_exists: existing.workspace_memory_exists,
          workspace_entries: existing.workspace_entries,
          details_loaded: true,
        };
      });
    })()
    : undefined;
  const nextAgentWorkItems = patch.agent_work_items
    ? (() => {
      const existingContext = new Map<string, string>();
      for (const item of current.agent_work_items) {
        if (item.context) existingContext.set(item.id, item.context);
      }
      if (existingContext.size === 0) return patch.agent_work_items;
      return patch.agent_work_items.map((incoming) => {
        if (incoming.context) return incoming;
        const hydrated = existingContext.get(incoming.id);
        return hydrated ? { ...incoming, context: hydrated } : incoming;
      });
    })()
    : undefined;
  let next: Bootstrap = {
    ...current,
    ...patch,
    ...(nextThreadActivities ? { thread_activities: nextThreadActivities } : {}),
    ...(nextAgents ? { agents: nextAgents } : {}),
    ...(nextAgentWorkItems ? { agent_work_items: nextAgentWorkItems } : {}),
  };
  if (patch.channels) {
    const persisted = new Set(patch.channels.map((channel) => channel.id));
    const removed = new Set(current.channels.filter((channel) => !persisted.has(channel.id)
      && !optimistic.channels.has(channel.id)).map((channel) => channel.id));
    if (removed.size > 0) next = removeChannelsFromBootstrap(next, removed);
    next.channels = next.channels.filter((channel) => !optimistic.removedChannelIds.has(channel.id));
    for (const channel of optimistic.channels.values()) {
      if (!persisted.has(channel.id) && !optimistic.removedChannelIds.has(channel.id)) next.channels.push(channel);
    }
  }
  if (patch.tasks) {
    const tasks = new Map(patch.tasks.map((task) => [task.message_id, task]));
    next.messages = next.messages.map((message) => {
      const task = tasks.get(message.id);
      return task && (message.task_status !== task.status || message.task_number !== task.number)
        ? { ...message, task_status: task.status, task_number: task.number } : message;
    });
  }
  if (patch.saved_messages) {
    for (const [id, override] of optimistic.savedToggles) {
      next.saved_messages = savedMessagesWithState(next.saved_messages, id, override.saved, override.entry);
    }
  }
  return next;
}
