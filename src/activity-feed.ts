import { isProgressOnlyMessage } from "./message-grouping";
import type { ActivityFeedItem, Agent, Channel, Message, ThreadActivity } from "./types";
import { markdownPreviewText } from "./markdown-preview";

type ActivityFeedSource = {
  channels: readonly Channel[];
  agents: readonly Agent[];
  messages: readonly Message[];
  threadActivities: readonly ThreadActivity[];
  unfollowedThreadIds: ReadonlySet<string>;
  ownerMentionHandles: readonly string[];
  readItems?: Readonly<Record<string, string>>;
};

export type ActivityFeedUnreadSource = {
  channels: readonly Channel[];
  threadActivities: readonly ThreadActivity[];
  messages?: readonly Message[];
  unfollowedThreadIds: ReadonlySet<string>;
  dismissedItems: Readonly<Record<string, string>>;
  readItems: Readonly<Record<string, string>>;
};

const MENTION_PREFIX_CHAR = /[a-z0-9_]/i;
const MENTION_SUFFIX_CHAR = /[a-z0-9_-]/i;

function isCoveredByCutoff(
  timestamp: string | null | undefined,
  cutoff: string | undefined,
): boolean {
  if (!cutoff) return false;
  const cutoffTime = Date.parse(cutoff);
  if (!Number.isFinite(cutoffTime)) return false;
  if (!timestamp) return true;
  const itemTime = Date.parse(timestamp);
  return Number.isFinite(itemTime) && itemTime <= cutoffTime;
}

/** Derives `@handle` mention strings for the local owner while excluding any
 * configured agent handles so agent-to-agent mentions never land in owner
 * Mentions. */
export function buildOwnerMentionHandles(
  ownerDisplayName: string | null | undefined,
  agents: readonly Pick<Agent, "handle">[],
): string[] {
  const trimmed = ownerDisplayName?.trim() ?? "";
  if (!trimmed || trimmed.toLowerCase() === "me") return [];
  const agentHandles = new Set(
    agents
      .map((agent) => agent.handle.trim().toLowerCase())
      .filter(Boolean),
  );
  const candidates: string[] = [];
  const firstToken = trimmed.split(/\s+/)[0] ?? "";
  if (trimmed && !agentHandles.has(trimmed.toLowerCase())) {
    candidates.push(`@${trimmed}`);
  }
  if (
    firstToken
    && firstToken.toLowerCase() !== trimmed.toLowerCase()
    && firstToken.toLowerCase() !== "me"
    && !agentHandles.has(firstToken.toLowerCase())
  ) {
    candidates.push(`@${firstToken}`);
  }
  return candidates;
}

export function messageMentionsOwner(
  body: string,
  handles: readonly string[],
): boolean {
  if (!body || handles.length === 0) return false;
  const lowerBody = body.toLowerCase();
  for (const rawHandle of handles) {
    const needle = rawHandle.trim().toLowerCase();
    if (!needle) continue;
    let index = lowerBody.indexOf(needle);
    while (index >= 0) {
      const before = index > 0 ? lowerBody[index - 1] : "";
      const after = index + needle.length < lowerBody.length ? lowerBody[index + needle.length] : "";
      if (
        (!before || !MENTION_PREFIX_CHAR.test(before))
        && (!after || !MENTION_SUFFIX_CHAR.test(after))
      ) {
        return true;
      }
      index = lowerBody.indexOf(needle, index + 1);
    }
  }
  return false;
}

function summarizeAgentMessages(messages: readonly Message[]) {
  const agentMessages = messages
    .filter((message) =>
      message.sender_role !== "owner"
      && message.sender_role !== "system"
      && !isProgressOnlyMessage(message),
    )
    .sort((left, right) => left.seq - right.seq);
  const latestByChannel = new Map<string, Message>();
  const latestTopLevelByChannel = new Map<string, Message>();
  const latestByThread = new Map<string, Message>();
  const repliesByThread = new Map<string, Message[]>();
  const topLevelByChannel = new Map<string, Message[]>();
  for (const message of agentMessages) {
    latestByChannel.set(message.channel_id, message);
    if (message.thread_root_id) {
      latestByThread.set(message.thread_root_id, message);
      const list = repliesByThread.get(message.thread_root_id);
      if (list) list.push(message);
      else repliesByThread.set(message.thread_root_id, [message]);
    } else {
      latestTopLevelByChannel.set(message.channel_id, message);
      const list = topLevelByChannel.get(message.channel_id);
      if (list) list.push(message);
      else topLevelByChannel.set(message.channel_id, [message]);
    }
  }
  return {
    agentMessages,
    latestByChannel,
    latestTopLevelByChannel,
    latestByThread,
    repliesByThread,
    topLevelByChannel,
  };
}

function threadUnreadTotalsByChannel(
  channels: ReadonlyMap<string, Channel>,
  threadActivities: readonly ThreadActivity[],
): Map<string, number> {
  const sums = new Map<string, number>();
  for (const activity of threadActivities) {
    if (!channels.has(activity.channel_id)) continue;
    const count = activity.agent_unread_count ?? 0;
    if (count <= 0) continue;
    sums.set(activity.channel_id, (sums.get(activity.channel_id) ?? 0) + count);
  }
  return sums;
}

/** Counts unread Activity conversations directly from server-synced channel and
 * thread_activity metadata so the badge is accurate before messages from other
 * channels or older threads are hydrated (including on mobile). */
export function countActivityFeedUnread(source: ActivityFeedUnreadSource): number {
  const channels = new Map(source.channels.map((channel) => [channel.id, channel]));
  const summary = source.messages?.length ? summarizeAgentMessages(source.messages) : null;
  const threadUnreadByChannel = threadUnreadTotalsByChannel(channels, source.threadActivities);
  let unread = 0;

  for (const activity of source.threadActivities) {
    if (!channels.has(activity.channel_id)) continue;
    if (source.unfollowedThreadIds.has(activity.thread_root_id)) continue;
    if ((activity.agent_unread_count ?? 0) <= 0) continue;
    const itemId = `thread:${activity.thread_root_id}`;
    const timestamp = summary?.latestByThread.get(activity.thread_root_id)?.created_at
      ?? activity.latest_activity_at;
    if (isCoveredByCutoff(timestamp, source.dismissedItems[itemId])) continue;
    if (isCoveredByCutoff(timestamp, source.readItems[itemId])) continue;
    unread += 1;
  }

  for (const channel of source.channels) {
    const topLevelUnread = Math.max(
      0,
      (channel.agent_unread_count ?? 0) - (threadUnreadByChannel.get(channel.id) ?? 0),
    );
    if (topLevelUnread <= 0) continue;
    const itemId = `${channel.kind}:${channel.id}`;
    const timestamp = summary?.latestTopLevelByChannel.get(channel.id)?.created_at
      ?? channel.latest_message_at
      ?? summary?.latestByChannel.get(channel.id)?.created_at
      ?? null;
    if (isCoveredByCutoff(timestamp, source.dismissedItems[itemId])) continue;
    if (isCoveredByCutoff(timestamp, source.readItems[itemId])) continue;
    unread += 1;
  }

  return unread;
}

/** Removes mention rows whose parent thread or channel/DM row is already
 * present, so `All` and `Unread` never double-list or double-count the same
 * conversation while the `Mentions` tab keeps every mention visible. */
export function dedupeActivityFeedForAll(items: readonly ActivityFeedItem[]): ActivityFeedItem[] {
  const primaryKeys = new Set<string>();
  for (const item of items) {
    if (item.kind !== "mention") primaryKeys.add(item.id);
  }
  return items.filter((item) => {
    if (item.kind !== "mention") return true;
    if (item.threadId) return !primaryKeys.has(`thread:${item.threadId}`);
    if (item.channelId) {
      return !primaryKeys.has(`channel:${item.channelId}`)
        && !primaryKeys.has(`dm:${item.channelId}`);
    }
    return true;
  });
}

/** The first line titles the row; the preview continues after it instead of
 * repeating it. */
export function splitTitle(text: string): { title: string; excerpt: string } {
  const trimmed = text.trim();
  const newline = trimmed.indexOf("\n");
  if (newline < 0) return { title: trimmed, excerpt: "" };
  return { title: trimmed.slice(0, newline).trim(), excerpt: trimmed.slice(newline + 1).trim() };
}

// Activity is a view of agent messages. System/owner roots still supply thread
// context, but neither they nor task/reminder state can produce a feed entry.
export function buildActivityFeedItems(source: ActivityFeedSource): ActivityFeedItem[] {
  const channels = new Map(source.channels.map((channel) => [channel.id, channel]));
  const agents = new Map(source.agents.map((agent) => [agent.id, agent]));
  const messagesById = new Map(source.messages.map((message) => [message.id, message]));
  const roots = new Map(
    source.messages
      .filter((message) => !message.thread_root_id)
      .map((message) => [message.id, message]),
  );
  const activities = new Map(
    source.threadActivities.map((activity) => [activity.thread_root_id, activity]),
  );
  const readItems = source.readItems ?? {};
  // Agents may use a custom role name rather than the literal "agent".
  const {
    agentMessages: messages,
    latestByChannel,
    latestTopLevelByChannel,
    latestByThread,
    repliesByThread,
    topLevelByChannel,
  } = summarizeAgentMessages(source.messages);
  const threadUnreadByChannel = threadUnreadTotalsByChannel(channels, source.threadActivities);

  const threadIds = new Set([...latestByThread.keys()].filter((id) => {
    if (source.unfollowedThreadIds.has(id)) return false;
    if ((activities.get(id)?.agent_unread_count ?? 0) > 0) return true;
    return Boolean(roots.get(id)?.thread_followed);
  }));
  const surface = (channel: Channel) => channel.kind === "dm" ? "Direct message" : `#${channel.name}`;
  const text = (message: Message) => (message.body && markdownPreviewText(message.body))
    || (message.attachments.length ? "Shared files" : "Shared a report");
  const fromMessage = (
    message: Message,
    kind: ActivityFeedItem["kind"],
    id: string,
    unreadCount: number,
  ): ActivityFeedItem => ({
    id,
    dismissId: id,
    kind,
    ...splitTitle(text(message)),
    surface: channels.has(message.channel_id) ? surface(channels.get(message.channel_id)!) : "Unknown",
    actor: message.sender_name,
    timestamp: message.created_at,
    unread: unreadCount > 0,
    actorAgentId: message.sender_agent_id,
    actorRole: message.sender_role,
    channelId: message.channel_id,
    threadId: message.thread_root_id,
    messageId: message.id,
    replyCount: message.thread_root_id ? activities.get(message.thread_root_id)?.reply_count ?? 0 : 0,
    newCount: unreadCount,
  });

  const items: ActivityFeedItem[] = [];
  for (const channel of source.channels) {
    const topLevelUnread = Math.max(
      0,
      (channel.agent_unread_count ?? 0) - (threadUnreadByChannel.get(channel.id) ?? 0),
    );
    if (topLevelUnread <= 0) continue;
    const latest = latestTopLevelByChannel.get(channel.id) ?? latestByChannel.get(channel.id);
    if (!latest) continue;
    const item = fromMessage(
      latest,
      channel.kind === "dm" ? "dm" : "channel",
      `${channel.kind}:${channel.id}`,
      topLevelUnread,
    );
    item.title = channel.kind === "dm"
      ? `DM with @${agents.get(channel.dm_agent_id ?? "")?.handle ?? "agent"}`
      : `New in #${channel.name}`;
    item.excerpt = text(latest);
    items.push(item);
  }

  for (const id of threadIds) {
    const latest = latestByThread.get(id)!;
    const activity = activities.get(id);
    const item = fromMessage(latest, "thread", `thread:${id}`, activity?.agent_unread_count ?? 0);
    // Hydration can contain only the latest reply; the first unread agent reply
    // may need to be loaded when the user opens this item.
    if (item.unread && activity?.first_unread_agent_message_id) {
      item.messageId = activity.first_unread_agent_message_id;
    }
    items.push(item);
  }

  const isMentionUnread = (message: Message): boolean => {
    if (message.thread_root_id) {
      const activity = activities.get(message.thread_root_id);
      const threadUnread = activity?.agent_unread_count ?? 0;
      if (threadUnread <= 0) return false;
      if (isCoveredByCutoff(message.created_at, readItems[`thread:${message.thread_root_id}`])) {
        return false;
      }
      const firstUnreadId = activity?.first_unread_agent_message_id;
      if (firstUnreadId) {
        if (message.id === firstUnreadId) return true;
        if (threadUnread === 1) return false;
        const firstUnread = messagesById.get(firstUnreadId);
        if (firstUnread) return message.seq >= firstUnread.seq;
      }
      const threadReplies = repliesByThread.get(message.thread_root_id) ?? [];
      let newerReplies = 0;
      for (const reply of threadReplies) {
        if (reply.seq > message.seq) newerReplies += 1;
      }
      return newerReplies < threadUnread;
    }

    const channel = channels.get(message.channel_id);
    if (!channel) return false;
    const topLevelUnread = Math.max(
      0,
      (channel.agent_unread_count ?? 0) - (threadUnreadByChannel.get(channel.id) ?? 0),
    );
    if (topLevelUnread <= 0) return false;
    if (isCoveredByCutoff(message.created_at, readItems[`${channel.kind}:${channel.id}`])) {
      return false;
    }
    if (channel.first_unread_root_seq != null) {
      return message.seq >= channel.first_unread_root_seq;
    }
    const channelTopLevel = topLevelByChannel.get(channel.id) ?? [];
    let newerTopLevel = 0;
    for (const candidate of channelTopLevel) {
      if (candidate.seq > message.seq) newerTopLevel += 1;
    }
    return newerTopLevel < topLevelUnread;
  };

  for (const message of messages) {
    if (!messageMentionsOwner(message.body, source.ownerMentionHandles)) continue;
    const unreadCount = isMentionUnread(message) ? 1 : 0;
    const item = fromMessage(message, "mention", `mention:${message.id}`, unreadCount);
    item.threadId = message.thread_root_id;
    items.push(item);
  }
  return items;
}
