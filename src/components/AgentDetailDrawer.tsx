import { ArrowLeft, ArrowRight, Check, FileText, Pencil, RotateCcw, Sparkles, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { apiInvoke } from "../apiClient";
import { APP_DISPLAY_NAME } from "../branding";
import { buildDistillPrompt, deriveContextXray, MEMORY_SNAPSHOT_CHAR_LIMIT } from "../distill-reset";
import {
  Agent,
  AgentActivity,
  AgentRun,
  AgentWorkItem,
  AgentWorkspaceEntry,
  AgentWorkspaceFile,
  AgentWorkspaceListing,
  AntigravityCapabilities,
  ANTIGRAVITY_EXECUTION_MODES,
  ANTIGRAVITY_REASONING_EFFORTS,
  Channel,
  CLAUDE_REASONING_EFFORTS,
  CODEX_REASONING_EFFORTS,
  CODEX_SERVICE_TIERS,
  Message,
  Reminder,
  RUNTIME_PRESETS,
  antigravityModeOptions,
  antigravityModelOptions,
  antigravityReasoningEffortsForModel,
  modelLabel,
  normalizeAntigravityReasoningEffortForModel,
  splitAntigravityLegacyModel,
} from "../types";
import { formatChannelNameLabel } from "../ui-utils";
import { AgentAvatar } from "./AgentAvatar";
import { AgentCliVersion } from "./AgentCliVersion";
import { AgentSubscriptionUsage } from "./AgentSubscriptionUsage";
import { AgentTools } from "./AgentTools";
import { IconButton } from "./IconButton";
import { MessageMarkdown } from "./MessageMarkdown";
import { Modal } from "./Modal";
import { sourceKindMeta } from "./ActivityProgressDock";
import { formatRelativeTime, formatTime } from "../ui-utils";
import {
  contextWatermarkTone,
  formatContextSummary,
  formatTokenCount,
  useAgentContextTokens,
} from "../agent-context";
import { formatReminderCadence, isLoopReminder, loopActionLabel, loopCheckSummary } from "../reminder-loops";

type AgentPhase = {
  kind: string;
  label: string;
  detail: string;
};

type AgentDetailTab = "profile" | "reminders" | "activity" | "workspace";

const AGENT_DETAIL_TABS: Array<{ id: AgentDetailTab; label: string }> = [
  { id: "profile", label: "Profile" },
  { id: "reminders", label: "Reminders" },
  { id: "activity", label: "Work log" },
  { id: "workspace", label: "Files" },
];

const DEFAULT_ACTIVITY_RUN_COLLAPSED_STEP_COUNT = 3;
const LATEST_ACTIVITY_RUN_COLLAPSED_STEP_COUNT = 5;

type AgentDetailDrawerProps = {
  agent: Agent;
  activeRun: AgentRun | null;
  runs?: AgentRun[];
  phase: AgentPhase | null;
  activities: AgentActivity[];
  performance: AgentPerformance;
  workItems: AgentWorkItem[];
  reminders: Reminder[];
  channels: Channel[];
  messages: Message[];
  onClose: () => void;
  onDelete: (agent: Agent) => void;
  onEdit: (agent: Agent) => void;
  onRestart: (agent: Agent) => void;
  onResetSession: (agent: Agent) => void;
  onDistillMemory?: (agent: Agent, prompt: string) => Promise<void>;
  antigravityCapabilities?: AntigravityCapabilities | null;
  onQuickUpdateAntigravity?: (
    agent: Agent,
    patch: { model?: string; reasoningEffort?: string; executionMode?: string },
  ) => Promise<void>;
  watchedApps: string[];
  onSaveWatchedApps: (apps: string[]) => Promise<void>;
  onStopReminder: (reminder: Reminder) => void;
  onOpenWorkItem: (item: AgentWorkItem, focusedMessageIdOverride?: string | null) => void;
  onResizeStart: (event: ReactPointerEvent<HTMLButtonElement>) => void;
};

export type AgentPerformance = {
  windowLabel: string;
  turns: number;
  completedTurns: number;
  failedTurns: number;
  activeTurns: number;
  p50FirstTokenMs: number | null;
  p95FirstTokenMs: number | null;
  p50TurnMs: number | null;
  p95TurnMs: number | null;
  errorRate: number;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
};

const ACTIVITY_STATUS_LABELS: Record<string, string> = {
  active: "Active",
  success: "Done",
  warning: "Needs a look",
  error: "Error",
  info: "Info",
};

function statusForActivity(activity: AgentActivity) {
  return ACTIVITY_STATUS_LABELS[activity.status] ?? activity.status;
}

function userFacingActivityTitle(activity: AgentActivity) {
  const title = activity.summary || activity.title;
  const lowered = title.toLowerCase();
  if (
    lowered.includes("warm app-server ready")
    || lowered.includes("warm stream-json ready")
    || lowered.includes("warm acp ready")
  ) return "Ready";
  if (
    (lowered.includes("warm turn") && lowered.includes("started")) ||
    lowered === "started working" ||
    lowered === "run started" ||
    lowered === "run created"
  ) {
    return "Working";
  }
  if (lowered.includes("running command")) return "Running command";
  if (lowered.includes("command finished")) return "Command finished";
  if (lowered.includes("editing file")) return "Editing file";
  if (lowered.includes("file edit finished")) return "File edited";
  if (lowered.includes("turn accepted")) return "Received";
  if (lowered.includes("turn interrupt") || lowered.includes("stop signal")) return "Stopping…";
  if (lowered.includes("first token")) return "Responding";
  if (lowered.includes("content block finished")) return "Step done";
  if (lowered.includes("message finished")) return "Replied";
  if (lowered.includes("stream initialized")) return "Ready";
  if (lowered.includes("system event") || lowered.includes("status")) return "Status";
  if (lowered.includes("rate limit")) return "Checking limits";
  if (lowered.includes("follow-up steer")) return title.includes("rejected") ? "Message queued" : "Message added";
  if (lowered.startsWith("work item ") || lowered.startsWith("agent request ")) {
    if (lowered.includes("running")) return "Started";
    if (lowered.includes("done")) return "Done";
    if (lowered.includes("failed")) return "Failed";
    if (lowered.includes("cancelled")) return "Cancelled";
  }
  return title;
}

const INTERNAL_ACTIVITY_DETAIL_KEYS = new Set([
  "pid",
  "thread_id",
  "session_id",
  "request_id",
  "run_id",
  "reference_id",
  "uuid",
]);

function keyValueActivityDetail(detail: string) {
  const parts = detail.split(/[,\n]/).map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const entries: Array<[string, string]> = [];
  for (const part of parts) {
    const separator = part.indexOf("=");
    if (separator <= 0) return null;
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (!key || !value) return null;
    entries.push([key, value]);
  }
  return entries
    .filter(([key]) => !INTERNAL_ACTIVITY_DETAIL_KEYS.has(key))
    .map(([key, value]) => `${key.replace(/_/g, " ")} ${value}`)
    .join(", ");
}

function userFacingActivityCategory(activity: AgentActivity) {
  if (activity.status === "error") return "Error";
  switch (activity.phase || activity.kind) {
    case "thinking":
      return "Thinking";
    case "command":
      return "Command";
    case "file_edit":
      return "File edit";
    case "tools":
      return "Tool";
    case "acting":
      return "Response";
    case "work":
      return "Request";
    case "runtime":
      return "Runtime";
    case "profile":
      return "Profile";
    case "usage":
      return "Usage";
    case "memory":
      return "Memory";
    case "channel":
    case "membership":
      return "Collaboration";
    default:
      return "Working";
  }
}

function isStructuredActivityDetail(detail: string) {
  const trimmed = detail.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === "object";
  } catch {
    return false;
  }
}

function userFacingActivityDetail(activity: AgentActivity) {
  const detail = activity.detail.trim();
  if (!detail) return "";
  if (isStructuredActivityDetail(detail)) return "";
  if (/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(detail)) return "";
  if (["content_block_stop", "message_stop", "pid unavailable", "status"].includes(detail)) return "";
  const keyValueDetail = keyValueActivityDetail(detail);
  if (keyValueDetail !== null) return keyValueDetail;
  return detail
    .replace(/^codex warm turn failed:/i, "Failed:")
    .replace(/^claude warm turn failed:/i, "Failed:")
    .replace(/^agy warm turn failed:/i, "Failed:")
    .replace(/^duration=/i, "duration ");
}

function phaseClass(kind: string) {
  return `phase-${kind.replace(/[^a-z0-9_-]/gi, "-")}`;
}

function stringifyMetadata(value: unknown) {
  if (value === null || value === undefined) return "";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return JSON.stringify(value);
}

function compactValue(value: string, maxLength = 54) {
  const normalized = value.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, maxLength - 1)}…`;
}

function metadataEntries(activity: AgentActivity) {
  return Object.entries(activity.metadata ?? {})
    .filter(([key]) => !["detail", "reference_id", "run_id", "thread_id"].includes(key))
    .map(([key, value]) => [key, stringifyMetadata(value)] as const)
    .filter(([, value]) => value.length > 0);
}

function visibleMetadataEntries(activity: AgentActivity) {
  const priority = ["command", "file", "diff_summary", "exit_code", "operation", "tool", "duration_ms", "status", "type", "reason"];
  const entries = metadataEntries(activity)
    // Run totals are on every activity of a run; rich steps/diff/output render natively below.
    .filter(([key]) => ![
      "rate_limit_info",
      "uuid",
      "pid",
      "session_id",
      "request_id",
      "run_command_count",
      "run_file_edit_count",
      "steps",
      "steps_done",
      "steps_total",
      "current_step",
      "diff",
      "output",
    ].includes(key));

  return entries
    .sort(([left], [right]) => {
      const leftIndex = priority.indexOf(left);
      const rightIndex = priority.indexOf(right);
      if (leftIndex === -1 && rightIndex === -1) return 0;
      if (leftIndex === -1) return 1;
      if (rightIndex === -1) return -1;
      return leftIndex - rightIndex;
    })
    .slice(0, 3);
}

type PlanStepItem = { title: string; status: string };

function activityPlanSteps(activity: AgentActivity): PlanStepItem[] {
  const raw = activity.metadata?.steps;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is PlanStepItem =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as PlanStepItem).title === "string" &&
      typeof (item as PlanStepItem).status === "string",
  );
}

function planStepIcon(status: string) {
  if (status === "done") return "✓";
  if (status === "in_progress") return "●";
  if (status === "failed") return "✕";
  if (status === "skipped") return "–";
  return "○";
}

function formatActivityTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return formatTime(value);
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function formatReminderTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return formatTime(value);
  return date.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function reminderStatusLabel(status: string) {
  if (status === "scheduled") return "Scheduled";
  if (status === "fired") return "Due";
  if (status === "completed") return "Done";
  if (status === "cancelled") return "Cancelled";
  return status;
}

function workItemStatusLabel(status: string) {
  if (status === "queued") return "Queued";
  if (status === "running") return "Running";
  if (status === "cancelling") return "Cancelling";
  if (status === "done") return "Done";
  if (status === "failed") return "Failed";
  if (status === "cancelled") return "Cancelled";
  return status.replace(/_/g, " ");
}

function runStatusLabel(status: string) {
  if (status === "starting") return "Starting";
  if (status === "running") return "Running";
  if (status === "stopping") return "Stopping";
  if (status === "completed") return "Completed";
  if (status === "failed") return "Failed";
  if (status === "cancelled") return "Cancelled";
  return status.replace(/_/g, " ");
}

function workItemLocationLabel(item: AgentWorkItem) {
  if (item.channel_name) return formatChannelNameLabel(item.channel_name, "Direct message");
  if (item.channel_id) return "Direct message";
  return "Agent inbox";
}

function turnDurationLabel(activities: AgentActivity[]) {
  if (activities.length === 0) return "";
  const stamps = activities
    .map((activity) => activityTimestamp(activity))
    .filter((value) => value > 0);
  if (stamps.length < 2) return "";
  const spread = Math.max(...stamps) - Math.min(...stamps);
  if (spread <= 0) return "";
  if (spread < 1000) return `${spread} ms`;
  if (spread < 60_000) return `${(spread / 1000).toFixed(spread < 10_000 ? 1 : 0)} s`;
  const minutes = Math.round(spread / 60_000);
  return `${minutes} min`;
}

function compactPreview(value: string, maxLength = 80) {
  const normalized = value.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, maxLength - 1)}…`;
}

function firstLinePreview(value: string, maxLength = 80) {
  const stripped = value
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)[0] ?? "";
  return compactPreview(stripped, maxLength);
}

function rootMessageTitle(message: Message | null) {
  if (!message) return "";
  if (message.is_task && message.task_number) {
    return `Task #${message.task_number}: ${firstLinePreview(message.body, 60)}`;
  }
  return firstLinePreview(message.body, 60);
}

function channelDisplayLabel(channel: Channel | null) {
  if (!channel) return "Agent inbox";
  if (channel.kind === "dm") return "Direct message";
  return `#${channel.name}`;
}

function workItemSurfaceKey(item: AgentWorkItem) {
  return `${item.channel_id ?? "agent"}:${item.thread_root_id ?? "root"}`;
}

function isProviderRetryActivity(activity: AgentActivity) {
  return activity.kind === "run_retry" || activity.phase === "run_retry";
}

function activityTimestamp(activity: AgentActivity) {
  const value = new Date(activity.created_at).getTime();
  return Number.isFinite(value) ? value : 0;
}

function formatDuration(value: number | null) {
  if (value === null || Number.isNaN(value)) return "n/a";
  if (value < 1000) return `${Math.round(value)} ms`;
  return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)} s`;
}

function formatCost(value: number) {
  return `$${(value / 1_000_000).toFixed(value > 10_000 ? 2 : 4)}`;
}

function compactPath(value: string) {
  if (!value) return "";
  return value.replace(/^\/Users\/[^/]+/, "~");
}

function formatEntrySize(value: number | null) {
  if (value === null) return "";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)} MB`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)} KB`;
  return `${value} B`;
}

function workspaceKindLabel(kind: string) {
  if (kind === "dir") return "DIR";
  if (kind === "file") return "FILE";
  return "ITEM";
}

function workspaceEntryPath(entry: AgentWorkspaceEntry) {
  return entry.relative_path || entry.name;
}

function runtimeLabel(runtime: string) {
  return RUNTIME_PRESETS[runtime]?.label ?? runtime;
}

function codexReasoningEffortLabel(value: string) {
  return CODEX_REASONING_EFFORTS.find((effort) => effort.value === value)?.label ?? (value || "Medium");
}

function codexServiceTierLabel(value: string) {
  return CODEX_SERVICE_TIERS.find((tier) => tier.value === value)?.label ?? (value || "Standard");
}

function claudeEffortLabel(value: string) {
  return CLAUDE_REASONING_EFFORTS.find((effort) => effort.value === value)?.label ?? (value || "Default");
}

function antigravityEffortLabel(value: string) {
  return ANTIGRAVITY_REASONING_EFFORTS.find((effort) => effort.value === value)?.label ?? value;
}

function antigravityModeLabel(value: string | undefined, capabilities?: AntigravityCapabilities | null) {
  const normalized = (value ?? "").trim();
  if (!normalized) return "Runtime default";
  const fromCaps = capabilities?.modes.find((mode) => mode.id === normalized);
  if (fromCaps?.label) return fromCaps.label;
  return ANTIGRAVITY_EXECUTION_MODES.find((mode) => mode.value === normalized)?.label ?? normalized;
}

function effectiveAntigravityModelAndEffort(agent: Pick<Agent, "model" | "reasoning_effort">) {
  const legacy = splitAntigravityLegacyModel(agent.model);
  const effort = agent.reasoning_effort.trim() || legacy.effort;
  return { model: legacy.model, effort };
}

function agentModelSummary(agent: Agent, capabilities?: AntigravityCapabilities | null) {
  if (agent.runtime === "antigravity") {
    const { model, effort } = effectiveAntigravityModelAndEffort(agent);
    const parts = [runtimeLabel(agent.runtime), modelLabel(model)];
    if (effort) parts.push(`${antigravityEffortLabel(effort)} thinking`);
    if (agent.execution_mode?.trim()) parts.push(`${antigravityModeLabel(agent.execution_mode, capabilities)} mode`);
    return parts.join(" · ");
  }
  const base = `${runtimeLabel(agent.runtime)} · ${modelLabel(agent.model)}`;
  if (agent.runtime === "codex") {
    return `${base} · ${codexReasoningEffortLabel(agent.reasoning_effort)} intelligence · ${codexServiceTierLabel(agent.service_tier)} speed`;
  }
  if (agent.runtime === "claude" && agent.reasoning_effort.trim()) {
    return `${base} · ${claudeEffortLabel(agent.reasoning_effort)} thinking`;
  }
  return base;
}

function isMarkdownWorkspaceFile(file: AgentWorkspaceFile) {
  return file.language === "markdown" || /\.(md|markdown)$/i.test(file.name);
}

export function AgentDetailDrawer({
  agent,
  activeRun,
  runs = [],
  phase,
  activities,
  performance,
  workItems,
  reminders,
  channels,
  messages,
  onClose,
  onDelete,
  onEdit,
  onRestart,
  onResetSession,
  onDistillMemory,
  antigravityCapabilities,
  onQuickUpdateAntigravity,
  watchedApps,
  onSaveWatchedApps,
  onStopReminder,
  onOpenWorkItem,
  onResizeStart,
}: AgentDetailDrawerProps) {
  const [expandedActivityId, setExpandedActivityId] = useState<string | null>(null);
  const [expandedActivityRuns, setExpandedActivityRuns] = useState<Set<string>>(new Set());
  const [pendingCollapsedRunScrollId, setPendingCollapsedRunScrollId] = useState<string | null>(null);
  const [expandedWorkspaceDirs, setExpandedWorkspaceDirs] = useState<Set<string>>(new Set());
  const [workspaceNodes, setWorkspaceNodes] = useState<Record<string, AgentWorkspaceEntry[]>>({});
  const [workspaceLoadingPath, setWorkspaceLoadingPath] = useState<string | null>(null);
  const [workspacePreview, setWorkspacePreview] = useState<AgentWorkspaceFile | null>(null);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [quickSaving, setQuickSaving] = useState(false);
  const [activeDetailTab, setActiveDetailTab] = useState<AgentDetailTab>("activity");
  const [distillOpen, setDistillOpen] = useState(false);
  const [distillUpdateMemory, setDistillUpdateMemory] = useState(true);
  const [distillWikiChannel, setDistillWikiChannel] = useState("");
  const [distillFocus, setDistillFocus] = useState("");
  const [distillBusy, setDistillBusy] = useState(false);
  const [distillSent, setDistillSent] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memoryText, setMemoryText] = useState<string | null>(null);
  const [memoryLoadError, setMemoryLoadError] = useState<string | null>(null);
  const activityRunRefs = useRef(new Map<string, HTMLElement>());
  const contextTokens = useAgentContextTokens(agent.id);
  const deleteDisabled = Boolean(activeRun);
  const agentStatus = agent.status.toLowerCase();
  const restartDisabledReason = activeRun
    ? "Stop its current work first"
    : agentStatus === "queued" || agentStatus === "starting"
      ? "Agent is already starting"
      : agentStatus === "running"
        ? "Agent is already running"
        : agentStatus === "stopping"
          ? "Wait for it to stop first"
          : agentStatus === "deleted"
            ? "This agent was deleted"
            : "";
  const restartDisabled = Boolean(restartDisabledReason);
  const restartLabel = `Restart @${agent.handle}`;
  const workspacePath = agent.working_directory.trim();
  const rootWorkspaceEntries = workspaceNodes[""] ?? agent.workspace_entries ?? [];
  const memoryPath = agent.workspace_memory_path || (workspacePath ? `${workspacePath}/MEMORY.md` : "");
  const agentReminders = reminders
    .filter((reminder) => reminder.creator_agent_id === agent.id)
    .sort((left, right) => new Date(left.due_at).getTime() - new Date(right.due_at).getTime());
  const liveAgentReminders = agentReminders.filter((reminder) => !["completed", "cancelled"].includes(reminder.status));
  const dueAgentReminders = liveAgentReminders.filter((reminder) => reminder.status === "fired");
  const visibleAgentReminders = liveAgentReminders.slice(0, 8);

  useEffect(() => {
    setActiveDetailTab("activity");
    setExpandedWorkspaceDirs(new Set());
    setWorkspaceNodes({ "": agent.workspace_entries ?? [] });
    setWorkspaceLoadingPath(null);
    setWorkspacePreview(null);
    setWorkspaceError(null);
    setDistillOpen(false);
    setDistillUpdateMemory(true);
    setDistillWikiChannel("");
    setDistillFocus("");
    setDistillSent(false);
    setMemoryOpen(false);
    setMemoryText(null);
    setMemoryLoadError(null);
  }, [agent.id]);

  const contextXray = useMemo(
    () => deriveContextXray({
      agent,
      contextTokens,
      runs,
      activities,
      workItems,
      channels,
      memoryContent: memoryText,
    }),
    [agent, contextTokens, runs, activities, workItems, channels, memoryText],
  );
  const normalChannels = useMemo(
    () => channels.filter((channel) => channel.kind !== "dm"),
    [channels],
  );

  async function toggleMemoryPreview() {
    const next = !memoryOpen;
    setMemoryOpen(next);
    if (!next || memoryText !== null || memoryLoading) return;
    setMemoryLoading(true);
    setMemoryLoadError(null);
    try {
      const file = await apiInvoke("agent_workspace_read_file", { agentId: agent.id, path: "MEMORY.md" });
      setMemoryText(file.content);
    } catch (err) {
      setMemoryLoadError(err instanceof Error ? err.message : "Couldn’t read MEMORY.md");
    } finally {
      setMemoryLoading(false);
    }
  }

  async function handleRunDistill() {
    if (!onDistillMemory || distillBusy) return;
    const prompt = buildDistillPrompt({
      updateMemory: distillUpdateMemory,
      channelWikiName: distillWikiChannel || null,
      focusNote: distillFocus,
    });
    setDistillBusy(true);
    try {
      await onDistillMemory(agent, prompt);
      setDistillSent(true);
    } finally {
      setDistillBusy(false);
    }
  }

  useEffect(() => {
    setWorkspaceNodes((current) => ({ ...current, "": agent.workspace_entries ?? [] }));
  }, [agent.id, agent.workspace_entries]);

  useEffect(() => {
    if (!pendingCollapsedRunScrollId) return;
    const frameId = window.requestAnimationFrame(() => {
      activityRunRefs.current.get(pendingCollapsedRunScrollId)?.scrollIntoView({
        block: "start",
        behavior: "smooth",
      });
      setPendingCollapsedRunScrollId(null);
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [expandedActivityRuns, pendingCollapsedRunScrollId]);

  async function toggleWorkspaceDir(entry: AgentWorkspaceEntry) {
    const path = workspaceEntryPath(entry);
    setWorkspaceError(null);
    if (expandedWorkspaceDirs.has(path)) {
      setExpandedWorkspaceDirs((current) => {
        const next = new Set(current);
        next.delete(path);
        return next;
      });
      return;
    }

    setExpandedWorkspaceDirs((current) => new Set(current).add(path));
    if (workspaceNodes[path]) return;

    setWorkspaceLoadingPath(path);
    try {
      const listing = await apiInvoke("agent_workspace_list", {
        agentId: agent.id,
        path,
      });
      setWorkspaceNodes((current) => ({ ...current, [path]: listing.entries }));
    } catch (err) {
      setWorkspaceError(err instanceof Error ? err.message : String(err));
    } finally {
      setWorkspaceLoadingPath(null);
    }
  }

  async function openWorkspaceFile(entry: AgentWorkspaceEntry) {
    const path = workspaceEntryPath(entry);
    setWorkspaceError(null);
    setWorkspaceLoadingPath(path);
    try {
      const file = await apiInvoke("agent_workspace_read_file", {
        agentId: agent.id,
        path,
      });
      setWorkspacePreview(file);
    } catch (err) {
      setWorkspaceError(err instanceof Error ? err.message : String(err));
    } finally {
      setWorkspaceLoadingPath(null);
    }
  }

  function renderWorkspaceEntries(entries: AgentWorkspaceEntry[], depth = 0) {
    return entries.map((entry) => {
      const entryPath = workspaceEntryPath(entry);
      const isDir = entry.kind === "dir";
      const expanded = expandedWorkspaceDirs.has(entryPath);
      const children = workspaceNodes[entryPath] ?? [];
      const loading = workspaceLoadingPath === entryPath;
      return (
        <div key={entry.path} className="workspace-tree-node">
          <button
            type="button"
            className={`workspace-tree-row ${isDir ? "is-dir" : "is-file"} ${workspacePreview?.relative_path === entryPath ? "selected" : ""}`}
            style={{ paddingLeft: 10 + depth * 16 }}
            onClick={() => {
              if (isDir) {
                void toggleWorkspaceDir(entry);
              } else {
                void openWorkspaceFile(entry);
              }
            }}
          >
            <span className="workspace-disclosure" aria-hidden="true">
              {isDir ? expanded ? "v" : ">" : ""}
            </span>
            <span className={`workspace-entry-kind kind-${entry.kind}`}>
              {isDir ? "DIR" : workspaceKindLabel(entry.kind)}
            </span>
            <div className="workspace-entry-main">
              <strong title={entry.path}>{entry.name}</strong>
              <small>{isDir ? compactPath(entry.path) : formatEntrySize(entry.size_bytes)}</small>
            </div>
            <span className="workspace-row-action">
              {loading ? "Loading" : isDir ? expanded ? "Collapse" : "Expand" : "Preview"}
            </span>
          </button>
          {isDir && expanded && (
            <div className="workspace-tree-children">
              {children.length > 0
                ? renderWorkspaceEntries(children, depth + 1)
                : !loading && <p className="workspace-empty-folder">Empty folder</p>}
            </div>
          )}
        </div>
      );
    });
  }

  function tabBadge(tab: AgentDetailTab) {
    if (tab === "profile") return agent.status;
    if (tab === "reminders") {
      if (dueAgentReminders.length > 0) return `${dueAgentReminders.length} due`;
      if (liveAgentReminders.length > 0) return `${liveAgentReminders.length} reminders`;
      return "None";
    }
    if (tab === "activity") {
      if (activeRun) return "Live";
      return activities.length > 0 ? String(activities.length) : "Idle";
    }
    return workspacePath ? agent.workspace_exists ? "Ready" : "Missing" : "Not set";
  }

  function renderProfilePanel() {
    const isCodex = agent.runtime === "codex";
    const isClaude = agent.runtime === "claude";
    const isAntigravity = agent.runtime === "antigravity";
    const antigravity = isAntigravity ? effectiveAntigravityModelAndEffort(agent) : null;
    const agyModels = isAntigravity && antigravity
      ? antigravityModelOptions(antigravity.model, antigravityCapabilities)
      : [];
    const agyEfforts = isAntigravity && antigravity
      ? antigravityReasoningEffortsForModel(antigravity.model, antigravityCapabilities)
      : [];
    const agyModes = isAntigravity ? antigravityModeOptions(antigravityCapabilities) : [];
    const applyQuickAntigravity = async (patch: { model?: string; reasoningEffort?: string; executionMode?: string }) => {
      if (!onQuickUpdateAntigravity || quickSaving) return;
      setQuickSaving(true);
      try {
        await onQuickUpdateAntigravity(agent, patch);
      } finally {
        setQuickSaving(false);
      }
    };
    return (
      <>
        <section className="detail-section model-section">
          <div className="detail-section-head">
            <h4>Model</h4>
            <span>{isAntigravity && onQuickUpdateAntigravity ? "Live · no restart" : runtimeLabel(agent.runtime)}</span>
          </div>
          <div className="detail-grid">
            <div>
              <span>Runs on</span>
              <code>{runtimeLabel(agent.runtime)}</code>
            </div>
            <div>
              <span>Model</span>
              {isAntigravity && antigravity && onQuickUpdateAntigravity ? (
                <select
                  className="detail-inline-select"
                  aria-label="Antigravity model"
                  disabled={quickSaving}
                  value={antigravity.model}
                  onChange={(event) => {
                    const nextModel = event.target.value;
                    const nextEffort = normalizeAntigravityReasoningEffortForModel(
                      nextModel,
                      antigravity.effort,
                      antigravityCapabilities,
                    );
                    void applyQuickAntigravity({ model: nextModel, reasoningEffort: nextEffort });
                  }}
                >
                  {agyModels.map((item) => (
                    <option key={item.id} value={item.id}>{item.label}</option>
                  ))}
                </select>
              ) : (
                <code>{modelLabel(antigravity ? antigravity.model : agent.model)}</code>
              )}
            </div>
            {isCodex && (
              <>
                <div>
                  <span>Thinking</span>
                  <code>{codexReasoningEffortLabel(agent.reasoning_effort)}</code>
                </div>
                <div>
                  <span>Speed</span>
                  <code>{codexServiceTierLabel(agent.service_tier)}</code>
                </div>
              </>
            )}
            {isClaude && (
              <div>
                <span>Thinking</span>
                <code>{claudeEffortLabel(agent.reasoning_effort)}</code>
              </div>
            )}
            {isAntigravity && antigravity && agyEfforts.length > 0 && (
              <div>
                <span>Thinking</span>
                {onQuickUpdateAntigravity ? (
                  <select
                    className="detail-inline-select"
                    aria-label="Antigravity thinking level"
                    disabled={quickSaving}
                    value={antigravity.effort || agyEfforts[0].value}
                    onChange={(event) => {
                      void applyQuickAntigravity({ reasoningEffort: event.target.value });
                    }}
                  >
                    {agyEfforts.map((effort) => (
                      <option key={effort.value} value={effort.value}>{effort.label}</option>
                    ))}
                  </select>
                ) : (
                  <code>{antigravityEffortLabel(antigravity.effort)}</code>
                )}
              </div>
            )}
            {isAntigravity && (
              <div>
                <span>Mode</span>
                {onQuickUpdateAntigravity ? (
                  <select
                    className="detail-inline-select"
                    aria-label="Antigravity execution mode"
                    disabled={quickSaving}
                    value={agent.execution_mode ?? ""}
                    onChange={(event) => {
                      void applyQuickAntigravity({ executionMode: event.target.value });
                    }}
                  >
                    {agyModes.map((mode) => (
                      <option key={mode.value || "default"} value={mode.value}>{mode.label}</option>
                    ))}
                  </select>
                ) : (
                  <code>{antigravityModeLabel(agent.execution_mode, antigravityCapabilities)}</code>
                )}
              </div>
            )}
          </div>
          {(isCodex || isClaude) && (
            <AgentCliVersion key={agent.runtime} agent={agent} />
          )}
        </section>
        <AgentTools
          key={agent.id}
          agent={agent}
          onRestart={onRestart}
          restartDisabledReason={restartDisabledReason}
          watchedApps={watchedApps}
          onSaveWatchedApps={onSaveWatchedApps}
        />
        {(isCodex || isClaude || isAntigravity) && (
          <AgentSubscriptionUsage agent={agent} />
        )}
        <section className="detail-grid">
          <div>
            <span>Folder</span>
            <code>{workspacePath ? agent.workspace_exists ? "Available" : "Missing" : "Not set"}</code>
          </div>
          <div>
            <span>Working on</span>
            <code>{activeRun ? runStatusLabel(activeRun.status) : "Idle"}</code>
          </div>
          <div>
            <span>Context</span>
            <code
              className="detail-context-value"
              data-tone={contextTokens === null ? "normal" : contextWatermarkTone(contextTokens, agent.context_limit_tokens)}
            >
              {contextTokens === null
                ? agent.context_limit_tokens && agent.context_limit_tokens > 0
                  ? `0 / ${formatTokenCount(agent.context_limit_tokens)} tokens`
                  : "Not reported yet"
                : formatContextSummary(contextTokens, agent.context_limit_tokens)}
            </code>
            {(isCodex || isClaude || isAntigravity) && (
              <button
                type="button"
                className="detail-inline-action"
                disabled={restartDisabled}
                title={restartDisabledReason || "Clear saved session context and start fresh on the next turn"}
                onClick={() => onResetSession(agent)}
              >
                New session
              </button>
            )}
          </div>
          <div>
            <span>Role</span>
            <code>{agent.role || "agent"}</code>
          </div>
          <div className="detail-grid-wide">
            <span>Description</span>
            <code>{agent.description || "No description"}</code>
          </div>
        </section>
        {(isCodex || isClaude || isAntigravity) && (
          <section className="detail-section context-xray-section" aria-label="Context and Memory X-Ray">
            <div className="detail-section-head">
              <h4>Context &amp; Memory X-Ray</h4>
              <span className="context-xray-pct" data-tone={contextXray.tone}>
                {contextXray.contextTokens > 0
                  ? `${contextXray.fillPercent}% of ${formatTokenCount(contextXray.capTokens)}${contextXray.hasExplicitCap ? " cap" : " guide"}`
                  : "Fresh session"}
              </span>
            </div>

            <div
              className="context-xray-meter"
              role="progressbar"
              aria-label="Context usage"
              aria-valuenow={contextXray.fillPercent}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div
                className="context-xray-meter-fill"
                data-tone={contextXray.tone}
                style={{ width: `${Math.max(contextXray.contextTokens > 0 ? 3 : 0, contextXray.fillPercent)}%` }}
              />
            </div>

            <div className="context-xray-stats">
              <div className="context-xray-stat">
                <span>Session turns</span>
                <strong>{contextXray.sessionRuns}</strong>
              </div>
              <div className="context-xray-stat">
                <span>Tool ops</span>
                <strong>{contextXray.sessionCommands} cmd · {contextXray.sessionEdits} edits</strong>
              </div>
              <div className="context-xray-stat">
                <span>MEMORY.md</span>
                <strong>
                  {contextXray.memoryChars !== null
                    ? `${contextXray.memoryChars} / ${MEMORY_SNAPSHOT_CHAR_LIMIT} chars`
                    : agent.workspace_memory_exists
                      ? "Ready (<8k cap)"
                      : "Not created"}
                </strong>
              </div>
            </div>

            {contextXray.activeChannels.length > 0 && (
              <div className="context-xray-surfaces">
                <span>Active surfaces</span>
                <div className="context-xray-surface-chips">
                  {contextXray.activeChannels.slice(0, 6).map((ch) => (
                    <span key={ch.id} className="context-xray-surface-chip">#{ch.name}</span>
                  ))}
                </div>
              </div>
            )}

            <div className="context-xray-actions">
              {onDistillMemory && (
                <button
                  type="button"
                  className={`context-xray-distill-btn ${distillOpen ? "active" : ""}`}
                  aria-expanded={distillOpen}
                  onClick={() => {
                    setDistillOpen((current) => !current);
                    if (!distillWikiChannel && contextXray.activeChannels[0]) {
                      setDistillWikiChannel(contextXray.activeChannels[0].name);
                    }
                  }}
                >
                  <Sparkles size={14} aria-hidden="true" />
                  <span>Distill &amp; Reset</span>
                </button>
              )}
              {agent.workspace_memory_exists && (
                <button
                  type="button"
                  className={`context-xray-memory-btn ${memoryOpen ? "active" : ""}`}
                  aria-expanded={memoryOpen}
                  onClick={() => void toggleMemoryPreview()}
                >
                  <FileText size={14} aria-hidden="true" />
                  <span>{memoryOpen ? "Hide MEMORY.md" : "Inspect MEMORY.md"}</span>
                </button>
              )}
            </div>

            {distillOpen && (
              <div className="distill-reset-panel" role="region" aria-label="Distill and reset session">
                <p className="distill-reset-intro">
                  Save durable conclusions before wiping warm session history so @{agent.handle} starts fresh without amnesia.
                </p>
                <label className="distill-check-row">
                  <input
                    type="checkbox"
                    checked={distillUpdateMemory}
                    onChange={(event) => setDistillUpdateMemory(event.target.checked)}
                  />
                  <span>Update workspace <code>MEMORY.md</code> (preferences, key facts &amp; resume point)</span>
                </label>
                {normalChannels.length > 0 && (
                  <div className="distill-wiki-row">
                    <label className="distill-check-row">
                      <input
                        type="checkbox"
                        checked={Boolean(distillWikiChannel)}
                        onChange={(event) => {
                          if (event.target.checked) {
                            setDistillWikiChannel(contextXray.activeChannels[0]?.name ?? normalChannels[0].name);
                          } else {
                            setDistillWikiChannel("");
                          }
                        }}
                      />
                      <span>Also update channel wiki</span>
                    </label>
                    {distillWikiChannel && (
                      <select
                        aria-label="Channel wiki to update"
                        value={distillWikiChannel}
                        onChange={(event) => setDistillWikiChannel(event.target.value)}
                      >
                        {normalChannels.map((ch) => (
                          <option key={ch.id} value={ch.name}>#{ch.name}</option>
                        ))}
                      </select>
                    )}
                  </div>
                )}
                <input
                  type="text"
                  className="distill-focus-input"
                  value={distillFocus}
                  placeholder="Optional: specific decision, branch, or takeaway to preserve…"
                  onChange={(event) => setDistillFocus(event.target.value)}
                />
                {distillSent && (
                  <div className="distill-sent-notice" role="status">
                    <Check size={13} aria-hidden="true" />
                    <span>Distillation request sent to @{agent.handle}&rsquo;s DM. Once saved, click Reset session below.</span>
                  </div>
                )}
                <div className="distill-reset-buttons">
                  <button
                    type="button"
                    className="distill-primary-btn"
                    disabled={distillBusy || (!distillUpdateMemory && !distillWikiChannel)}
                    onClick={() => void handleRunDistill()}
                  >
                    <Sparkles size={13} aria-hidden="true" />
                    <span>{distillBusy ? "Sending…" : "1. Distill to memory"}</span>
                  </button>
                  <button
                    type="button"
                    className="distill-reset-now-btn"
                    disabled={restartDisabled}
                    title={restartDisabledReason || "Reset warm session context now"}
                    onClick={() => onResetSession(agent)}
                  >
                    <RotateCcw size={13} aria-hidden="true" />
                    <span>2. Reset session now</span>
                  </button>
                </div>
              </div>
            )}

            {memoryOpen && (
              <div className="context-xray-memory-box" role="region" aria-label="MEMORY.md preview">
                {memoryLoading ? (
                  <p className="empty-mini">Reading MEMORY.md…</p>
                ) : memoryLoadError ? (
                  <p className="workspace-error">{memoryLoadError}</p>
                ) : (
                  <pre className="context-xray-memory-pre">{memoryText || "(empty)"}</pre>
                )}
              </div>
            )}
          </section>
        )}
        <section className="detail-section performance-section">
          <div className="detail-section-head">
            <h4>Stats</h4>
            <span>{performance.windowLabel}</span>
          </div>
          <div className="performance-grid">
            <div className="performance-card">
              <span>Replies</span>
              <strong>{performance.turns}</strong>
              <small>{performance.completedTurns} done · {performance.failedTurns} failed</small>
            </div>
            <div className="performance-card">
              <span>Time to start</span>
              <strong>{formatDuration(performance.p50FirstTokenMs)}</strong>
              <small>p95 {formatDuration(performance.p95FirstTokenMs)}</small>
            </div>
            <div className="performance-card">
              <span>Reply time</span>
              <strong>{formatDuration(performance.p50TurnMs)}</strong>
              <small>p95 {formatDuration(performance.p95TurnMs)}</small>
            </div>
            <div className="performance-card">
              <span>Failure rate</span>
              <strong>{Math.round(performance.errorRate * 100)}%</strong>
              <small>{performance.activeTurns} currently active</small>
            </div>
            <div className="performance-card">
              <span>Usage</span>
              <strong>{formatTokenCount(performance.inputTokens + performance.outputTokens)}</strong>
              <small>{formatTokenCount(performance.inputTokens)} in · {formatTokenCount(performance.outputTokens)} out</small>
            </div>
            <div className="performance-card">
              <span>Est. cost</span>
              <strong>{formatCost(performance.costMicros)}</strong>
              <small>
                {agent.daily_budget_micros > 0
                  ? `${formatCost(agent.daily_budget_micros)} daily budget`
                  : "No daily limit"}
              </small>
            </div>
          </div>
        </section>
      </>
    );
  }

  function renderRemindersPanel() {
    return (
      <>
        <section className="detail-section agent-autonomy-card">
          <div>
            <h4>Set by the agent</h4>
            <p>
              Reminders and loops are created from conversation intent by the agent through {APP_DISPLAY_NAME} APIs.
              A loop runs its check command on a schedule and only posts or wakes the agent when the command prints output.
              Stop one here when it is no longer needed.
            </p>
          </div>
        </section>
        <section className="detail-section agent-reminders-section">
          <div className="detail-section-head">
            <h4>Reminders</h4>
            <span>
              {dueAgentReminders.length > 0
                ? `${dueAgentReminders.length} due`
                : liveAgentReminders.length > 0
                  ? `${liveAgentReminders.length} active`
                  : "None"}
            </span>
          </div>
          {liveAgentReminders.length === 0 ? (
            <p className="empty-mini">No active reminders created by @{agent.handle}.</p>
          ) : (
            <div className="agent-reminder-list" aria-label={`${agent.handle} reminders`}>
              {visibleAgentReminders.map((reminder) => {
                const loop = isLoopReminder(reminder);
                const cadence = formatReminderCadence(reminder);
                const loopFailing = loop && reminder.last_check_status === "failed";
                return (
                  <article
                    key={reminder.id}
                    className={`agent-reminder-row status-${reminder.status}${loop ? " is-loop" : ""}${loopFailing ? " check-failed" : ""}`}
                  >
                    <div className="agent-reminder-icon" aria-hidden="true">
                      {reminder.status === "fired" ? "!" : loop ? "L" : reminder.recurrence !== "none" ? "R" : "."}
                    </div>
                    <div className="agent-reminder-body">
                      <div className="agent-reminder-title">
                        <strong>{reminder.title}</strong>
                        <span>{loop ? "Loop" : reminderStatusLabel(reminder.status)}</span>
                      </div>
                      {reminder.note && <p>{reminder.note}</p>}
                      {loop && (
                        <>
                          <p className="agent-reminder-loop-meta">
                            {[cadence, loopActionLabel(reminder, agent.handle)].filter(Boolean).join(" · ")}
                          </p>
                          <p className={`agent-reminder-loop-check${loopFailing ? " failed" : ""}`}>
                            {loopCheckSummary(reminder, formatReminderTime)}
                          </p>
                          <code className="agent-reminder-command" title={reminder.check_command}>
                            {reminder.check_command}
                          </code>
                        </>
                      )}
                      <div className="agent-reminder-foot">
                        <small>
                          {loop ? `Next ${formatReminderTime(reminder.due_at)}` : formatReminderTime(reminder.due_at)}
                          {!loop && cadence ? ` · ${cadence}` : ""}
                          {reminder.channel_name ? ` · ${formatChannelNameLabel(reminder.channel_name)}` : ""}
                        </small>
                        <button
                          type="button"
                          className="agent-reminder-stop"
                          onClick={() => onStopReminder(reminder)}
                          title={loop ? "Stop this loop" : "Cancel this reminder"}
                        >
                          {loop ? "Stop" : "Cancel"}
                        </button>
                      </div>
                    </div>
                  </article>
                );
              })}
              {liveAgentReminders.length > visibleAgentReminders.length && (
                <p className="agent-reminder-overflow">Showing {visibleAgentReminders.length} of {liveAgentReminders.length} active reminders.</p>
              )}
            </div>
          )}
        </section>
      </>
    );
  }

  function renderWorkspacePanel() {
    return (
      <section className="detail-section workspace-section">
        <div className="detail-section-head">
          <h4>Workspace</h4>
          <span>{workspacePath ? agent.workspace_exists ? "Ready" : "Missing" : "Not set"}</span>
        </div>
        <div className="workspace-meta-grid">
          <div className="workspace-path-card">
            <div>
              <span>Path</span>
              <code title={workspacePath}>{workspacePath ? compactPath(workspacePath) : "Not set"}</code>
            </div>
          </div>
          <div className={`workspace-memory-card ${agent.workspace_memory_exists ? "ready" : "missing"}`}>
            <div>
              <span>MEMORY.md</span>
              <code title={memoryPath}>{memoryPath ? compactPath(memoryPath) : "Not set"}</code>
            </div>
          </div>
        </div>
        <div className="workspace-browser">
          <div className="workspace-tree-pane">
            <div className="workspace-pane-head">
              <h5>Files</h5>
              <span>{rootWorkspaceEntries.length} items</span>
            </div>
            {rootWorkspaceEntries.length > 0 ? (
              <div className="workspace-tree" aria-label={`${agent.handle} workspace files`}>
                {renderWorkspaceEntries(rootWorkspaceEntries)}
              </div>
            ) : (
              <p className="empty-mini">
                {workspacePath
                  ? agent.workspace_exists ? "No files yet." : "Folder not created yet."
                  : "No folder set."}
              </p>
            )}
          </div>
        </div>
        {workspaceError && <p className="workspace-error">{workspaceError}</p>}
      </section>
    );
  }

  function renderActivityPanel() {
    const channelsById = new Map(channels.map((channel) => [channel.id, channel] as const));
    const messagesById = new Map(messages.map((message) => [message.id, message] as const));
    const workItemsByRun = new Map(
      workItems
        .filter((item) => item.run_id)
        .map((item) => [item.run_id as string, item]),
    );
    const groupedActivities = new Map<string, AgentActivity[]>();
    activities.forEach((activity) => {
      const key = activity.run_id ?? "system-runtime";
      groupedActivities.set(key, [...(groupedActivities.get(key) ?? []), activity]);
    });
    const activityGroups = Array.from(groupedActivities.entries())
      .map(([runId, groupActivities]) => {
        const sorted = [...groupActivities].sort((left, right) => activityTimestamp(right) - activityTimestamp(left));
        const workItem = runId === "system-runtime" ? null : workItemsByRun.get(runId) ?? null;
        const latest = sorted[0];
        const queuedBehind = workItem
          ? workItems.filter((item) =>
            item.id !== workItem.id
            && item.status === "queued"
            && item.agent_id === workItem.agent_id
            && workItemSurfaceKey(item) === workItemSurfaceKey(workItem))
          : [];
        const kindMeta = sourceKindMeta(workItem);
        const sourceMessage = workItem?.source_message_id
          ? messagesById.get(workItem.source_message_id) ?? null
          : null;
        const sourceMissing = Boolean(workItem?.source_message_id) && sourceMessage === null;
        const channel = workItem?.channel_id ? channelsById.get(workItem.channel_id) ?? null : null;
        const threadRoot = workItem?.thread_root_id
          ? messagesById.get(workItem.thread_root_id) ?? null
          : null;
        const channelLabel = channelDisplayLabel(channel);
        const pathSegments: string[] = [];
        if (workItem?.task_number) {
          pathSegments.push(`Task #${workItem.task_number}`);
          if (channel) pathSegments.push(channelLabel);
        } else if (workItem) {
          pathSegments.push(channelLabel);
          if (threadRoot) {
            const threadLabel = rootMessageTitle(threadRoot);
            if (threadLabel) pathSegments.push(threadLabel);
          }
        } else {
          pathSegments.push("Runtime");
        }
        const path = pathSegments.join(" › ");
        const previewSource = sourceMessage?.body
          ?? (workItem && !workItem.source_message_id && workItem.context ? workItem.context : "")
          ?? "";
        const preview = previewSource ? firstLinePreview(previewSource, 80) : "";
        return {
          runId,
          workItem,
          latest,
          activities: sorted,
          queuedBehind,
          providerRetrying: sorted.some(isProviderRetryActivity),
          kindMeta,
          path,
          preview,
          sourceMessage,
          sourceMissing,
          duration: turnDurationLabel(sorted),
        };
      })
      .sort((left, right) => activityTimestamp(right.latest) - activityTimestamp(left.latest));

    return (
      <section className="detail-section live-activity-section">
        <div className="detail-section-head">
          <h4>Recent work</h4>
          {activityGroups.length > 0 && <span>{activityGroups.length} turns · {activities.length} steps</span>}
        </div>
        {activities.length === 0 && <p className="empty-mini">Nothing yet.</p>}
        {activityGroups.length > 0 && (
          <div className="activity-run-list" role="log" aria-label={`${agent.handle} activity by run`}>
            {activityGroups.map((group, index) => {
              const KindIcon = group.kindMeta.icon;
              const jumpable = Boolean(group.workItem) && group.kindMeta.jumpable;
              const collapsedStepCount = index === 0
                ? LATEST_ACTIVITY_RUN_COLLAPSED_STEP_COUNT
                : DEFAULT_ACTIVITY_RUN_COLLAPSED_STEP_COUNT;
              const runExpanded = expandedActivityRuns.has(group.runId);
              const hasHiddenSteps = group.activities.length > collapsedStepCount;
              const visibleActivities = runExpanded
                ? group.activities
                : group.activities.slice(0, collapsedStepCount);
              return (
                <article
                  className="activity-run-card"
                  key={group.runId}
                  ref={(node) => {
                    if (node) {
                      activityRunRefs.current.set(group.runId, node);
                    } else {
                      activityRunRefs.current.delete(group.runId);
                    }
                  }}
                  data-provider-retrying={group.providerRetrying ? "true" : "false"}
                  data-source-kind={group.kindMeta.tone}
                  data-jumpable={jumpable ? "true" : "false"}
                >
                  <header className="activity-run-head">
                    <div className="activity-run-head-main">
                      <div className="activity-run-trigger">
                        <span className="activity-run-kind-icon" aria-hidden="true">
                          <KindIcon size={14} />
                        </span>
                        <span className="activity-run-trigger-label">
                          Triggered by <b>{group.kindMeta.label}</b>
                        </span>
                        <time>{formatActivityTime(group.latest.created_at)}</time>
                        {group.duration && <small>· {group.duration}</small>}
                        {group.providerRetrying && <b className="activity-run-retrying">Retrying</b>}
                        {jumpable && (
                          <ArrowRight className="activity-run-arrow" size={13} aria-hidden="true" />
                        )}
                      </div>
                      <p className="activity-run-context">
                        <span className="activity-run-path" title={group.path}>{group.path}</span>
                        {group.preview && (
                          <>
                            <span className="activity-run-context-divider" aria-hidden="true">·</span>
                            <span className="activity-run-preview" title={group.preview}>
                              {group.sourceMissing ? "Original message was deleted" : `“${group.preview}”`}
                            </span>
                          </>
                        )}
                        {!group.preview && group.workItem?.status && (
                          <>
                            <span className="activity-run-context-divider" aria-hidden="true">·</span>
                            <span>{workItemStatusLabel(group.workItem.status)}</span>
                          </>
                        )}
                      </p>
                    </div>
                    {jumpable && group.workItem && (
                      <button
                        type="button"
                        className="activity-run-open"
                        onClick={() =>
                          onOpenWorkItem(group.workItem as AgentWorkItem, group.workItem?.source_message_id ?? null)
                        }
                      >
                        Open
                      </button>
                    )}
                  </header>

                  {group.providerRetrying && (
                    <div className="activity-provider-note">
                      <strong>Retrying on its own.</strong>
                      <span>Nothing to do yet.</span>
                    </div>
                  )}

                  {group.queuedBehind.length > 0 && (
                    <div className="activity-queued-note">
                      {group.queuedBehind.length} follow-up{group.queuedBehind.length === 1 ? "" : "s"} queued behind this run on the same surface.
                    </div>
                  )}

                  <ol className="activity-run-steps">
                    {visibleActivities.map((activity) => {
                      const title = userFacingActivityTitle(activity);
                      const detail = userFacingActivityDetail(activity);
                      const category = userFacingActivityCategory(activity);
                      const visibleMetadata = visibleMetadataEntries(activity);
                      const allMetadata = metadataEntries(activity);
                      const planSteps = activityPlanSteps(activity);
                      const diffText = typeof activity.metadata?.diff === "string" ? activity.metadata.diff : "";
                      const outputText = typeof activity.metadata?.output === "string" ? activity.metadata.output : "";
                      const isExpanded = expandedActivityId === activity.id;
                      return (
                        <li
                          key={activity.id}
                          className={`activity-run-step ${isExpanded ? "expanded" : ""}`}
                          data-kind={activity.kind}
                          data-phase={activity.phase}
                          data-status={activity.status}
                          data-source-kind={group.kindMeta.tone}
                          onClick={() => setExpandedActivityId((current) => current === activity.id ? null : activity.id)}
                        >
                          <time>{formatActivityTime(activity.created_at)}</time>
                          <span
                            className="activity-dot"
                            data-kind={activity.kind}
                            data-phase={activity.phase}
                            data-status={activity.status}
                            data-source-kind={group.kindMeta.tone}
                            aria-hidden="true"
                          />
                          <div className="activity-timeline-body">
                            <div className="activity-timeline-title">
                              <strong>{title}</strong>
                              <span className={`activity-status status-${activity.status}`}>
                                {statusForActivity(activity)}
                              </span>
                            </div>
                            <div className="activity-structure-line">
                              <span>{category}</span>
                              {activity.status === "active" && <span>In progress</span>}
                              {!isExpanded && diffText && <span className="activity-expand-hint">View diff</span>}
                              {!isExpanded && !diffText && outputText && <span className="activity-expand-hint">View output</span>}
                            </div>
                            {visibleMetadata.length > 0 && (
                              <div className="activity-metadata">
                                {visibleMetadata.map(([key, value]) => (
                                  <span key={key} title={`${key}: ${value}`}>
                                    <b>{key}</b>
                                    {compactValue(value)}
                                  </span>
                                ))}
                              </div>
                            )}
                            {planSteps.length > 0 && (
                              <ul className="activity-plan-checklist" aria-label="Plan steps">
                                {planSteps.map((step, stepIndex) => (
                                  <li key={`${stepIndex}:${step.title}`} className={`plan-step status-${step.status}`}>
                                    <span className="plan-step-mark" aria-hidden="true">{planStepIcon(step.status)}</span>
                                    <span>{step.title}</span>
                                  </li>
                                ))}
                              </ul>
                            )}
                            {detail && (
                              <p title="Show details">{compactValue(detail, 120)}</p>
                            )}
                            {isExpanded && diffText && (
                              <pre className="activity-diff" aria-label="File diff">
                                {diffText.split("\n").map((line, lineIndex) => {
                                  const cls = line.startsWith("+")
                                    ? "diff-add"
                                    : line.startsWith("-")
                                      ? "diff-del"
                                      : line.startsWith("@@")
                                        ? "diff-hunk"
                                        : "diff-ctx";
                                  return (
                                    <span key={lineIndex} className={cls}>
                                      {line}
                                      {"\n"}
                                    </span>
                                  );
                                })}
                              </pre>
                            )}
                            {isExpanded && outputText && (
                              <pre className="activity-output" aria-label="Command output">{outputText}</pre>
                            )}
                            {isExpanded && !diffText && !outputText && planSteps.length === 0 && allMetadata.length > 0 && (
                              <pre className="activity-raw">{JSON.stringify(activity.metadata, null, 2)}</pre>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ol>

                  {hasHiddenSteps && (
                    <div className="activity-run-actions">
                      <button
                        type="button"
                        className="activity-run-toggle"
                        onClick={() => {
                          if (runExpanded) setPendingCollapsedRunScrollId(group.runId);
                          setExpandedActivityRuns((current) => {
                            const next = new Set(current);
                            if (next.has(group.runId)) {
                              next.delete(group.runId);
                            } else {
                              next.add(group.runId);
                            }
                            return next;
                          });
                        }}
                      >
                        {runExpanded
                          ? "Show fewer"
                          : `Show all ${group.activities.length} steps`}
                      </button>
                      {!runExpanded && (
                        <span className="activity-run-truncation-note">
                          Showing latest {collapsedStepCount} of {group.activities.length}
                        </span>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
        {workItems.some((item) => item.status === "queued") && (
          <div className="activity-queued-summary">
            <strong>{workItems.filter((item) => item.status === "queued").length} queued</strong>
            <span>New messages wait here while the agent is busy.</span>
          </div>
        )}
      </section>
    );
  }

  return (
    <>
    <aside className="agent-drawer">
      <button
        type="button"
        className="thread-resize-handle"
        aria-label="Resize agent detail panel"
        onPointerDown={onResizeStart}
      />
      <header className="agent-drawer-head">
        <IconButton className="agent-mobile-back" onClick={onClose} label="Back">
          <ArrowLeft size={18} />
        </IconButton>
        <div className="agent-title">
          <span className="hash-card agent-title-card" aria-hidden="true">
            <AgentAvatar agent={agent} size="sm" showStatus={false} />
          </span>
          <div>
            <h2>{agent.display_name}</h2>
          </div>
        </div>
        <div className="agent-drawer-head-actions">
          <IconButton
            className="agent-head-action"
            label={`Edit @${agent.handle}`}
            data-tooltip={`Edit @${agent.handle}`}
            onClick={() => onEdit(agent)}
          >
            <Pencil size={18} />
          </IconButton>
          <IconButton
            className="agent-head-action"
            disabled={restartDisabled}
            label={restartLabel}
            title={restartDisabledReason || restartLabel}
            onClick={() => onRestart(agent)}
          >
            <RotateCcw size={18} />
          </IconButton>
          <IconButton
            className="agent-head-action"
            tone="danger"
            disabled={deleteDisabled}
            label={`Delete @${agent.handle}`}
            data-tooltip={deleteDisabled ? "Stop its current work first" : `Delete @${agent.handle}`}
            onClick={() => onDelete(agent)}
          >
            <Trash2 size={18} />
          </IconButton>
          <IconButton className="agent-close" onClick={onClose} label="Close">
            <X size={18} />
          </IconButton>
        </div>
      </header>
      <div className="agent-drawer-body">
        <div className="agent-detail">
          <section className="agent-detail-hero">
            <AgentAvatar agent={agent} size="lg" />
            <div>
              <h3>{agent.display_name}</h3>
              <p>@{agent.handle} · {agentModelSummary(agent, antigravityCapabilities)}</p>
              {phase && (
                <div className="agent-phase-line">
                  <span className={`phase-badge ${phaseClass(phase.kind)}`}>{phase.label}</span>
                  <small>{phase.detail}</small>
                </div>
              )}
            </div>
          </section>
          <nav className="agent-detail-tabs" role="tablist" aria-label={`${agent.handle} detail sections`}>
            {AGENT_DETAIL_TABS.map((tab) => (
              <button
                key={tab.id}
                id={`agent-detail-tab-${tab.id}`}
                type="button"
                role="tab"
                aria-controls={`agent-detail-panel-${tab.id}`}
                aria-selected={activeDetailTab === tab.id}
                className={`agent-detail-tab ${activeDetailTab === tab.id ? "active" : ""}`}
                onClick={() => setActiveDetailTab(tab.id)}
              >
                <span>{tab.label}</span>
                <small>{tabBadge(tab.id)}</small>
              </button>
            ))}
          </nav>
          <div
            id={`agent-detail-panel-${activeDetailTab}`}
            className={`agent-detail-panel panel-${activeDetailTab}`}
            role="tabpanel"
            aria-labelledby={`agent-detail-tab-${activeDetailTab}`}
          >
            {activeDetailTab === "profile" && renderProfilePanel()}
            {activeDetailTab === "reminders" && renderRemindersPanel()}
            {activeDetailTab === "activity" && renderActivityPanel()}
            {activeDetailTab === "workspace" && renderWorkspacePanel()}
          </div>
        </div>
      </div>
    </aside>
    <Modal
      open={Boolean(workspacePreview)}
      title={workspacePreview?.name ?? "File preview"}
      onClose={() => setWorkspacePreview(null)}
      width={860}
    >
      {workspacePreview && (
        <div className="workspace-preview">
          <div className="workspace-preview-head">
            <div>
              <strong>{workspacePreview.name}</strong>
              <span>
                {compactPath(workspacePreview.path)} · {formatEntrySize(workspacePreview.size_bytes)}
                {workspacePreview.truncated ? " · truncated" : ""}
              </span>
            </div>
          </div>
          {isMarkdownWorkspaceFile(workspacePreview) ? (
            <MessageMarkdown body={workspacePreview.content} scrollKey={`workspace:${workspacePreview.path}`} />
          ) : (
            <pre className="workspace-preview-raw">{workspacePreview.content}</pre>
          )}
        </div>
      )}
    </Modal>
    </>
  );
}
