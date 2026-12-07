// Pure state derivation for the Needs-you Triage Deck: turns open decisions,
// tasks awaiting review, and stalled tasks into one prioritized deck with
// compact 3-second context slices pulled from already-loaded messages/metadata.
import type { NeedsYou, NeedsYouTask } from "./decisions";
import { withoutMessageReferenceTokens } from "./message-references";
import type { Agent, Artifact, Decision, Message, ThreadActivity } from "./types";

export type TriageItemKind = "decision" | "review" | "stalled";

export type TriageFilter = "all" | TriageItemKind;

export type TriageGroupKind = TriageItemKind | "deferred";

export type TriageGroup = {
  kind: TriageGroupKind;
  entries: Array<{ item: TriageItem; index: number }>;
};

export type TriageDecisionItem = {
  kind: "decision";
  id: string;
  decision: Decision;
  channelName: string;
  requester: Agent | null;
  replyCount: number;
  createdAt: string;
};

export type TriageTaskItem = {
  kind: "review" | "stalled";
  id: string;
  item: NeedsYouTask;
  assignee: Agent | null;
  latestSummary: string | null;
  latestAuthor: string | null;
  replyCount: number;
  artifactCount: number;
  createdAt: string;
};

export type TriageItem = TriageDecisionItem | TriageTaskItem;

const MAX_SUMMARY_CHARS = 220;

/**
 * Strips markdown syntax and message reference tokens into a single clean
 * preview line suitable for a 3-second triage context slice.
 */
export function compactTriageSnippet(body: string | null | undefined, maxChars = MAX_SUMMARY_CHARS): string | null {
  if (!body) return null;
  const cleaned = withoutMessageReferenceTokens(body)
    .replace(/```[\s\S]*?```/g, " [code] ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_~>]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function timestampMs(value: string | null | undefined) {
  if (!value) return 0;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Builds the ordered triage deck:
 * 1. Open decisions (agents are actively blocked on the owner)
 * 2. Tasks in review (agents say work is ready for sign-off)
 * 3. Stalled tasks (no progress in 3+ days)
 */
export function deriveTriageItems(input: {
  needsYou: NeedsYou;
  agents: readonly Agent[];
  messages?: readonly Message[];
  threadActivities?: readonly ThreadActivity[];
  artifacts?: readonly Artifact[];
  completingTaskIds?: ReadonlySet<string>;
}): TriageItem[] {
  const {
    needsYou,
    agents,
    messages = [],
    threadActivities = [],
    artifacts = [],
    completingTaskIds,
  } = input;

  const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
  const threadActivityByRoot = new Map(threadActivities.map((activity) => [activity.thread_root_id, activity]));

  // Index latest meaningful agent/owner message and artifact count per thread root.
  const latestMessageByRoot = new Map<string, Message>();
  const rootMessageById = new Map<string, Message>();
  for (const message of messages) {
    if (!message.thread_root_id) {
      rootMessageById.set(message.id, message);
      continue;
    }
    if (message.sender_role === "system") continue;
    if (!message.body.trim()) continue;
    const prev = latestMessageByRoot.get(message.thread_root_id);
    if (!prev || timestampMs(message.created_at) >= timestampMs(prev.created_at)) {
      latestMessageByRoot.set(message.thread_root_id, message);
    }
  }

  const artifactCountByRoot = new Map<string, number>();
  for (const artifact of artifacts) {
    const key = artifact.thread_root_id ?? artifact.message_id;
    if (!key) continue;
    artifactCountByRoot.set(key, (artifactCountByRoot.get(key) ?? 0) + 1);
  }

  const items: TriageItem[] = [];

  for (const decision of needsYou.decisions) {
    const rootId = decision.thread_root_id ?? decision.message_id;
    items.push({
      kind: "decision",
      id: `decision:${decision.id}`,
      decision,
      channelName: decision.channel_name,
      requester: decision.requester_agent_id ? agentsById.get(decision.requester_agent_id) ?? null : null,
      replyCount: threadActivityByRoot.get(rootId)?.reply_count ?? 0,
      createdAt: decision.created_at,
    });
  }

  const pushTask = (kind: "review" | "stalled", entry: NeedsYouTask) => {
    if (completingTaskIds?.has(entry.task.id)) return;
    const rootId = entry.task.message_id;
    const latestReply = latestMessageByRoot.get(rootId) ?? null;
    const rootMsg = rootMessageById.get(rootId) ?? null;
    const summarySource = latestReply ?? rootMsg;
    // Avoid repeating the task title verbatim when the root message is identical.
    const snippet = compactTriageSnippet(summarySource?.body);
    const normalizedTitle = entry.task.title.trim().toLowerCase();
    const latestSummary = snippet && snippet.trim().toLowerCase() !== normalizedTitle ? snippet : null;
    const replyCount = threadActivityByRoot.get(rootId)?.reply_count ?? 0;
    const artifactCount = artifactCountByRoot.get(rootId) ?? 0;
    items.push({
      kind,
      id: `task:${entry.task.id}`,
      item: entry,
      assignee: entry.task.assignee_id ? agentsById.get(entry.task.assignee_id) ?? null : null,
      latestSummary,
      latestAuthor: latestSummary && summarySource ? summarySource.sender_name : null,
      replyCount,
      artifactCount,
      createdAt: entry.lastActivityAt,
    });
  };

  for (const review of needsYou.reviews) pushTask("review", review);
  for (const stalled of needsYou.stalled) pushTask("stalled", stalled);

  return items;
}

/** Moves deferred items to the tail of the deck in defer order without dropping them. */
export function orderTriageItems(items: readonly TriageItem[], deferredIds: readonly string[]): TriageItem[] {
  if (deferredIds.length === 0) return [...items];
  const deferRank = new Map<string, number>();
  deferredIds.forEach((id, index) => deferRank.set(id, index));
  const front: TriageItem[] = [];
  const back: Array<{ item: TriageItem; rank: number }> = [];
  for (const item of items) {
    const rank = deferRank.get(item.id);
    if (rank === undefined) front.push(item);
    else back.push({ item, rank });
  }
  back.sort((left, right) => left.rank - right.rank);
  return [...front, ...back.map((entry) => entry.item)];
}

export function clampDeckIndex(index: number, length: number): number {
  if (length <= 0) return 0;
  if (index < 0) return 0;
  if (index >= length) return length - 1;
  return index;
}

export function filterTriageItems(items: readonly TriageItem[], filter: TriageFilter): TriageItem[] {
  if (filter === "all") return [...items];
  return items.filter((item) => item.kind === filter);
}

/**
 * Groups ordered triage items for the desktop queue rail while keeping visual
 * row order 1:1 with flat J/K navigation indices. Deferred items stay in a
 * dedicated tail section so pressing S visibly moves the item to the bottom.
 */
export function groupTriageItems(
  items: readonly TriageItem[],
  deferredIds: readonly string[] = [],
): TriageGroup[] {
  const deferredSet = new Set(deferredIds);
  const groups: TriageGroup[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const groupKind: TriageGroupKind = deferredSet.has(item.id) ? "deferred" : item.kind;
    const prev = groups[groups.length - 1];
    if (prev && prev.kind === groupKind) {
      prev.entries.push({ item, index });
    } else {
      groups.push({ kind: groupKind, entries: [{ item, index }] });
    }
  }
  return groups;
}

export type TriageSwipeDirection = "left" | "right";
export type TriageSwipeAction = "done" | "defer" | "prev";
export type TriageSwipeSurface = "card" | "rail";

export type TriageSwipeCapabilities = {
  left: TriageSwipeAction | null;
  right: TriageSwipeAction | null;
};

export type TriageSwipeSample = {
  x: number;
  t: number;
};

export const TRIAGE_SWIPE_LOCK_PX = 12;
export const TRIAGE_SWIPE_HORIZONTAL_RATIO = 1.25;
export const TRIAGE_SWIPE_FLING_PX_PER_MS = 0.45;
/**
 * macOS 27 touchscreen WKWebView dispatches direct finger drags as
 * `pointerType: "mouse"` while holding `mousedown` for ~40–130ms (often after
 * the first `pointermove`) to disambiguate native touch scrolling. A real mouse
 * or trackpad press dispatches `pointerdown` and `mousedown` synchronously (<2ms).
 */
export const DIRECT_TOUCH_MOUSEDOWN_DELAY_MS = 10;
const TRIAGE_SWIPE_VELOCITY_WINDOW_MS = 100;
const TRIAGE_SWIPE_KEPT_SAMPLES = 8;

export function isDelayedDirectTouchMouseDown(delayMs: number): boolean {
  return Number.isFinite(delayMs) && delayMs >= DIRECT_TOUCH_MOUSEDOWN_DELAY_MS;
}

/**
 * Determines which horizontal touch actions are available for a triage item.
 * Tasks can always be swiped right to Approve & Done (even as the final item)
 * and swiped left to Defer when another item follows; decisions swipe left to
 * Defer and right to step back on the focus card without auto-submitting an option.
 */
export function deriveTriageSwipeCapabilities(
  item: Pick<TriageItem, "kind">,
  itemCount: number,
  surface: TriageSwipeSurface,
): TriageSwipeCapabilities {
  const canNavigate = itemCount > 1;
  const left: TriageSwipeAction | null = canNavigate ? "defer" : null;
  if (item.kind !== "decision") {
    return { left, right: "done" };
  }
  return {
    left,
    right: surface === "card" && canNavigate ? "prev" : null,
  };
}

export function triageSwipeThreshold(surfaceWidth: number, surface: TriageSwipeSurface): number {
  if (surface === "rail") {
    if (!Number.isFinite(surfaceWidth) || surfaceWidth <= 0) return 72;
    return Math.min(84, Math.max(64, Math.round(surfaceWidth * 0.28)));
  }
  if (!Number.isFinite(surfaceWidth) || surfaceWidth <= 0) return 76;
  return Math.min(112, Math.max(76, Math.round(surfaceWidth * 0.18)));
}

export function triageSwipeMaxTravel(surfaceWidth: number, surface: TriageSwipeSurface): number {
  if (surface === "rail") {
    if (!Number.isFinite(surfaceWidth) || surfaceWidth <= 0) return 104;
    return Math.min(120, Math.max(92, Math.round(surfaceWidth * 0.42)));
  }
  if (!Number.isFinite(surfaceWidth) || surfaceWidth <= 0) return 140;
  return Math.min(200, Math.max(140, Math.round(surfaceWidth * 0.34)));
}

/**
 * Maps raw horizontal touch travel to rendered displacement. Supported directions
 * track 1:1 up to `maxTravel` with a soft overdrag tail; unsupported directions
 * rubber-band gently so the card feels tactile without implying an action.
 */
export function triageSwipeDisplacement(
  rawDx: number,
  capabilities: TriageSwipeCapabilities,
  maxTravel: number,
): { offset: number; direction: TriageSwipeDirection | null; action: TriageSwipeAction | null } {
  if (!Number.isFinite(rawDx) || rawDx === 0) {
    return { offset: 0, direction: null, action: null };
  }
  const direction: TriageSwipeDirection = rawDx > 0 ? "right" : "left";
  const action = capabilities[direction];
  const sign = rawDx > 0 ? 1 : -1;
  const abs = Math.abs(rawDx);
  if (!action) {
    const damped = Math.min(26, Math.pow(abs, 0.72) * 1.35);
    return { offset: sign * Math.round(damped * 10) / 10, direction, action: null };
  }
  if (abs <= maxTravel) {
    return { offset: rawDx, direction, action };
  }
  const tail = Math.min(24, (abs - maxTravel) * 0.28);
  return { offset: sign * Math.round((maxTravel + tail) * 10) / 10, direction, action };
}

export function addTriageSwipeSample(samples: TriageSwipeSample[], sample: TriageSwipeSample) {
  samples.push(sample);
  if (samples.length > TRIAGE_SWIPE_KEPT_SAMPLES) {
    samples.splice(0, samples.length - TRIAGE_SWIPE_KEPT_SAMPLES);
  }
}

/** Signed horizontal release velocity in px/ms over the last 100ms (positive = right). */
export function triageSwipeReleaseVelocity(samples: readonly TriageSwipeSample[], now: number): number {
  const recent = samples.filter((sample) => now - sample.t <= TRIAGE_SWIPE_VELOCITY_WINDOW_MS);
  if (recent.length < 2) return 0;
  const first = recent[0];
  const last = recent[recent.length - 1];
  return last.t > first.t ? (last.x - first.x) / (last.t - first.t) : 0;
}

export function resolveTriageSwipeRelease(input: {
  dx: number;
  velocity: number;
  threshold: number;
  capabilities: TriageSwipeCapabilities;
  surface: TriageSwipeSurface;
}): { action: TriageSwipeAction; direction: TriageSwipeDirection } | null {
  const { dx, velocity, threshold, capabilities, surface } = input;
  if (!Number.isFinite(dx) || dx === 0) return null;
  const direction: TriageSwipeDirection = dx > 0 ? "right" : "left";
  const action = capabilities[direction];
  if (!action) return null;
  const dirSign = direction === "right" ? 1 : -1;
  // A brisk flick back toward center cancels even if the finger passed threshold.
  if (velocity * dirSign <= -TRIAGE_SWIPE_FLING_PX_PER_MS) return null;
  const absDx = Math.abs(dx);
  const minFlickDistance = surface === "rail" ? 32 : 36;
  if (absDx >= threshold || (absDx >= minFlickDistance && velocity * dirSign >= TRIAGE_SWIPE_FLING_PX_PER_MS)) {
    return { action, direction };
  }
  return null;
}
