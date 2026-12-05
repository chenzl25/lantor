// Pure global fleet derivation for the live Fleet Dynamic Island across all
// channels and threads. Reuses ActivityProgressDock's activity/tool-call rules
// so channel docks and the global island always tell the exact same story.
import {
  activityDetail,
  isTerminalProgressActivity,
  isUsefulActivity,
  runToolCalls,
  userFacingActivityTitle,
  type RunToolCalls,
} from "./components/ActivityProgressDock";
import type { NeedsYou } from "./decisions";
import { ACTIVE_RUN_STATUSES } from "./types";
import type { Agent, AgentActivity, AgentRun, AgentWorkItem, Channel } from "./types";

const ACTIVE_WORK_ITEM_STATUSES = new Set(["queued", "running", "cancelling"]);

export type FleetEntryState = "working" | "queued" | "error";

export type FleetEntry = {
  key: string;
  agent: Agent;
  state: FleetEntryState;
  channelId: string | null;
  channelName: string | null;
  threadRootId: string | null;
  workItem: AgentWorkItem | null;
  queuedCount: number;
  phase: string;
  headline: string;
  detail: string;
  startedAt: number | null;
  lastUpdateAt: number | null;
  toolCalls: RunToolCalls | null;
  taskNumber: number | null;
};

export type FleetSnapshot = {
  working: FleetEntry[];
  queued: FleetEntry[];
  errors: FleetEntry[];
  needsYouCount: number;
  decisionsCount: number;
  reviewsCount: number;
  totalActive: number;
  /** True only when agents are running, queued, or errored (never for Needs you alone). */
  visible: boolean;
};

export type FleetSurfaceSummary = {
  /** Number of live/queued/errored entries happening outside the current surface. */
  offSurfaceCount: number;
  /** True when at least one fleet entry exists and every single one is already on the current surface. */
  allOnCurrentSurface: boolean;
};

function entryMatchesSurface(
  entry: FleetEntry,
  currentChannelId: string | null | undefined,
  currentThreadRootId: string | null | undefined,
): boolean {
  if (!currentChannelId || entry.channelId !== currentChannelId) return false;
  return (entry.threadRootId ?? null) === (currentThreadRootId ?? null);
}

/**
 * Splits the fleet relative to the surface currently on screen so mobile
 * headers only surface off-surface work and desktop headers stay compact when
 * the local ActivityProgressDock already narrates the same run.
 */
export function deriveFleetSurfaceSummary(
  fleet: FleetSnapshot,
  currentChannelId: string | null | undefined,
  currentThreadRootId: string | null | undefined,
): FleetSurfaceSummary {
  const entries = [...fleet.working, ...fleet.queued, ...fleet.errors];
  if (entries.length === 0) {
    return { offSurfaceCount: 0, allOnCurrentSurface: false };
  }
  const offSurfaceCount = entries.filter(
    (entry) => !entryMatchesSurface(entry, currentChannelId, currentThreadRootId),
  ).length;
  return {
    offSurfaceCount,
    allOnCurrentSurface: offSurfaceCount === 0,
  };
}

function metadataString(metadata: Record<string, unknown> | undefined, key: string): string | null {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function timestampMs(value: string | null | undefined) {
  if (!value) return 0;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

function resolveChannelName(
  channelId: string | null | undefined,
  channelsById: ReadonlyMap<string, Channel>,
  agentsById: ReadonlyMap<string, Agent>,
): string | null {
  if (!channelId) return null;
  const channel = channelsById.get(channelId);
  if (!channel) return null;
  if (channel.kind === "dm") {
    const dmAgent = channel.dm_agent_id ? agentsById.get(channel.dm_agent_id) : null;
    return dmAgent ? `DM @${dmAgent.handle}` : "DM";
  }
  return `#${channel.name}`;
}

export function deriveFleetSnapshot(input: {
  agents: readonly Agent[];
  runs: readonly AgentRun[];
  workItems: readonly AgentWorkItem[];
  activities: readonly AgentActivity[];
  channels: readonly Channel[];
  needsYou: NeedsYou;
}): FleetSnapshot {
  const { agents, runs, workItems, activities, channels, needsYou } = input;
  const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
  const channelsById = new Map(channels.map((channel) => [channel.id, channel]));

  const activitiesByRun = new Map<string, AgentActivity[]>();
  const latestActivityByAgent = new Map<string, AgentActivity>();
  for (const activity of activities) {
    if (!isUsefulActivity(activity)) continue;
    if (activity.run_id) {
      const group = activitiesByRun.get(activity.run_id) ?? [];
      group.push(activity);
      activitiesByRun.set(activity.run_id, group);
    }
    if (activity.agent_id) {
      const prev = latestActivityByAgent.get(activity.agent_id);
      if (!prev || timestampMs(activity.created_at) > timestampMs(prev.created_at)) {
        latestActivityByAgent.set(activity.agent_id, activity);
      }
    }
  }
  for (const group of activitiesByRun.values()) {
    group.sort((left, right) => timestampMs(right.created_at) - timestampMs(left.created_at));
  }

  const activeRunByAgent = new Map<string, AgentRun>();
  for (const run of runs) {
    if (!ACTIVE_RUN_STATUSES.has(run.status)) continue;
    const prev = activeRunByAgent.get(run.agent_id);
    if (!prev || timestampMs(run.started_at) > timestampMs(prev.started_at)) {
      activeRunByAgent.set(run.agent_id, run);
    }
  }

  const workItemByRun = new Map<string, AgentWorkItem>();
  const runningWorkItemByAgent = new Map<string, AgentWorkItem>();
  const queuedItemsByAgent = new Map<string, AgentWorkItem[]>();
  for (const item of workItems) {
    if (item.run_id) workItemByRun.set(item.run_id, item);
    if (!ACTIVE_WORK_ITEM_STATUSES.has(item.status)) continue;
    if (item.status === "queued") {
      const list = queuedItemsByAgent.get(item.agent_id) ?? [];
      list.push(item);
      queuedItemsByAgent.set(item.agent_id, list);
    } else {
      const prev = runningWorkItemByAgent.get(item.agent_id);
      if (!prev || timestampMs(item.updated_at) > timestampMs(prev.updated_at)) {
        runningWorkItemByAgent.set(item.agent_id, item);
      }
    }
  }

  const working: FleetEntry[] = [];
  const queued: FleetEntry[] = [];
  const errors: FleetEntry[] = [];

  for (const agent of agents) {
    const activeRun = activeRunByAgent.get(agent.id) ?? null;
    const runningWorkItem = (activeRun ? workItemByRun.get(activeRun.id) : null)
      ?? runningWorkItemByAgent.get(agent.id)
      ?? null;
    const queuedList = queuedItemsByAgent.get(agent.id) ?? [];
    const runActivities = activeRun ? (activitiesByRun.get(activeRun.id) ?? []) : [];
    const latestRunActivity = runActivities[0] ?? null;

    const isWorking = Boolean(
      (activeRun && !isTerminalProgressActivity(latestRunActivity))
      || runningWorkItem
      || ACTIVE_RUN_STATUSES.has(agent.status),
    );

    if (isWorking) {
      const activity = latestRunActivity ?? latestActivityByAgent.get(agent.id) ?? null;
      const effectiveActivity = isTerminalProgressActivity(activity) ? null : activity;
      const channelId = runningWorkItem?.channel_id ?? metadataString(effectiveActivity?.metadata, "channel_id");
      const threadRootId = runningWorkItem?.thread_root_id ?? metadataString(effectiveActivity?.metadata, "thread_root_id");
      const startedAt = timestampMs(activeRun?.started_at) || timestampMs(runningWorkItem?.created_at) || null;
      const lastUpdateAt = Math.max(
        timestampMs(effectiveActivity?.created_at),
        timestampMs(runningWorkItem?.updated_at),
        startedAt ?? 0,
      ) || null;
      const phase = effectiveActivity?.phase || effectiveActivity?.kind || "acting";
      const headline = effectiveActivity
        ? userFacingActivityTitle(effectiveActivity)
        : runningWorkItem?.title || "Working";
      const detail = effectiveActivity ? activityDetail(effectiveActivity) : "";
      working.push({
        key: agent.id,
        agent,
        state: "working",
        channelId,
        channelName: resolveChannelName(channelId, channelsById, agentsById),
        threadRootId,
        workItem: runningWorkItem,
        queuedCount: queuedList.length,
        phase,
        headline,
        detail,
        startedAt,
        lastUpdateAt,
        toolCalls: runActivities.length > 0 ? runToolCalls(runActivities) : null,
        taskNumber: runningWorkItem?.task_number ?? null,
      });
      continue;
    }

    if (queuedList.length > 0) {
      const nextItem = [...queuedList].sort((a, b) => timestampMs(a.created_at) - timestampMs(b.created_at))[0];
      queued.push({
        key: agent.id,
        agent,
        state: "queued",
        channelId: nextItem.channel_id,
        channelName: resolveChannelName(nextItem.channel_id, channelsById, agentsById),
        threadRootId: nextItem.thread_root_id,
        workItem: nextItem,
        queuedCount: queuedList.length,
        phase: "queued",
        headline: nextItem.title || "Queued request",
        detail: queuedList.length > 1 ? `+${queuedList.length - 1} more queued` : "",
        startedAt: null,
        lastUpdateAt: timestampMs(nextItem.updated_at) || null,
        toolCalls: null,
        taskNumber: nextItem.task_number ?? null,
      });
      continue;
    }

    if (agent.status === "error") {
      const latest = latestActivityByAgent.get(agent.id) ?? null;
      const errorChannelId = metadataString(latest?.metadata, "channel_id");
      errors.push({
        key: agent.id,
        agent,
        state: "error",
        channelId: errorChannelId,
        channelName: resolveChannelName(errorChannelId, channelsById, agentsById),
        threadRootId: metadataString(latest?.metadata, "thread_root_id"),
        workItem: null,
        queuedCount: 0,
        phase: "error",
        headline: latest ? userFacingActivityTitle(latest) : "Needs attention",
        detail: latest ? activityDetail(latest) : "",
        startedAt: null,
        lastUpdateAt: timestampMs(latest?.created_at) || null,
        toolCalls: null,
        taskNumber: null,
      });
    }
  }

  working.sort((left, right) => (right.lastUpdateAt ?? 0) - (left.lastUpdateAt ?? 0));
  queued.sort((left, right) => (right.lastUpdateAt ?? 0) - (left.lastUpdateAt ?? 0));
  errors.sort((left, right) => (right.lastUpdateAt ?? 0) - (left.lastUpdateAt ?? 0));

  const decisionsCount = needsYou.decisions.length;
  const reviewsCount = needsYou.reviews.length;
  const needsYouCount = needsYou.count;
  const totalActive = working.length + queued.length;
  const visible = working.length > 0 || queued.length > 0 || errors.length > 0;

  return {
    working,
    queued,
    errors,
    needsYouCount,
    decisionsCount,
    reviewsCount,
    totalActive,
    visible,
  };
}
