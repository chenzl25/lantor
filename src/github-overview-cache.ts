// Shared in-memory cache + pointer-down prefetch for channel GitHub overviews
// (PRs and issues), paired with phone Home Screen resume persistence and
// synchronous seeding of `github-inbox-details`.
import { apiInvoke } from "./apiClient";
import { seedGithubInboxDetails } from "./github-inbox-details";
import type { GithubChannelOverview } from "./types";

const overviews = new Map<string, GithubChannelOverview>();
const loadedAt = new Map<string, number>();
const inflightLoads = new Map<string, Promise<GithubChannelOverview>>();
const listeners = new Set<() => void>();
/** A pointer-down prefetch or live load within this window is reused on tab mount. */
export const OVERVIEW_PREFETCH_FRESH_MS = 5_000;

function emitChange() {
  listeners.forEach((listener) => listener());
}

export function subscribeGithubOverviewCache(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getCachedGithubOverview(channelId: string): GithubChannelOverview | null {
  return overviews.get(channelId) ?? null;
}

export function cacheGithubOverview(
  channelId: string,
  overview: GithubChannelOverview,
  options?: { fromResumeCopy?: boolean },
): GithubChannelOverview {
  overviews.set(channelId, overview);
  if (!options?.fromResumeCopy) {
    loadedAt.set(channelId, Date.now());
  }
  if (overview.details?.length) {
    seedGithubInboxDetails(overview.details, { fromResumeCopy: options?.fromResumeCopy });
  }
  if (!options?.fromResumeCopy) emitChange();
  return overview;
}

export function invalidateCachedGithubOverview(channelId: string) {
  overviews.delete(channelId);
  loadedAt.delete(channelId);
  inflightLoads.delete(channelId);
}

/**
 * Loads one channel's cached GitHub overview from the backend, deduplicating
 * concurrent requests and reusing a live prefetch completed moments earlier.
 */
export function loadGithubOverviewDeduped(
  channelId: string,
  options?: { reuseFreshMs?: number },
): Promise<GithubChannelOverview> {
  const freshWindow = options?.reuseFreshMs ?? 0;
  if (freshWindow > 0) {
    const cached = overviews.get(channelId);
    const cachedAt = loadedAt.get(channelId);
    if (cached && cachedAt !== undefined && Date.now() - cachedAt < freshWindow) {
      return Promise.resolve(cached);
    }
  }
  const existing = inflightLoads.get(channelId);
  if (existing) return existing;
  const request = apiInvoke("load_github_review_queue", { channelId })
    .then((overview) => cacheGithubOverview(channelId, overview))
    .finally(() => {
      if (inflightLoads.get(channelId) === request) {
        inflightLoads.delete(channelId);
      }
    });
  inflightLoads.set(channelId, request);
  return request;
}

/** Starts loading a channel's GitHub overview on tab press before click/mount. */
export function prefetchGithubOverview(channelId: string) {
  if (!channelId || inflightLoads.has(channelId)) return;
  const cachedAt = loadedAt.get(channelId);
  if (cachedAt !== undefined && Date.now() - cachedAt < OVERVIEW_PREFETCH_FRESH_MS) return;
  void loadGithubOverviewDeduped(channelId).catch(() => {});
}

/**
 * Recent channel GitHub overviews for the phone Home Screen resume copy.
 * Strips inline `details` because `ResumeSnapshot.githubDetails` stores the
 * deduplicated detail table once.
 */
export function snapshotGithubOverviews(
  channelIds: ReadonlySet<string>,
): [string, GithubChannelOverview][] {
  const result: [string, GithubChannelOverview][] = [];
  for (const [channelId, overview] of overviews.entries()) {
    if (!channelIds.has(channelId) || !overview.binding) continue;
    const { details: _details, ...withoutDetails } = overview;
    result.push([channelId, withoutDetails]);
  }
  return result;
}

/** Hydrates cached channel overviews from the phone resume snapshot without overwriting live entries. */
export function restoreGithubOverviews(
  entries: readonly [string, GithubChannelOverview][] | undefined | null,
) {
  if (!entries || entries.length === 0) return;
  for (const [channelId, overview] of entries) {
    if (overviews.has(channelId)) continue;
    cacheGithubOverview(channelId, overview, { fromResumeCopy: true });
  }
}

/** Clears cached channel overviews in memory (for example on session expiry or sign-out). */
export function clearGithubOverviewCache() {
  overviews.clear();
  loadedAt.clear();
  inflightLoads.clear();
}
