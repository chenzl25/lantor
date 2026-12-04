// On-demand rich metadata for GitHub notification rows: author profile and
// repository PR count, review approvals / change requests, reactions, and
// latest comment or activity. Batched per visible rows (unread prioritized) and
// cached in memory + SQLite on the backend (`github/inbox_details.rs`).
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { apiInvoke } from "./apiClient";
import type {
  GithubActorSummary,
  GithubInboxDetail,
  GithubInboxDetailLookup,
  GithubInboxItem,
} from "./types";

type LookupEntry = {
  detail: GithubInboxDetail | null;
  checkedAt: number;
  checkedUpdatedAtMs: number;
  pending: boolean;
};

type QueuedLookup = {
  nameWithOwner: string;
  number: number;
  updatedAt: string;
  updatedAtMs: number;
  unread: boolean;
  order: number;
};

const LOOKUP_DELAY_MS = 50;
const LOOKUP_BATCH_SIZE = 20;
const LOOKUP_RECHECK_MS = 10 * 60_000;

const lookups = new Map<string, LookupEntry>();
const listeners = new Set<() => void>();
let queued = new Map<string, QueuedLookup>();
let queueSequence = 0;
let lookupTimer: ReturnType<typeof setTimeout> | null = null;
let lookupErrorShown = false;

export function githubInboxDetailKey(repository: string, number: number) {
  return `${repository.toLowerCase()}#${number}`;
}

export function subscribeGithubInboxDetails(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getGithubInboxDetail(key: string): GithubInboxDetail | null {
  return lookups.get(key)?.detail ?? null;
}

function parseTimeMs(value: string | undefined): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

function actorsEqual(left: readonly GithubActorSummary[], right: readonly GithubActorSummary[]) {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i].login !== right[i].login || left[i].avatar_url !== right[i].avatar_url) return false;
  }
  return true;
}

function detailsEqual(left: GithubInboxDetail | null, right: GithubInboxDetail | null) {
  if (left === right) return true;
  if (!left || !right) return false;
  if (
    left.state !== right.state
    || left.is_draft !== right.is_draft
    || left.author_login !== right.author_login
    || left.author_avatar_url !== right.author_avatar_url
    || left.author_association !== right.author_association
    || left.author_pr_count !== right.author_pr_count
    || left.author_merged_pr_count !== right.author_merged_pr_count
    || left.review_decision !== right.review_decision
    || left.comments_count !== right.comments_count
    || left.reviews_count !== right.reviews_count
    || left.last_comment_at !== right.last_comment_at
    || left.last_comment_author !== right.last_comment_author
    || left.last_activity_kind !== right.last_activity_kind
    || left.last_activity_at !== right.last_activity_at
    || left.last_activity_author !== right.last_activity_author
    || left.updated_at !== right.updated_at
  ) {
    return false;
  }
  if (!actorsEqual(left.approvers, right.approvers)) return false;
  if (!actorsEqual(left.changes_requested_by, right.changes_requested_by)) return false;
  if (left.reactions.length !== right.reactions.length) return false;
  for (let i = 0; i < left.reactions.length; i += 1) {
    if (
      left.reactions[i].content !== right.reactions[i].content
      || left.reactions[i].count !== right.reactions[i].count
    ) {
      return false;
    }
  }
  return true;
}

export type GithubInboxDetailRequestItem = Pick<
  GithubInboxItem,
  "repository" | "number" | "subject_type" | "updated_at" | "unread"
>;

export function requestGithubInboxDetail(item: GithubInboxDetailRequestItem, now = Date.now()) {
  if (item.number === null || (item.subject_type !== "PullRequest" && item.subject_type !== "Issue")) return;
  const key = githubInboxDetailKey(item.repository, item.number);
  const updatedAtMs = parseTimeMs(item.updated_at);
  const entry = lookups.get(key);
  if (entry) {
    if (entry.pending) return;
    const hasNewerActivity = updatedAtMs > 0 && updatedAtMs > entry.checkedUpdatedAtMs;
    if (!hasNewerActivity && (entry.detail?.state === "merged" || now - entry.checkedAt < LOOKUP_RECHECK_MS)) {
      return;
    }
  }
  const existing = queued.get(key);
  if (existing) {
    existing.unread = existing.unread || item.unread;
    if (updatedAtMs > existing.updatedAtMs) {
      existing.updatedAt = item.updated_at;
      existing.updatedAtMs = updatedAtMs;
    }
    return;
  }
  queued.set(key, {
    nameWithOwner: item.repository,
    number: item.number,
    updatedAt: item.updated_at,
    updatedAtMs,
    unread: item.unread,
    order: queueSequence++,
  });
  lookupTimer ??= setTimeout(flushGithubInboxDetailLookups, LOOKUP_DELAY_MS);
}

function flushGithubInboxDetailLookups() {
  lookupTimer = null;
  if (queued.size === 0) return;
  const entries = [...queued.entries()].sort(([, left], [, right]) => {
    if (left.unread !== right.unread) return left.unread ? -1 : 1;
    return left.order - right.order;
  });
  queued = new Map();

  for (let start = 0; start < entries.length; start += LOOKUP_BATCH_SIZE) {
    const batch = entries.slice(start, start + LOOKUP_BATCH_SIZE);
    for (const [key, item] of batch) {
      const previous = lookups.get(key);
      lookups.set(key, {
        detail: previous?.detail ?? null,
        checkedAt: previous?.checkedAt ?? 0,
        checkedUpdatedAtMs: Math.max(previous?.checkedUpdatedAtMs ?? 0, item.updatedAtMs),
        pending: true,
      });
    }
    void apiInvoke("lookup_github_inbox_details", {
      items: batch.map(([, item]) => ({
        nameWithOwner: item.nameWithOwner,
        number: item.number,
        updatedAt: item.updatedAt || undefined,
      })),
    })
      .then((result) => applyGithubInboxDetailLookup(batch, result))
      .catch((error) => {
        applyGithubInboxDetailLookup(batch, {
          items: [],
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }
}

function applyGithubInboxDetailLookup(
  batch: [string, QueuedLookup][],
  result: Partial<GithubInboxDetailLookup> | null | undefined,
) {
  const error = result?.error ?? null;
  if (error && !lookupErrorShown) {
    lookupErrorShown = true;
    console.warn("GitHub inbox detail lookup incomplete:", error);
  }
  const items = Array.isArray(result?.items) ? result.items : [];
  const found = new Map(
    items.map((detail) => [githubInboxDetailKey(detail.name_with_owner, detail.number), detail]),
  );
  const checkedAt = Date.now();
  let changed = false;
  for (const [key, requested] of batch) {
    const previousEntry = lookups.get(key);
    const previous = previousEntry?.detail ?? null;
    const incoming = found.get(key) ?? null;
    const next = detailsEqual(previous, incoming)
      ? previous
      : incoming ?? (error ? previous : null);
    if (next !== previous) changed = true;
    const resolvedUpdatedMs = Math.max(
      previousEntry?.checkedUpdatedAtMs ?? 0,
      requested.updatedAtMs,
      parseTimeMs(next?.updated_at),
    );
    lookups.set(key, {
      detail: next,
      checkedAt,
      checkedUpdatedAtMs: resolvedUpdatedMs,
      pending: false,
    });
  }
  if (changed) listeners.forEach((listener) => listener());
}

/** Subscribes a row or card to its rich GitHub metadata, requesting it on demand. */
export function useGithubInboxDetail(item: GithubInboxDetailRequestItem | null): GithubInboxDetail | null {
  const supported = Boolean(
    item && item.number !== null && (item.subject_type === "PullRequest" || item.subject_type === "Issue"),
  );
  const key = supported && item ? githubInboxDetailKey(item.repository, item.number!) : "";
  const getSnapshot = useCallback(() => (key ? getGithubInboxDetail(key) : null), [key]);
  const detail = useSyncExternalStore(subscribeGithubInboxDetails, getSnapshot, getSnapshot);

  const repository = item?.repository;
  const number = item?.number ?? null;
  const subjectType = item?.subject_type;
  const updatedAt = item?.updated_at;
  const unread = item?.unread ?? false;

  useEffect(() => {
    if (!supported || !repository || number === null || !subjectType || updatedAt === undefined) return;
    requestGithubInboxDetail({
      repository,
      number,
      subject_type: subjectType,
      updated_at: updatedAt,
      unread,
    });
  }, [supported, repository, number, subjectType, updatedAt, unread]);

  return detail;
}

const REACTION_EMOJIS: Record<string, string> = {
  THUMBS_UP: "👍",
  THUMBS_DOWN: "👎",
  LAUGH: "😄",
  HOORAY: "🎉",
  CONFUSED: "😕",
  HEART: "❤️",
  ROCKET: "🚀",
  EYES: "👀",
};

export function githubReactionEmoji(content: string): string {
  return REACTION_EMOJIS[content] ?? content;
}

const ASSOCIATION_LABELS: Record<string, string> = {
  OWNER: "Owner",
  MEMBER: "Member",
  COLLABORATOR: "Collaborator",
  CONTRIBUTOR: "Contributor",
  FIRST_TIME_CONTRIBUTOR: "First-time contributor",
  FIRST_TIMER: "First-time contributor",
};

export type GithubAuthorPrBadge = {
  label: string;
  title: string;
  highlight: boolean;
};

export function githubAuthorPrBadge(detail: GithubInboxDetail): GithubAuthorPrBadge | null {
  if (detail.author_pr_count === null) return null;
  const count = detail.author_pr_count;
  const isFirstPr = detail.kind === "pull"
    && (count <= 1 || detail.author_association === "FIRST_TIME_CONTRIBUTOR" || detail.author_association === "FIRST_TIMER");
  const label = isFirstPr ? "1st PR" : `${count} ${count === 1 ? "PR" : "PRs"}`;
  const parts = [`@${detail.author_login} · ${count} ${count === 1 ? "PR" : "PRs"} in ${detail.name_with_owner}`];
  if (detail.author_merged_pr_count !== null) {
    parts.push(`${detail.author_merged_pr_count} merged`);
  }
  const role = ASSOCIATION_LABELS[detail.author_association];
  if (role) parts.push(role);
  return {
    label,
    title: parts.join(" · "),
    highlight: isFirstPr,
  };
}

export type GithubReviewBadge = {
  tone: "approved" | "changes" | "pending";
  label: string;
  title: string;
  actors: GithubActorSummary[];
};

export function githubReviewBadge(detail: GithubInboxDetail): GithubReviewBadge | null {
  if (detail.kind !== "pull") return null;
  if (detail.changes_requested_by.length > 0 || detail.review_decision === "CHANGES_REQUESTED") {
    const count = detail.changes_requested_by.length;
    const names = detail.changes_requested_by.map((actor) => `@${actor.login}`).join(", ");
    return {
      tone: "changes",
      label: count > 1 ? `${count} changes requested` : "Changes requested",
      title: names ? `Changes requested by ${names}` : "Changes requested",
      actors: detail.changes_requested_by,
    };
  }
  if (detail.approvers.length > 0 || detail.review_decision === "APPROVED") {
    const count = detail.approvers.length;
    const names = detail.approvers.map((actor) => `@${actor.login}`).join(", ");
    return {
      tone: "approved",
      label: count > 0 ? `${count} approved` : "Approved",
      title: names ? `Approved by ${names}` : "Approved",
      actors: detail.approvers,
    };
  }
  if (detail.state === "open" && !detail.is_draft) {
    return {
      tone: "pending",
      label: "Needs review",
      title: "No approvals yet",
      actors: [],
    };
  }
  return null;
}

const ACTIVITY_LABELS: Record<string, string> = {
  commented: "commented",
  approved: "approved",
  changes_requested: "requested changes",
  reviewed: "reviewed",
  pushed: "pushed",
  merged: "merged",
  closed: "closed",
  review_requested: "requested review",
  ready: "marked ready",
};

export function githubActivityVerb(kind: string): string {
  return ACTIVITY_LABELS[kind] ?? kind.replace(/_/g, " ");
}

export type GithubDiscussionSummary = {
  totalDiscussions: number;
  lastCommentAt: string | null;
  lastCommentAuthor: string;
  latestNonCommentActivity: { kind: string; verb: string; at: string; author: string } | null;
};

export function githubDiscussionSummary(detail: GithubInboxDetail): GithubDiscussionSummary {
  const totalDiscussions = detail.comments_count + detail.reviews_count;
  const lastCommentAt = detail.last_comment_at || null;
  const lastCommentMs = parseTimeMs(detail.last_comment_at);
  const lastActivityMs = parseTimeMs(detail.last_activity_at);

  let latestNonCommentActivity: GithubDiscussionSummary["latestNonCommentActivity"] = null;
  if (detail.last_activity_at && detail.last_activity_kind) {
    const isCommentKind = detail.last_activity_kind === "commented" || detail.last_activity_kind === "reviewed";
    if (!lastCommentAt || (!isCommentKind && lastActivityMs > lastCommentMs)) {
      latestNonCommentActivity = {
        kind: detail.last_activity_kind,
        verb: githubActivityVerb(detail.last_activity_kind),
        at: detail.last_activity_at,
        author: detail.last_activity_author,
      };
    }
  }

  return {
    totalDiscussions,
    lastCommentAt,
    lastCommentAuthor: detail.last_comment_author,
    latestNonCommentActivity,
  };
}

export function resetGithubInboxDetailsForTest() {
  if (lookupTimer) {
    clearTimeout(lookupTimer);
    lookupTimer = null;
  }
  lookups.clear();
  queued.clear();
  listeners.clear();
  queueSequence = 0;
  lookupErrorShown = false;
}
