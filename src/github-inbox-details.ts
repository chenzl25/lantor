// On-demand rich metadata for GitHub notification rows and channel PR/issue
// cards: author profile and repository PR count, review approvals / change
// requests, reactions, and latest comment or activity.
//
// Hydrated synchronously from server-inlined SQLite cache (`GithubInbox.details`,
// `GithubChannelOverview.details`) and the phone Home Screen resume snapshot,
// with viewport-prioritized, concurrency-bounded stale-while-revalidate fetches
// for missing or stale entries.
import { type RefObject, useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { apiInvoke } from "./apiClient";
import type {
  GithubActorSummary,
  GithubDiffBreakdown,
  GithubInboxDetail,
  GithubInboxDetailLookup,
  GithubInboxItem,
  GithubPullRequest,
} from "./types";

type LookupEntry = {
  detail: GithubInboxDetail | null;
  checkedAt: number;
  checkedUpdatedAtMs: number;
  pending: boolean;
  revalidating: boolean;
  fromResumeCopy: boolean;
  touchedAt: number;
};

type QueuedLookup = {
  nameWithOwner: string;
  number: number;
  updatedAt: string;
  updatedAtMs: number;
  unread: boolean;
  priority: number;
  order: number;
};

const LOOKUP_DELAY_MS = 30;
const LOOKUP_BATCH_SIZE = 20;
const LOOKUP_RECHECK_MS = 10 * 60_000;
const MAX_CONCURRENT_BATCHES = 1;
const REVALIDATE_FALLBACK_MS = 4_000;
const MAX_REVALIDATE_FALLBACKS = 1;
const VIEWPORT_PREFETCH_MARGIN_PX = 360;
const RESUME_DETAIL_LIMIT = 120;

const lookups = new Map<string, LookupEntry>();
const listeners = new Set<() => void>();
let detailsVersion = 0;
let queued = new Map<string, QueuedLookup>();
const revalidatingItems = new Map<string, { item: QueuedLookup; fallbacks: number }>();
let queueSequence = 0;
let lookupTimer: ReturnType<typeof setTimeout> | null = null;
let revalidateTimer: ReturnType<typeof setTimeout> | null = null;
let inFlightBatches = 0;
let lookupErrorShown = false;

// Shared IntersectionObserver so large lists fetch viewport rows first without
// firing half a dozen concurrent requests on open.
let viewportObserver: IntersectionObserver | null = null;
const observedElements = new Map<Element, () => void>();

function ensureViewportObserver(): IntersectionObserver | null {
  if (typeof IntersectionObserver === "undefined") return null;
  if (!viewportObserver) {
    viewportObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const callback = observedElements.get(entry.target);
          observedElements.delete(entry.target);
          viewportObserver?.unobserve(entry.target);
          callback?.();
        }
      },
      { rootMargin: `${VIEWPORT_PREFETCH_MARGIN_PX}px 0px` },
    );
  }
  return viewportObserver;
}

function isNearViewport(element: Element): boolean {
  if (typeof window === "undefined") return true;
  const rect = element.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return false;
  return rect.bottom >= -VIEWPORT_PREFETCH_MARGIN_PX
    && rect.top <= window.innerHeight + VIEWPORT_PREFETCH_MARGIN_PX;
}

export function githubInboxDetailKey(repository: string, number: number) {
  return `${repository.toLowerCase()}#${number}`;
}

export function subscribeGithubInboxDetails(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function emitChange() {
  detailsVersion += 1;
  listeners.forEach((listener) => listener());
}

export function getGithubInboxDetailsVersion(): number {
  return detailsVersion;
}

export function getGithubInboxDetail(key: string): GithubInboxDetail | null {
  return lookups.get(key)?.detail ?? null;
}

function isGithubInboxDetailLoading(key: string): boolean {
  const entry = lookups.get(key);
  return Boolean(entry && !entry.detail && (entry.pending || entry.revalidating));
}

function parseTimeMs(value: string | undefined): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

function stripStaleFlag(detail: GithubInboxDetail): GithubInboxDetail {
  if (!detail.stale) return detail;
  const { stale: _stale, ...clean } = detail;
  return clean;
}

function actorsEqual(left: readonly GithubActorSummary[], right: readonly GithubActorSummary[]) {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i].login !== right[i].login || left[i].avatar_url !== right[i].avatar_url) return false;
  }
  return true;
}

function stringArraysEqual(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
) {
  const a = left ?? [];
  const b = right ?? [];
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function diffBreakdownsEqual(
  left: GithubDiffBreakdown | null | undefined,
  right: GithubDiffBreakdown | null | undefined,
) {
  if (!left || !right) return !left === !right;
  return left.files === right.files
    && left.test_files === right.test_files
    && left.test_additions === right.test_additions
    && left.test_deletions === right.test_deletions
    && left.generated_files === right.generated_files
    && left.generated_additions === right.generated_additions
    && left.generated_deletions === right.generated_deletions;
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
    || (left.author_org ?? "") !== (right.author_org ?? "")
    || (left.author_org_source ?? "") !== (right.author_org_source ?? "")
    || (left.author_org_avatar_url ?? "") !== (right.author_org_avatar_url ?? "")
    || !stringArraysEqual(left.author_orgs, right.author_orgs)
    || left.author_pr_count !== right.author_pr_count
    || left.author_merged_pr_count !== right.author_merged_pr_count
    || (left.additions ?? null) !== (right.additions ?? null)
    || (left.deletions ?? null) !== (right.deletions ?? null)
    || (left.changed_files ?? null) !== (right.changed_files ?? null)
    || !diffBreakdownsEqual(left.diff_breakdown, right.diff_breakdown)
    || (left.head_sha ?? "") !== (right.head_sha ?? "")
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

export type SeedGithubInboxDetailsOptions = {
  /** True when hydrating from the phone Home Screen resume copy before live bootstrap. */
  fromResumeCopy?: boolean;
  now?: number;
};

/**
 * Populates the in-memory detail store synchronously from server-inlined SQLite
 * caches or the phone Home Screen resume snapshot.
 */
export function seedGithubInboxDetails(
  details: readonly GithubInboxDetail[] | undefined | null,
  options?: SeedGithubInboxDetailsOptions,
) {
  if (!details || details.length === 0) return;
  const fromResumeCopy = Boolean(options?.fromResumeCopy);
  const now = options?.now ?? Date.now();
  let changed = false;

  for (const incoming of details) {
    const key = githubInboxDetailKey(incoming.name_with_owner, incoming.number);
    const previous = lookups.get(key);
    // Never downgrade live server data with an older phone resume snapshot.
    if (fromResumeCopy && previous && !previous.fromResumeCopy) continue;
    const clean = stripStaleFlag(incoming);
    const nextDetail = detailsEqual(previous?.detail ?? null, clean)
      ? previous?.detail ?? clean
      : clean;
    const isFreshLive = !fromResumeCopy && !incoming.stale;
    const incomingUpdatedMs = parseTimeMs(clean.updated_at);
    const nextEntry: LookupEntry = {
      detail: nextDetail,
      checkedAt: isFreshLive ? Math.max(previous?.checkedAt ?? 0, now) : 0,
      checkedUpdatedAtMs: Math.max(previous?.checkedUpdatedAtMs ?? 0, incomingUpdatedMs),
      pending: previous?.pending ?? false,
      revalidating: isFreshLive ? false : (previous?.revalidating ?? false),
      fromResumeCopy: fromResumeCopy && (!previous || previous.fromResumeCopy),
      touchedAt: now,
    };
    if (isFreshLive) revalidatingItems.delete(key);
    const visualChanged = nextEntry.detail !== (previous?.detail ?? null)
      || (previous !== undefined && !previous.detail && (previous.pending !== nextEntry.pending || previous.revalidating !== nextEntry.revalidating));
    lookups.set(key, nextEntry);
    if (visualChanged) changed = true;
  }

  if (changed) emitChange();
}

/** Most recently accessed cached details, for the phone Home Screen resume copy. */
export function snapshotGithubInboxDetails(limit = RESUME_DETAIL_LIMIT): GithubInboxDetail[] {
  const entries: { detail: GithubInboxDetail; touchedAt: number }[] = [];
  for (const entry of lookups.values()) {
    if (!entry.detail) continue;
    entries.push({ detail: stripStaleFlag(entry.detail), touchedAt: entry.touchedAt });
  }
  entries.sort((left, right) => right.touchedAt - left.touchedAt);
  return entries.slice(0, limit).map((entry) => entry.detail);
}

/** Keeps the in-memory PR head SHA aligned after a review task is created or re-anchored. */
export function updateGithubInboxDetailHeadSha(repository: string, number: number, headSha: string) {
  const trimmed = headSha.trim();
  if (!trimmed) return;
  const key = githubInboxDetailKey(repository, number);
  const entry = lookups.get(key);
  if (!entry?.detail || entry.detail.kind !== "pull" || entry.detail.head_sha === trimmed) return;
  lookups.set(key, {
    ...entry,
    detail: { ...entry.detail, head_sha: trimmed },
    touchedAt: Date.now(),
  });
  emitChange();
}

/** Clears cached details in memory (for example on session expiry or sign-out). */
export function clearGithubInboxDetails() {
  if (lookupTimer) {
    clearTimeout(lookupTimer);
    lookupTimer = null;
  }
  if (revalidateTimer) {
    clearTimeout(revalidateTimer);
    revalidateTimer = null;
  }
  const hadEntries = lookups.size > 0;
  lookups.clear();
  queued.clear();
  revalidatingItems.clear();
  inFlightBatches = 0;
  if (hadEntries) emitChange();
}

function scheduleFlush(delayMs = LOOKUP_DELAY_MS) {
  if (queued.size === 0 || lookupTimer !== null) return;
  if (inFlightBatches >= MAX_CONCURRENT_BATCHES) return;
  lookupTimer = setTimeout(flushGithubInboxDetailLookups, delayMs);
}

function scheduleRevalidateFallback() {
  if (revalidatingItems.size === 0 || revalidateTimer !== null) return;
  revalidateTimer = setTimeout(() => {
    revalidateTimer = null;
    drainRevalidatingItems(true);
  }, REVALIDATE_FALLBACK_MS);
}

function drainRevalidatingItems(isFallback: boolean) {
  if (revalidatingItems.size === 0) return;
  const toRefetch: [string, QueuedLookup][] = [];
  for (const [key, tracked] of [...revalidatingItems.entries()]) {
    if (isFallback && tracked.fallbacks >= MAX_REVALIDATE_FALLBACKS) {
      revalidatingItems.delete(key);
      const entry = lookups.get(key);
      if (entry?.revalidating) {
        lookups.set(key, { ...entry, revalidating: false });
        if (!entry.detail) emitChange();
      }
      continue;
    }
    if (isFallback) tracked.fallbacks += 1;
    else revalidatingItems.delete(key);
    toRefetch.push([key, tracked.item]);
  }
  if (toRefetch.length === 0) return;
  for (const [key, item] of toRefetch) {
    const existing = queued.get(key);
    if (!existing) {
      queued.set(key, { ...item, order: queueSequence++ });
    }
  }
  scheduleFlush(0);
}

/**
 * Called when SSE reports `github_inbox_details_updated`: immediately reads
 * freshly cached details for any entries that were revalidating in the background.
 */
export function notifyGithubInboxDetailsUpdated() {
  if (revalidateTimer) {
    clearTimeout(revalidateTimer);
    revalidateTimer = null;
  }
  drainRevalidatingItems(false);
}

export type RequestGithubInboxDetailOptions = {
  now?: number;
  visible?: boolean;
  force?: boolean;
};

export function requestGithubInboxDetail(
  item: GithubInboxDetailRequestItem,
  nowOrOptions: number | RequestGithubInboxDetailOptions = Date.now(),
) {
  if (item.number === null || (item.subject_type !== "PullRequest" && item.subject_type !== "Issue")) return;
  const options = typeof nowOrOptions === "number" ? { now: nowOrOptions } : nowOrOptions;
  const now = options.now ?? Date.now();
  const visible = options.visible ?? true;
  const force = options.force ?? false;
  const key = githubInboxDetailKey(item.repository, item.number);
  const updatedAtMs = parseTimeMs(item.updated_at);
  const entry = lookups.get(key);
  if (entry) {
    entry.touchedAt = now;
    if (entry.pending) return;
    const hasNewerActivity = updatedAtMs > 0 && updatedAtMs > entry.checkedUpdatedAtMs;
    if (
      !force
      && !entry.fromResumeCopy
      && !hasNewerActivity
      && (entry.detail?.state === "merged" || (entry.checkedAt > 0 && now - entry.checkedAt < LOOKUP_RECHECK_MS))
    ) {
      return;
    }
  }
  const priority = (visible ? 2 : 0) + (item.unread ? 1 : 0);
  const existing = queued.get(key);
  if (existing) {
    existing.unread = existing.unread || item.unread;
    existing.priority = Math.max(existing.priority, priority);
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
    priority,
    order: queueSequence++,
  });
  scheduleFlush();
}

function flushGithubInboxDetailLookups() {
  lookupTimer = null;
  if (queued.size === 0 || inFlightBatches >= MAX_CONCURRENT_BATCHES) return;
  const entries = [...queued.entries()].sort(([, left], [, right]) => {
    if (left.priority !== right.priority) return right.priority - left.priority;
    if (left.unread !== right.unread) return left.unread ? -1 : 1;
    return left.order - right.order;
  });

  const batch = entries.slice(0, LOOKUP_BATCH_SIZE);
  const remaining = entries.slice(LOOKUP_BATCH_SIZE);
  queued = new Map(remaining);

  const now = Date.now();
  let loadingChanged = false;
  for (const [key, item] of batch) {
    const previous = lookups.get(key);
    const hadDetail = Boolean(previous?.detail);
    const wasLoading = Boolean(previous && !previous.detail && (previous.pending || previous.revalidating));
    lookups.set(key, {
      detail: previous?.detail ?? null,
      checkedAt: previous?.checkedAt ?? 0,
      checkedUpdatedAtMs: Math.max(previous?.checkedUpdatedAtMs ?? 0, item.updatedAtMs),
      pending: true,
      revalidating: previous?.revalidating ?? false,
      fromResumeCopy: previous?.fromResumeCopy ?? false,
      touchedAt: now,
    });
    if (!hadDetail && !wasLoading) loadingChanged = true;
  }
  if (loadingChanged) emitChange();

  inFlightBatches += 1;
  void apiInvoke("lookup_github_inbox_details", {
    items: batch.map(([, item]) => ({
      nameWithOwner: item.nameWithOwner,
      number: item.number,
      updatedAt: item.updatedAt || undefined,
    })),
    staleWhileRevalidate: true,
  })
    .then((result) => applyGithubInboxDetailLookup(batch, result))
    .catch((error) => {
      applyGithubInboxDetailLookup(batch, {
        items: [],
        error: error instanceof Error ? error.message : String(error),
      });
    })
    .finally(() => {
      inFlightBatches = Math.max(0, inFlightBatches - 1);
      if (queued.size > 0) scheduleFlush(0);
    });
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
  const revalidating = Boolean(result?.revalidating);
  const found = new Map(
    items.map((detail) => [githubInboxDetailKey(detail.name_with_owner, detail.number), detail]),
  );
  const checkedAt = Date.now();
  let changed = false;

  for (const [key, requested] of batch) {
    const previousEntry = lookups.get(key);
    const previous = previousEntry?.detail ?? null;
    const rawIncoming = found.get(key) ?? null;
    const incoming = rawIncoming ? stripStaleFlag(rawIncoming) : null;
    const itemStillRevalidating = revalidating && (!rawIncoming || Boolean(rawIncoming.stale));
    const next = detailsEqual(previous, incoming)
      ? previous
      : incoming ?? (error || itemStillRevalidating ? previous : null);

    const wasLoading = Boolean(previousEntry && !previousEntry.detail && (previousEntry.pending || previousEntry.revalidating));
    const nextLoading = !next && itemStillRevalidating;
    if (next !== previous || wasLoading !== nextLoading) changed = true;

    const resolvedUpdatedMs = Math.max(
      previousEntry?.checkedUpdatedAtMs ?? 0,
      requested.updatedAtMs,
      parseTimeMs(next?.updated_at),
    );
    lookups.set(key, {
      detail: next,
      checkedAt: itemStillRevalidating ? 0 : checkedAt,
      checkedUpdatedAtMs: resolvedUpdatedMs,
      pending: false,
      revalidating: itemStillRevalidating,
      fromResumeCopy: false,
      touchedAt: checkedAt,
    });
    if (itemStillRevalidating) {
      const existing = revalidatingItems.get(key);
      revalidatingItems.set(key, {
        item: requested,
        fallbacks: existing?.fallbacks ?? 0,
      });
    } else {
      revalidatingItems.delete(key);
    }
  }
  if (revalidatingItems.size > 0) scheduleRevalidateFallback();
  if (changed) emitChange();
}

export type GithubInboxDetailState = {
  detail: GithubInboxDetail | null;
  loading: boolean;
};

/**
 * Subscribes a row or card to its rich GitHub metadata, requesting it on demand
 * once near the viewport (when `elementRef` is supplied).
 */
export function useGithubInboxDetailState(
  item: GithubInboxDetailRequestItem | null,
  elementRef?: RefObject<Element | null>,
): GithubInboxDetailState {
  const supported = Boolean(
    item && item.number !== null && (item.subject_type === "PullRequest" || item.subject_type === "Issue"),
  );
  const key = supported && item ? githubInboxDetailKey(item.repository, item.number!) : "";
  const getDetail = useCallback(() => (key ? getGithubInboxDetail(key) : null), [key]);
  const getLoading = useCallback(() => (key ? isGithubInboxDetailLoading(key) : false), [key]);
  const detail = useSyncExternalStore(subscribeGithubInboxDetails, getDetail, getDetail);
  const loading = useSyncExternalStore(subscribeGithubInboxDetails, getLoading, getLoading);

  const [inViewport, setInViewport] = useState(() => !elementRef);

  useEffect(() => {
    if (!supported) return;
    if (!elementRef) {
      setInViewport(true);
      return;
    }
    const element = elementRef.current;
    if (!element) return;
    if (isNearViewport(element)) {
      setInViewport(true);
      return;
    }
    const observer = ensureViewportObserver();
    if (!observer) {
      setInViewport(true);
      return;
    }
    observedElements.set(element, () => setInViewport(true));
    observer.observe(element);
    return () => {
      observedElements.delete(element);
      observer.unobserve(element);
    };
  }, [supported, elementRef, key]);

  const repository = item?.repository;
  const number = item?.number ?? null;
  const subjectType = item?.subject_type;
  const updatedAt = item?.updated_at;
  const unread = item?.unread ?? false;

  useEffect(() => {
    if (!supported || !inViewport || !repository || number === null || !subjectType || updatedAt === undefined) return;
    requestGithubInboxDetail(
      {
        repository,
        number,
        subject_type: subjectType,
        updated_at: updatedAt,
        unread,
      },
      { visible: true },
    );
  }, [supported, inViewport, repository, number, subjectType, updatedAt, unread]);

  return { detail, loading };
}

/** Subscribes a row or card to its rich GitHub metadata, requesting it on demand. */
export function useGithubInboxDetail(
  item: GithubInboxDetailRequestItem | null,
  elementRef?: RefObject<Element | null>,
): GithubInboxDetail | null {
  return useGithubInboxDetailState(item, elementRef).detail;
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

const ORG_SOURCE_LABELS: Record<string, string> = {
  company: "GitHub profile company",
  commit_email: "PR commit email domain",
  profile_email: "GitHub profile email domain",
  fork_org: "PR source organization fork",
  public_org: "Public GitHub organization",
};

export type GithubAuthorOrgKind = "company" | "academic";

export type GithubAuthorOrgBadge = {
  label: string;
  title: string;
  logoUrl: string | null;
  kind: GithubAuthorOrgKind;
};

// Verified official GitHub organization handles for high-frequency tech companies,
// AI labs, chipmakers, cloud providers, and open-source foundations. Resolved over
// GitHub's standard avatar CDN with graceful icon fallback on image load failure.
const CURATED_ORG_GITHUB_HANDLES: Readonly<Record<string, string>> = {
  // AI labs, inference & ML infra
  inferact: "Inferact",
  "inferact.ai": "Inferact",
  vllm: "vllm-project",
  "vllm-project": "vllm-project",
  sglang: "sgl-project",
  "sgl-project": "sgl-project",
  neuralmagic: "neuralmagic",
  "neural magic": "neuralmagic",
  "neuralmagic.com": "neuralmagic",
  huggingface: "huggingface",
  "hugging face": "huggingface",
  "huggingface.co": "huggingface",
  openai: "openai",
  "openai.com": "openai",
  anthropic: "anthropics",
  anthropics: "anthropics",
  "anthropic.com": "anthropics",
  xai: "xai-org",
  "x.ai": "xai-org",
  deepseek: "deepseek-ai",
  "deepseek-ai": "deepseek-ai",
  "deepseek.com": "deepseek-ai",
  mistral: "mistralai",
  "mistral ai": "mistralai",
  "mistral.ai": "mistralai",
  cohere: "cohere-ai",
  "cohere.com": "cohere-ai",
  deepmind: "google-deepmind",
  "google deepmind": "google-deepmind",
  "deepmind.com": "google-deepmind",
  anyscale: "anyscale",
  "anyscale.com": "anyscale",
  together: "togethercomputer",
  "together ai": "togethercomputer",
  "together.ai": "togethercomputer",
  fireworks: "fw-ai",
  "fireworks ai": "fw-ai",
  "fireworks.ai": "fw-ai",
  modal: "modal-labs",
  "modal.com": "modal-labs",
  coreweave: "coreweave",
  "coreweave.com": "coreweave",
  baseten: "basetenlabs",
  "baseten.co": "basetenlabs",
  bentoml: "bentoml",
  "bentoml.com": "bentoml",
  wandb: "wandb",
  "weights & biases": "wandb",
  "weights and biases": "wandb",
  "wandb.com": "wandb",
  perplexity: "perplexityai",
  "perplexity.ai": "perplexityai",
  cursor: "getcursor",
  anysphere: "getcursor",
  "cursor.com": "getcursor",
  scale: "scaleapi",
  "scale ai": "scaleapi",
  "scale.com": "scaleapi",
  moonshot: "MoonshotAI",
  moonshotai: "MoonshotAI",
  "moonshot.cn": "MoonshotAI",
  kimi: "MoonshotAI",
  "月之暗面": "MoonshotAI",
  "01.ai": "01-ai",
  "01ai": "01-ai",
  "零一万物": "01-ai",
  internlm: "internlm",
  "shanghai ai lab": "internlm",
  "上海人工智能实验室": "internlm",
  pytorch: "pytorch",
  paddlepaddle: "PaddlePaddle",
  mindspore: "mindspore-ai",

  // Major cloud, enterprise, chipmakers & systems
  redhat: "RedHatOfficial",
  "red hat": "RedHatOfficial",
  "redhat.com": "RedHatOfficial",
  google: "google",
  "google cloud": "google",
  "google research": "google",
  "google.com": "google",
  nvidia: "NVIDIA",
  "nvidia.com": "NVIDIA",
  amd: "amd",
  "advanced micro devices": "amd",
  "amd.com": "amd",
  intel: "intel",
  "intel.com": "intel",
  meta: "facebook",
  "meta ai": "facebook",
  "meta platforms": "facebook",
  facebook: "facebook",
  "meta.com": "facebook",
  "fb.com": "facebook",
  microsoft: "microsoft",
  "microsoft research": "microsoft",
  msra: "microsoft",
  "microsoft.com": "microsoft",
  aws: "aws",
  amazon: "aws",
  "amazon web services": "aws",
  "amazon.com": "aws",
  apple: "apple",
  "apple.com": "apple",
  ibm: "IBM",
  "ibm research": "IBM",
  "ibm.com": "IBM",
  oracle: "oracle",
  "oracle.com": "oracle",
  cloudflare: "cloudflare",
  "cloudflare.com": "cloudflare",
  databricks: "databricks",
  "databricks.com": "databricks",
  snowflake: "snowflakedb",
  "snowflake.com": "snowflakedb",
  canonical: "canonical",
  ubuntu: "canonical",
  "canonical.com": "canonical",
  suse: "SUSE",
  "suse.com": "SUSE",
  docker: "docker",
  "docker.com": "docker",
  hashicorp: "hashicorp",
  "hashicorp.com": "hashicorp",
  stripe: "stripe",
  "stripe.com": "stripe",
  shopify: "shopify",
  "shopify.com": "shopify",
  uber: "uber",
  "uber.com": "uber",
  airbnb: "airbnb",
  "airbnb.com": "airbnb",
  netflix: "Netflix",
  "netflix.com": "Netflix",
  linkedin: "linkedin",
  "linkedin.com": "linkedin",
  paypal: "paypal",
  "paypal.com": "paypal",
  cisco: "cisco",
  "cisco.com": "cisco",
  qualcomm: "qualcomm",
  "qualcomm.com": "qualcomm",
  arm: "ARM-software",
  "arm.com": "ARM-software",
  samsung: "samsung",
  "samsung.com": "samsung",
  tesla: "teslamotors",
  "tesla.com": "teslamotors",
  vercel: "vercel",
  "vercel.com": "vercel",
  supabase: "supabase",
  "supabase.com": "supabase",
  "supabase.io": "supabase",
  github: "github",
  "github.com": "github",
  gitlab: "gitlabhq",
  "gitlab.com": "gitlabhq",

  // Data infra & Chinese tech
  risingwave: "risingwavelabs",
  risingwavelabs: "risingwavelabs",
  "risingwave labs": "risingwavelabs",
  "risingwave-labs.com": "risingwavelabs",
  "risingwave.com": "risingwavelabs",
  pingcap: "pingcap",
  tidb: "pingcap",
  "pingcap.com": "pingcap",
  starrocks: "starrocks",
  celerdata: "starrocks",
  clickhouse: "ClickHouse",
  "clickhouse.com": "ClickHouse",
  duckdb: "duckdb",
  "duckdblabs.com": "duckdb",
  bytedance: "bytedance",
  tiktok: "bytedance",
  "bytedance.com": "bytedance",
  "tiktok.com": "bytedance",
  "字节跳动": "bytedance",
  volcengine: "volcengine",
  "volcengine.com": "volcengine",
  "火山引擎": "volcengine",
  alibaba: "alibaba",
  "alibaba cloud": "alibaba",
  aliyun: "alibaba",
  "alibaba-inc.com": "alibaba",
  "aliyun.com": "alibaba",
  "阿里": "alibaba",
  "阿里巴巴": "alibaba",
  "阿里云": "alibaba",
  qwen: "QwenLM",
  qwenlm: "QwenLM",
  "通义": "QwenLM",
  tencent: "Tencent",
  "tencent.com": "Tencent",
  "腾讯": "Tencent",
  huawei: "Huawei",
  "huawei.com": "Huawei",
  "华为": "Huawei",
  baidu: "baidu",
  "baidu.com": "baidu",
  "百度": "baidu",
  xiaomi: "XiaoMi",
  "xiaomi.com": "XiaoMi",
  "小米": "XiaoMi",
  meituan: "Meituan-Dianping",
  "meituan.com": "Meituan-Dianping",
  "美团": "Meituan-Dianping",

  // OSS foundations & ecosystems
  kubernetes: "kubernetes",
  cncf: "cncf",
  apache: "apache",
  "apache.org": "apache",
  mozilla: "mozilla",
  "mozilla.org": "mozilla",
};

const CORP_SUFFIX_PATTERN = /\b(?:inc\.?|corp\.?|corporation|ltd\.?|llc\.?|co\.?|limited|gmbh|technologies|technology|systems|software|labs|lab|group|holdings|china|usa)\b/gi;

const ACADEMIC_DOMAIN_PATTERN = /(?:^|\.)(?:edu(?:\.[a-z]{2})?|ac\.[a-z]{2})$/i;
const ACADEMIC_PHRASE_PATTERN = /(?:\buniversity\b|\buniv\.?\b|\binstitute of technology\b|\bpolytechnic\b|\bcollege\b|\bschool of\b|\bacademy of sciences\b|\bnational lab(?:oratory)?\b|\beth zurich\b|\bepfl\b|\bmit\b|\bcmu\b|\bcaltech\b|\bstanford\b|\bberkeley\b|\btsinghua\b|\bpeking\b|\bpku\b|\bfudan\b|\bsjtu\b|\bzju\b|\bustc\b|\bnju\b|\bbit\.edu\b|大学|学院|中科院|中国科学院|研究所)/i;

export function isAcademicOrganization(org: string): boolean {
  const trimmed = org.trim();
  if (!trimmed) return false;
  return ACADEMIC_DOMAIN_PATTERN.test(trimmed) || ACADEMIC_PHRASE_PATTERN.test(trimmed);
}

function lookupCuratedOrgHandle(candidate: string): string | null {
  const cleaned = candidate.trim().replace(/^@+/, "").replace(/\s+/g, " ").toLowerCase();
  if (!cleaned) return null;
  if (CURATED_ORG_GITHUB_HANDLES[cleaned]) return CURATED_ORG_GITHUB_HANDLES[cleaned];

  const compact = cleaned.replace(/[^a-z0-9\u4e00-\u9fff]+/g, "");
  if (compact && CURATED_ORG_GITHUB_HANDLES[compact]) return CURATED_ORG_GITHUB_HANDLES[compact];

  const stripped = cleaned
    .replace(CORP_SUFFIX_PATTERN, " ")
    .replace(/[,.;()[\]]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (stripped && stripped !== cleaned) {
    if (CURATED_ORG_GITHUB_HANDLES[stripped]) return CURATED_ORG_GITHUB_HANDLES[stripped];
    const strippedCompact = stripped.replace(/[^a-z0-9\u4e00-\u9fff]+/g, "");
    if (strippedCompact && CURATED_ORG_GITHUB_HANDLES[strippedCompact]) {
      return CURATED_ORG_GITHUB_HANDLES[strippedCompact];
    }
  }
  return null;
}

export function resolveGithubAuthorOrgIcon(
  org: string,
  avatarUrl?: string | null,
): { logoUrl: string | null; kind: GithubAuthorOrgKind } {
  const trimmed = org.trim();
  const kind: GithubAuthorOrgKind = isAcademicOrganization(trimmed) ? "academic" : "company";

  const verifiedAvatar = avatarUrl?.trim() ?? "";
  if (verifiedAvatar && /^https?:\/\//i.test(verifiedAvatar)) {
    return { logoUrl: verifiedAvatar, kind };
  }

  // Try full string first, then segments for role-prefixed strings like "SWE @ Google" or "Red Hat / vLLM".
  let handle = lookupCuratedOrgHandle(trimmed);
  if (!handle && /[@/|,·]|\bat\b/i.test(trimmed)) {
    const segments = trimmed.split(/(?:\s+at\s+|[@/|,·])+/i).map((part) => part.trim()).filter(Boolean);
    for (const segment of segments) {
      handle = lookupCuratedOrgHandle(segment);
      if (handle) break;
    }
  }

  return {
    logoUrl: handle ? `https://github.com/${handle}.png?size=32` : null,
    kind,
  };
}

export function githubAuthorOrgBadge(detail: GithubInboxDetail): GithubAuthorOrgBadge | null {
  const org = detail.author_org?.trim();
  if (!org) return null;
  const parts = [org];
  const sourceLabel = detail.author_org_source ? ORG_SOURCE_LABELS[detail.author_org_source] : undefined;
  if (sourceLabel) parts.push(sourceLabel);
  const publicOrgs = (detail.author_orgs ?? []).filter((entry) => entry.trim().length > 0);
  if (publicOrgs.length > 0) {
    parts.push(`GitHub orgs: ${publicOrgs.join(", ")}`);
  }
  const { logoUrl, kind } = resolveGithubAuthorOrgIcon(org, detail.author_org_avatar_url);
  return {
    label: org,
    title: parts.join(" · "),
    logoUrl,
    kind,
  };
}

export function githubAuthorOrgSearchTerms(detail: GithubInboxDetail | null): string[] {
  if (!detail) return [];
  const terms: string[] = [];
  if (detail.author_org?.trim()) terms.push(detail.author_org.trim());
  if (detail.author_orgs?.length) terms.push(...detail.author_orgs);
  return terms;
}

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

export type GithubDiffStats = {
  additions: number;
  deletions: number;
  changedFiles: number | null;
  additionsLabel: string;
  deletionsLabel: string;
  filesLabel: string | null;
  compactFilesLabel: string | null;
  /** Lines outside tests, lockfiles and generated files, when any were found. */
  code: GithubCodeDiffStats | null;
  title: string;
};

export type GithubCodeDiffStats = {
  additions: number;
  deletions: number;
  additionsLabel: string;
  deletionsLabel: string;
  /** True when GitHub listed only some of the files, so the split is partial. */
  approximate: boolean;
};

function lineSpan(additions: number, deletions: number) {
  return `+${additions.toLocaleString("en-US")} / -${deletions.toLocaleString("en-US")}`;
}

function fileCount(count: number) {
  return `${count.toLocaleString("en-US")} ${count === 1 ? "file" : "files"}`;
}

function formatDiffLineCount(count: number): string {
  const safe = Math.max(0, Math.round(count));
  if (safe >= 100_000) return `${Math.round(safe / 1000)}k`;
  if (safe >= 10_000) return `${(safe / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return safe.toLocaleString("en-US");
}

export function githubDiffStats(detail: GithubInboxDetail): GithubDiffStats | null {
  if (detail.kind !== "pull") return null;
  if (typeof detail.additions !== "number" || typeof detail.deletions !== "number") return null;
  const additions = Math.max(0, Math.round(detail.additions));
  const deletions = Math.max(0, Math.round(detail.deletions));
  const changedFiles = typeof detail.changed_files === "number"
    ? Math.max(0, Math.round(detail.changed_files))
    : null;
  const filesLabel = changedFiles === null
    ? null
    : `${changedFiles.toLocaleString("en-US")} ${changedFiles === 1 ? "file" : "files"}`;
  const compactFilesLabel = changedFiles === null ? null : `${changedFiles}f`;
  const exactAdditions = additions.toLocaleString("en-US");
  const exactDeletions = deletions.toLocaleString("en-US");
  const titleLines = [filesLabel
    ? `+${exactAdditions} / -${exactDeletions} lines across ${filesLabel}`
    : `+${exactAdditions} / -${exactDeletions} lines`];
  const breakdown = detail.diff_breakdown;
  let code: GithubCodeDiffStats | null = null;
  if (breakdown) {
    const testLines = breakdown.test_additions + breakdown.test_deletions;
    const generatedLines = breakdown.generated_additions + breakdown.generated_deletions;
    if (testLines + generatedLines > 0) {
      const codeAdditions = Math.max(
        0,
        additions - breakdown.test_additions - breakdown.generated_additions,
      );
      const codeDeletions = Math.max(
        0,
        deletions - breakdown.test_deletions - breakdown.generated_deletions,
      );
      const approximate = changedFiles !== null && breakdown.files < changedFiles;
      code = {
        additions: codeAdditions,
        deletions: codeDeletions,
        additionsLabel: `+${formatDiffLineCount(codeAdditions)}`,
        deletionsLabel: `-${formatDiffLineCount(codeDeletions)}`,
        approximate,
      };
      titleLines.push(`Code (without tests, lockfiles and generated files): ${lineSpan(codeAdditions, codeDeletions)}`);
      if (testLines > 0) {
        titleLines.push(`Tests: ${lineSpan(breakdown.test_additions, breakdown.test_deletions)} in ${fileCount(breakdown.test_files)}`);
      }
      if (generatedLines > 0) {
        titleLines.push(`Lockfiles and generated: ${lineSpan(breakdown.generated_additions, breakdown.generated_deletions)} in ${fileCount(breakdown.generated_files)}`);
      }
      if (approximate && changedFiles !== null) {
        titleLines.push(`Split from the first ${breakdown.files.toLocaleString("en-US")} of ${fileCount(changedFiles)}; the rest count as code`);
      }
    }
  }
  return {
    additions,
    deletions,
    changedFiles,
    additionsLabel: `+${formatDiffLineCount(additions)}`,
    deletionsLabel: `-${formatDiffLineCount(deletions)}`,
    filesLabel,
    compactFilesLabel,
    code,
    title: titleLines.join("\n"),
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

export type GithubInboxReviewStaleness = {
  isStale: boolean;
  anchorSha: string | null;
  headSha: string | null;
  channelId: string | null;
  label: string;
  title: string | undefined;
};

/**
 * Determines whether a PR notification has commits beyond its linked Lantor
 * review anchor, using channel PR context when loaded and falling back to
 * `item.review_anchor_sha` + `detail.head_sha` so global and channel
 * notifications detect stale reviews automatically.
 */
export function githubInboxReviewStaleness(
  item: Pick<
    GithubInboxItem,
    "subject_type" | "number" | "thread_root_id" | "channel_id" | "review_channel_id" | "review_anchor_sha"
  >,
  options: {
    detail?: Pick<GithubInboxDetail, "head_sha"> | null;
    resolvedState: string | null;
    pullContext?: Pick<
      GithubPullRequest,
      "review_is_stale" | "review_anchor_sha" | "head_sha" | "review_commits_ahead"
    > | null;
  },
): GithubInboxReviewStaleness {
  const { detail = null, resolvedState, pullContext = null } = options;
  const anchorSha = (pullContext?.review_anchor_sha || item.review_anchor_sha || "").trim() || null;
  const headSha = (pullContext?.head_sha || detail?.head_sha || "").trim() || null;
  const channelId = item.review_channel_id ?? (pullContext?.review_is_stale ? item.channel_id : null) ?? null;
  const isClosedOrMerged = resolvedState === "merged" || resolvedState === "closed";
  const isStale = Boolean(
    item.subject_type === "PullRequest"
    && item.number !== null
    && item.thread_root_id
    && !isClosedOrMerged
    && (
      pullContext?.review_is_stale
      || (Boolean(anchorSha && headSha && anchorSha !== headSha && channelId))
    ),
  );
  const commitsAhead = pullContext?.review_commits_ahead ?? null;
  const label = commitsAhead && commitsAhead > 0
    ? `+${commitsAhead} ${commitsAhead === 1 ? "commit" : "commits"}`
    : "New commits";
  const title = anchorSha && headSha
    ? `Reviewed ${anchorSha.slice(0, 7)}; current head ${headSha.slice(0, 7)}`
    : anchorSha
      ? `Reviewed ${anchorSha.slice(0, 7)}`
      : undefined;
  return { isStale, anchorSha, headSha, channelId, label, title };
}

export function resetGithubInboxDetailsForTest() {
  if (lookupTimer) {
    clearTimeout(lookupTimer);
    lookupTimer = null;
  }
  if (revalidateTimer) {
    clearTimeout(revalidateTimer);
    revalidateTimer = null;
  }
  viewportObserver?.disconnect();
  viewportObserver = null;
  observedElements.clear();
  lookups.clear();
  queued.clear();
  revalidatingItems.clear();
  listeners.clear();
  detailsVersion = 0;
  queueSequence = 0;
  inFlightBatches = 0;
  lookupErrorShown = false;
}
