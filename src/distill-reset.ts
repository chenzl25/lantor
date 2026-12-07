// Pure telemetry and prompt builders for Glass-Box Context X-Ray and lossless
// "Distill & Reset" memory handoff in AgentDetailDrawer.
import {
  ANTIGRAVITY_DEFAULT_CONTEXT_WINDOW,
  contextWatermarkTone,
  DEFAULT_HIGH_CONTEXT_WARN_TOKENS,
  type ContextWatermarkTone,
} from "./agent-context";
import type { Agent, AgentActivity, AgentRun, AgentWorkItem, Channel } from "./types";

/** Lantor injects up to 8,000 chars of MEMORY.md into every session snapshot. */
export const MEMORY_SNAPSHOT_CHAR_LIMIT = 8_000;

export type ContextXray = {
  contextTokens: number;
  capTokens: number;
  hasExplicitCap: boolean;
  fillPercent: number;
  tone: ContextWatermarkTone;
  sessionRuns: number;
  sessionInputTokens: number;
  sessionOutputTokens: number;
  sessionCommands: number;
  sessionEdits: number;
  activeChannels: Array<{ id: string; name: string }>;
  memoryChars: number | null;
  memoryFillPercent: number | null;
  memoryEstimatedTokens: number | null;
};

function parseMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function metadataNum(meta: Record<string, unknown> | undefined, key: string): number {
  const value = meta?.[key];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Summarizes an agent's active session footprint since its last `session_reset_at`
 * (context fill ratio, turns, tool counts, touched channels, and MEMORY.md size).
 */
export function deriveContextXray(input: {
  agent: Agent;
  contextTokens: number | null;
  runs: readonly AgentRun[];
  activities: readonly AgentActivity[];
  workItems: readonly AgentWorkItem[];
  channels: readonly Channel[];
  memoryContent?: string | null;
}): ContextXray {
  const { agent, contextTokens, runs, activities, workItems, channels, memoryContent } = input;
  const resetAtMs = parseMs(agent.session_reset_at);
  const currentTokens = Math.max(0, contextTokens ?? agent.context_tokens ?? 0);
  const hasExplicitCap = Boolean(agent.context_limit_tokens && agent.context_limit_tokens > 0);
  const capTokens = hasExplicitCap
    ? (agent.context_limit_tokens as number)
    : agent.runtime === "antigravity"
      ? ANTIGRAVITY_DEFAULT_CONTEXT_WINDOW
      : DEFAULT_HIGH_CONTEXT_WARN_TOKENS;
  const fillPercent = capTokens > 0 ? Math.min(100, Math.round((currentTokens / capTokens) * 100)) : 0;
  const tone = contextWatermarkTone(currentTokens, agent.context_limit_tokens);

  const sessionRunIds = new Set<string>();
  let sessionRuns = 0;
  let sessionInputTokens = 0;
  let sessionOutputTokens = 0;
  for (const run of runs) {
    if (run.agent_id !== agent.id) continue;
    const startedMs = parseMs(run.started_at);
    if (resetAtMs !== null && startedMs !== null && startedMs <= resetAtMs) continue;
    sessionRuns += 1;
    sessionRunIds.add(run.id);
    sessionInputTokens += Math.max(0, run.input_tokens ?? 0);
    sessionOutputTokens += Math.max(0, run.output_tokens ?? 0);
  }

  // Sum per-run high-water command & file-edit counts reported by the backend.
  const commandsByRun = new Map<string, number>();
  const editsByRun = new Map<string, number>();
  for (const activity of activities) {
    if (activity.agent_id !== agent.id || !activity.run_id) continue;
    if (sessionRunIds.size > 0 && !sessionRunIds.has(activity.run_id)) continue;
    const cmds = metadataNum(activity.metadata, "run_command_count");
    const edits = metadataNum(activity.metadata, "run_file_edit_count");
    if (cmds > (commandsByRun.get(activity.run_id) ?? 0)) commandsByRun.set(activity.run_id, cmds);
    if (edits > (editsByRun.get(activity.run_id) ?? 0)) editsByRun.set(activity.run_id, edits);
  }
  let sessionCommands = 0;
  let sessionEdits = 0;
  commandsByRun.forEach((value) => { sessionCommands += value; });
  editsByRun.forEach((value) => { sessionEdits += value; });

  const channelsById = new Map(channels.map((channel) => [channel.id, channel]));
  const seenChannelIds = new Set<string>();
  const activeChannels: Array<{ id: string; name: string }> = [];
  for (const item of workItems) {
    if (item.agent_id !== agent.id || !item.channel_id) continue;
    const createdMs = parseMs(item.created_at);
    if (resetAtMs !== null && createdMs !== null && createdMs <= resetAtMs) continue;
    if (seenChannelIds.has(item.channel_id)) continue;
    const channel = channelsById.get(item.channel_id);
    if (!channel || channel.kind === "dm") continue;
    seenChannelIds.add(channel.id);
    activeChannels.push({ id: channel.id, name: channel.name });
  }

  const memoryChars = typeof memoryContent === "string" ? memoryContent.length : null;
  const memoryFillPercent = memoryChars !== null
    ? Math.min(100, Math.round((memoryChars / MEMORY_SNAPSHOT_CHAR_LIMIT) * 100))
    : null;
  const memoryEstimatedTokens = memoryChars !== null ? Math.ceil(memoryChars / 3.5) : null;

  return {
    contextTokens: currentTokens,
    capTokens,
    hasExplicitCap,
    fillPercent,
    tone,
    sessionRuns,
    sessionInputTokens,
    sessionOutputTokens,
    sessionCommands,
    sessionEdits,
    activeChannels,
    memoryChars,
    memoryFillPercent,
    memoryEstimatedTokens,
  };
}

export type DistillOptions = {
  updateMemory: boolean;
  channelWikiName: string | null;
  focusNote?: string;
};

/**
 * Builds a structured distillation instruction sent to the agent's DM before
 * resetting its session, so key facts and resume points survive cleanly.
 */
export function buildDistillPrompt(options: DistillOptions): string {
  const steps: string[] = [];
  if (options.updateMemory) {
    steps.push(
      "Update your workspace `MEMORY.md` (keep it concise, well under 8,000 chars): preserve stable user preferences, durable project facts, and exact resume points (branches, PRs, worktree paths, open decisions) for any unfinished work; prune stale completed notes.",
    );
  }
  if (options.channelWikiName) {
    const cleanChannel = options.channelWikiName.replace(/^#/, "");
    steps.push(
      `Read the current #${cleanChannel} channel wiki (` + "`wiki-read --channel \"#" + cleanChannel + "\"`" + `) and merge any stable conventions or key architectural decisions from this session using ` + "`wiki-write`" + ` (skip writing if nothing durable changed).`,
    );
  }
  if (steps.length === 0) {
    steps.push("Summarize the essential facts and active resume points from this session so we can start a fresh session cleanly.");
  }

  const lines = [
    "Before I reset your session to free context, please distill our current session state:",
    "",
    ...steps.map((step, index) => `${index + 1}. ${step}`),
  ];

  const trimmedFocus = options.focusNote?.trim();
  if (trimmedFocus) {
    lines.push("", `Priority focus to preserve: ${trimmedFocus}`);
  }

  lines.push(
    "",
    "Reply briefly with a bullet list of what you preserved and confirm when it is safe to reset your session.",
  );
  return lines.join("\n");
}
