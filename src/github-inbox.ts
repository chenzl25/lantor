// The owner's GitHub inbox: participating notifications across all
// repositories, synced by the backend (`github/inbox.rs`). The filters and
// their counts match github.com/notifications: each count is the number of
// unread threads for that reason.
import {
  githubAuthorOrgSearchTerms,
  githubInboxReviewStaleness,
  githubReviewBadge,
} from "./github-inbox-details";
import type {
  GithubInbox,
  GithubInboxDetail,
  GithubInboxItem,
  GithubInboxRepositoryFilterMode,
  GithubInboxRepositoryPreferences,
  GithubReferenceItem,
} from "./types";

export type GithubInboxFilter = "participating" | "review_requested" | "assign" | "mention" | "team_mention";
export type GithubInboxTypeFilter = "all" | "pull" | "issue";
export type GithubInboxResolvedState = "open" | "draft" | "merged" | "closed" | null;

export type GithubInboxSearchContext = {
  detail?: GithubInboxDetail | null;
  reference?: GithubReferenceItem | null;
  channelName?: string | null;
  repositoryAlias?: string | null;
};

export const GITHUB_INBOX_FILTERS: readonly { id: GithubInboxFilter; label: string }[] = [
  { id: "participating", label: "Participating" },
  { id: "review_requested", label: "Review requested" },
  { id: "assign", label: "Assigned" },
  { id: "mention", label: "Mentioned" },
  { id: "team_mention", label: "Team mentioned" },
];

const REASON_LABELS: Record<string, string> = {
  review_requested: "review requested",
  mention: "mention",
  team_mention: "team mention",
  assign: "assigned",
  author: "author",
  comment: "commented",
  state_change: "state change",
  ci_activity: "CI activity",
  security_alert: "security alert",
  approval_requested: "approval requested",
  invitation: "invitation",
  manual: "subscribed",
  subscribed: "subscribed",
};

export function githubInboxReasonLabel(reason: string) {
  return REASON_LABELS[reason] ?? reason.replace(/_/g, " ");
}

export function matchesGithubInboxFilter(item: GithubInboxItem, filter: GithubInboxFilter) {
  return filter === "participating" || item.reason === filter;
}

/** Threads marked read or done here whose write has not come back yet. */
export type GithubInboxPending = {
  read: ReadonlySet<string>;
  done: ReadonlySet<string>;
};

export function githubInboxItemsWithPending(items: readonly GithubInboxItem[], pending: GithubInboxPending) {
  if (pending.read.size === 0 && pending.done.size === 0) return items;
  return items
    .filter((item) => !pending.done.has(item.thread_id))
    .map((item) => (item.unread && pending.read.has(item.thread_id) ? { ...item, unread: false } : item));
}

export function githubInboxCounts(items: readonly GithubInboxItem[]) {
  const counts = Object.fromEntries(GITHUB_INBOX_FILTERS.map(({ id }) => [id, 0])) as Record<GithubInboxFilter, number>;
  for (const item of items) {
    if (!item.unread) continue;
    for (const { id } of GITHUB_INBOX_FILTERS) {
      if (matchesGithubInboxFilter(item, id)) counts[id] += 1;
    }
  }
  return counts;
}

export type GithubInboxManagedRepository = {
  repository: string;
  unread: number;
  total: number;
  visible: boolean;
  bound: boolean;
  channelName: string | null;
};

const REPO_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

export function isValidGithubRepositoryName(value: string): boolean {
  const trimmed = value.trim();
  const parts = trimmed.split("/");
  if (parts.length !== 2) return false;
  return parts.every((part) => part.length > 0 && part !== "." && part !== ".." && REPO_SEGMENT_RE.test(part));
}

function dedupeRepositories(repositories: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of repositories) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result.sort((left, right) => left.toLowerCase().localeCompare(right.toLowerCase()) || left.localeCompare(right));
}

export function githubInboxRepositoryPreferences(
  inbox: GithubInbox | undefined,
): GithubInboxRepositoryPreferences {
  return {
    repositoryFilterMode: inbox?.repository_filter_mode === "watched" ? "watched" : "all",
    hiddenRepositories: dedupeRepositories(inbox?.hidden_repositories ?? []),
    watchedRepositories: dedupeRepositories(inbox?.watched_repositories ?? []),
  };
}

export function githubInboxHasRepositoryFilter(preferences: GithubInboxRepositoryPreferences): boolean {
  return preferences.repositoryFilterMode === "watched" || preferences.hiddenRepositories.length > 0;
}

export function isGithubInboxRepositoryVisible(
  repository: string,
  preferences: GithubInboxRepositoryPreferences,
): boolean {
  const key = repository.trim().toLowerCase();
  if (preferences.repositoryFilterMode === "watched") {
    return preferences.watchedRepositories.some((entry) => entry.toLowerCase() === key);
  }
  return !preferences.hiddenRepositories.some((entry) => entry.toLowerCase() === key);
}

export function githubInboxVisibleItems(
  items: readonly GithubInboxItem[],
  preferences: GithubInboxRepositoryPreferences,
): GithubInboxItem[] {
  if (!githubInboxHasRepositoryFilter(preferences)) return [...items];
  return items.filter((item) => isGithubInboxRepositoryVisible(item.repository, preferences));
}

/** Repositories with notifications, most unread first, then by name. */
export function githubInboxRepositories(items: readonly GithubInboxItem[]) {
  const byName = new Map<string, { repository: string; unread: number; total: number }>();
  for (const item of items) {
    const entry = byName.get(item.repository) ?? { repository: item.repository, unread: 0, total: 0 };
    entry.total += 1;
    if (item.unread) entry.unread += 1;
    byName.set(item.repository, entry);
  }
  return [...byName.values()].sort((left, right) => right.unread - left.unread
    || left.repository.localeCompare(right.repository));
}

/**
 * All repositories known to the inbox manager (notifications, bound channels,
 * watched/hidden lists) in a stable order that does not jump when toggled.
 */
export function githubInboxManagedRepositories(
  items: readonly GithubInboxItem[],
  preferences: GithubInboxRepositoryPreferences,
  boundRepositories: readonly string[],
  channelNames?: ReadonlyMap<string, string>,
): GithubInboxManagedRepository[] {
  const byKey = new Map<string, GithubInboxManagedRepository>();
  const boundKeys = new Set(boundRepositories.map((repo) => repo.trim().toLowerCase()).filter(Boolean));

  const ensure = (repo: string) => {
    const trimmed = repo.trim();
    const key = trimmed.toLowerCase();
    let entry = byKey.get(key);
    if (!entry) {
      entry = {
        repository: trimmed,
        unread: 0,
        total: 0,
        visible: isGithubInboxRepositoryVisible(trimmed, preferences),
        bound: boundKeys.has(key),
        channelName: null,
      };
      byKey.set(key, entry);
    }
    return entry;
  };

  for (const repo of boundRepositories) {
    if (!repo.trim()) continue;
    const entry = ensure(repo);
    entry.bound = true;
  }
  for (const item of items) {
    const entry = ensure(item.repository);
    entry.total += 1;
    if (item.unread) entry.unread += 1;
    if (item.channel_id && !entry.channelName) {
      entry.channelName = channelNames?.get(item.channel_id) ?? null;
      entry.bound = true;
    }
  }
  for (const repo of preferences.watchedRepositories) {
    if (repo.trim()) ensure(repo);
  }
  for (const repo of preferences.hiddenRepositories) {
    if (repo.trim()) ensure(repo);
  }

  return [...byKey.values()].sort((left, right) => (
    Number(right.bound) - Number(left.bound)
    || right.unread - left.unread
    || right.total - left.total
    || left.repository.toLowerCase().localeCompare(right.repository.toLowerCase())
  ));
}

export function toggleGithubInboxRepositoryVisibility(
  preferences: GithubInboxRepositoryPreferences,
  repository: string,
): GithubInboxRepositoryPreferences {
  const trimmed = repository.trim();
  const key = trimmed.toLowerCase();
  if (preferences.repositoryFilterMode === "watched") {
    const exists = preferences.watchedRepositories.some((entry) => entry.toLowerCase() === key);
    return {
      ...preferences,
      watchedRepositories: exists
        ? preferences.watchedRepositories.filter((entry) => entry.toLowerCase() !== key)
        : dedupeRepositories([...preferences.watchedRepositories, trimmed]),
    };
  }
  const hidden = preferences.hiddenRepositories.some((entry) => entry.toLowerCase() === key);
  return {
    ...preferences,
    hiddenRepositories: hidden
      ? preferences.hiddenRepositories.filter((entry) => entry.toLowerCase() !== key)
      : dedupeRepositories([...preferences.hiddenRepositories, trimmed]),
  };
}

export function setGithubInboxRepositoryFilterMode(
  preferences: GithubInboxRepositoryPreferences,
  mode: GithubInboxRepositoryFilterMode,
  fallbackWatchedRepositories: readonly string[],
): GithubInboxRepositoryPreferences {
  if (mode === preferences.repositoryFilterMode) return preferences;
  if (mode === "watched" && preferences.watchedRepositories.length === 0) {
    return {
      ...preferences,
      repositoryFilterMode: "watched",
      watchedRepositories: dedupeRepositories(fallbackWatchedRepositories),
    };
  }
  return {
    ...preferences,
    repositoryFilterMode: mode,
  };
}

export function watchBoundGithubRepositories(
  preferences: GithubInboxRepositoryPreferences,
  boundRepositories: readonly string[],
): GithubInboxRepositoryPreferences {
  return {
    ...preferences,
    repositoryFilterMode: "watched",
    watchedRepositories: dedupeRepositories(boundRepositories),
  };
}

export function resetGithubInboxRepositoryPreferences(
  preferences: GithubInboxRepositoryPreferences,
): GithubInboxRepositoryPreferences {
  return {
    ...preferences,
    repositoryFilterMode: "all",
    hiddenRepositories: [],
  };
}

/** The sidebar badge: unread participating threads in visible repositories, once the inbox is on. */
export function githubInboxUnreadCount(inbox: GithubInbox | undefined) {
  if (!inbox?.enabled) return 0;
  const preferences = githubInboxRepositoryPreferences(inbox);
  return inbox.items.reduce(
    (count, item) => count + (item.unread && isGithubInboxRepositoryVisible(item.repository, preferences) ? 1 : 0),
    0,
  );
}

/** Pull request and issue threads of one repository: a bound channel's notifications. */
export function githubInboxWorkItems(items: readonly GithubInboxItem[], repository: string) {
  const name = repository.toLowerCase();
  return items.filter((item) => item.repository.toLowerCase() === name && item.number !== null
    && (item.subject_type === "PullRequest" || item.subject_type === "Issue"));
}

export function githubNotificationKey(subjectType: string, number: number) {
  return `${subjectType}:${number}`;
}

/** The newest thread about each pull request and issue. */
export function githubNotificationsByResource(items: readonly GithubInboxItem[]) {
  const byResource = new Map<string, GithubInboxItem>();
  for (const item of items) {
    if (item.number === null) continue;
    const key = githubNotificationKey(item.subject_type, item.number);
    const current = byResource.get(key);
    if (!current || item.updated_at > current.updated_at) byResource.set(key, item);
  }
  return byResource;
}

/** Resolves a notification thread's open/draft/merged/closed state from cached metadata. */
export function githubInboxItemState(
  item: GithubInboxItem,
  context?: GithubInboxSearchContext,
): GithubInboxResolvedState {
  if (item.subject_type !== "PullRequest" && item.subject_type !== "Issue") return null;
  const state = (context?.detail?.state || context?.reference?.state || "").toLowerCase();
  const isDraft = context?.detail?.is_draft ?? context?.reference?.is_draft ?? false;
  if (state === "merged") return "merged";
  if (state === "closed") return "closed";
  if (state === "open") return item.subject_type === "PullRequest" && isDraft ? "draft" : "open";
  return null;
}

export function isGithubInboxItemClosed(
  item: GithubInboxItem,
  context?: GithubInboxSearchContext,
): boolean {
  const state = githubInboxItemState(item, context);
  return state === "merged" || state === "closed";
}

export function matchesGithubInboxTypeFilter(
  item: GithubInboxItem,
  typeFilter: GithubInboxTypeFilter,
): boolean {
  if (typeFilter === "all") return true;
  if (typeFilter === "pull") return item.subject_type === "PullRequest";
  return item.subject_type === "Issue";
}

type SearchToken =
  | { kind: "qualifier"; key: string; value: string; negated: boolean }
  | { kind: "mention"; value: string; negated: boolean }
  | { kind: "reference"; prefix: string; number: string; negated: boolean }
  | { kind: "text"; value: string; negated: boolean };

const KNOWN_QUALIFIERS = new Set(["is", "state", "type", "repo", "author", "org", "reason", "review", "channel"]);
const REFERENCE_TOKEN = /^([A-Za-z0-9][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_.-]+)?)?#([0-9]+)$/;

function tokenizeQuery(query: string): { raw: string; quoted: boolean }[] {
  const tokens: { raw: string; quoted: boolean }[] = [];
  let index = 0;
  const length = query.length;
  while (index < length) {
    while (index < length && /\s/.test(query[index])) index += 1;
    if (index >= length) break;
    let raw = "";
    let quoted = false;
    if (query[index] === '"') {
      quoted = true;
      index += 1;
      while (index < length && query[index] !== '"') {
        raw += query[index];
        index += 1;
      }
      if (index < length && query[index] === '"') index += 1;
    } else {
      while (index < length && !/\s/.test(query[index])) {
        if (query[index] === '"') {
          quoted = true;
          index += 1;
          while (index < length && query[index] !== '"') {
            raw += query[index];
            index += 1;
          }
          if (index < length && query[index] === '"') index += 1;
        } else {
          raw += query[index];
          index += 1;
        }
      }
    }
    const trimmed = raw.trim();
    if (trimmed) tokens.push({ raw: trimmed, quoted });
  }
  return tokens;
}

export function parseGithubInboxSearchQuery(query: string): SearchToken[] {
  const result: SearchToken[] = [];
  for (const { raw, quoted } of tokenizeQuery(query)) {
    let body = raw;
    let negated = false;
    if (!quoted && body.startsWith("-") && body.length > 1) {
      negated = true;
      body = body.slice(1);
    }
    const lower = body.toLocaleLowerCase();
    if (!quoted) {
      const colonIndex = body.indexOf(":");
      if (colonIndex > 0) {
        const key = body.slice(0, colonIndex).toLocaleLowerCase();
        const value = body.slice(colonIndex + 1).trim().toLocaleLowerCase();
        if (KNOWN_QUALIFIERS.has(key) && value) {
          result.push({ kind: "qualifier", key, value, negated });
          continue;
        }
      }
      if (body.startsWith("@") && body.length > 1) {
        result.push({ kind: "mention", value: lower.slice(1), negated });
        continue;
      }
      const refMatch = body.match(REFERENCE_TOKEN);
      if (refMatch) {
        result.push({
          kind: "reference",
          prefix: (refMatch[1] ?? "").toLocaleLowerCase(),
          number: refMatch[2],
          negated,
        });
        continue;
      }
    }
    if (lower) result.push({ kind: "text", value: lower, negated });
  }
  return result;
}

const SUBJECT_TYPE_TERMS: Record<string, string> = {
  PullRequest: "pr pull pull request",
  Issue: "issue",
  Discussion: "discussion",
  Release: "release",
  Commit: "commit",
  RepositoryAdvisory: "advisory security",
  RepositoryVulnerabilityAlert: "advisory security vulnerability",
};

function participantLogins(detail: GithubInboxDetail | null | undefined): string[] {
  if (!detail) return [];
  const logins: string[] = [];
  if (detail.author_login) logins.push(detail.author_login);
  for (const actor of detail.approvers) if (actor.login) logins.push(actor.login);
  for (const actor of detail.changes_requested_by) if (actor.login) logins.push(actor.login);
  if (detail.last_comment_author) logins.push(detail.last_comment_author);
  if (detail.last_activity_author) logins.push(detail.last_activity_author);
  return logins;
}

function matchesQualifier(
  item: GithubInboxItem,
  key: string,
  value: string,
  context: GithubInboxSearchContext | undefined,
  state: GithubInboxResolvedState,
  reviewTone: string | null,
): boolean {
  const detail = context?.detail ?? null;
  if (key === "is" || key === "state" || key === "type") {
    switch (value) {
      case "unread": return item.unread;
      case "read": return !item.unread;
      case "open": return state === "open" || state === "draft";
      case "draft": return state === "draft";
      case "merged": return state === "merged";
      case "closed": return state === "closed" || state === "merged";
      case "pr":
      case "pull":
      case "pullrequest":
      case "pull_request": return item.subject_type === "PullRequest";
      case "issue": return item.subject_type === "Issue";
      case "linked":
      case "thread": return Boolean(item.thread_root_id);
      case "stale":
      case "rereview":
        return githubInboxReviewStaleness(item, { detail, resolvedState: state }).isStale;
      default: return false;
    }
  }
  if (key === "repo") {
    const repo = item.repository.toLocaleLowerCase();
    const alias = (context?.repositoryAlias ?? "").toLocaleLowerCase();
    return repo.includes(value) || (Boolean(alias) && alias.includes(value));
  }
  if (key === "author") {
    const needle = value.replace(/^@/, "");
    return Boolean(detail?.author_login && detail.author_login.toLocaleLowerCase().includes(needle));
  }
  if (key === "org") {
    return githubAuthorOrgSearchTerms(detail).some((term) => term.toLocaleLowerCase().includes(value));
  }
  if (key === "reason") {
    const reason = item.reason.toLocaleLowerCase();
    const label = githubInboxReasonLabel(item.reason).toLocaleLowerCase();
    return reason.includes(value) || label.includes(value);
  }
  if (key === "review") {
    if (!reviewTone) return false;
    if (value === "approved") return reviewTone === "approved";
    if (value === "changes" || value === "changes_requested" || value === "requested") return reviewTone === "changes";
    if (value === "pending" || value === "needs_review" || value === "review_required" || value === "needed") {
      return reviewTone === "pending";
    }
    return reviewTone.includes(value);
  }
  if (key === "channel") {
    const needle = value.replace(/^#/, "");
    return Boolean(context?.channelName && context.channelName.toLocaleLowerCase().includes(needle));
  }
  return false;
}

/**
 * Matches a GitHub notification against a free-text + qualifier search query.
 * Supports multi-word AND matching, quoted phrases, `-` negation, `@login`,
 * `#123` / `alias#123`, and qualifiers (`is:`, `repo:`, `author:`, `org:`,
 * `reason:`, `review:`, `channel:`).
 */
export function matchesGithubInboxSearch(
  item: GithubInboxItem,
  query: string,
  context?: GithubInboxSearchContext,
): boolean {
  const tokens = parseGithubInboxSearchQuery(query);
  if (tokens.length === 0) return true;

  const detail = context?.detail ?? null;
  const state = githubInboxItemState(item, context);
  const review = detail ? githubReviewBadge(detail) : null;
  const logins = participantLogins(detail);
  const orgTerms = githubAuthorOrgSearchTerms(detail);
  const repoLower = item.repository.toLocaleLowerCase();
  const aliasLower = (context?.repositoryAlias ?? "").toLocaleLowerCase();
  const numberText = item.number !== null ? String(item.number) : "";

  let haystack: string | null = null;
  const getHaystack = () => {
    if (haystack !== null) return haystack;
    const parts: string[] = [
      item.title,
      item.repository,
      item.reason,
      githubInboxReasonLabel(item.reason),
      item.subject_type,
      SUBJECT_TYPE_TERMS[item.subject_type] ?? "",
    ];
    if (aliasLower) parts.push(aliasLower);
    if (numberText) {
      parts.push(numberText, `#${numberText}`, `${item.repository}#${numberText}`);
      if (aliasLower) parts.push(`${aliasLower}#${numberText}`);
    }
    if (context?.channelName) parts.push(context.channelName, `#${context.channelName}`);
    if (state) parts.push(state);
    if (review) parts.push(review.label, review.tone);
    for (const login of logins) parts.push(login, `@${login}`);
    parts.push(...orgTerms);
    haystack = parts.join(" ").toLocaleLowerCase();
    return haystack;
  };

  for (const token of tokens) {
    let matched = false;
    if (token.kind === "qualifier") {
      matched = matchesQualifier(item, token.key, token.value, context, state, review?.tone ?? null);
    } else if (token.kind === "mention") {
      matched = logins.some((login) => login.toLocaleLowerCase().includes(token.value));
    } else if (token.kind === "reference") {
      if (numberText && numberText.startsWith(token.number)) {
        matched = !token.prefix
          || repoLower.includes(token.prefix)
          || (Boolean(aliasLower) && aliasLower.includes(token.prefix));
      }
    } else {
      matched = getHaystack().includes(token.value);
    }
    if (token.negated ? matched : !matched) return false;
  }
  return true;
}

/** Positive plain-text terms to highlight inside a notification's title. */
export function githubInboxSearchHighlightTerms(query: string): string[] {
  const terms: string[] = [];
  const seen = new Set<string>();
  for (const token of parseGithubInboxSearchQuery(query)) {
    if (token.kind !== "text" || token.negated) continue;
    if (!seen.has(token.value)) {
      seen.add(token.value);
      terms.push(token.value);
    }
  }
  return terms;
}

/** Multi-token AND search over arbitrary field strings (used by channel PR/issue lists). */
export function matchesGithubSearchTokens(fields: readonly (string | null | undefined)[], query: string): boolean {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return true;
  const haystack = fields.filter(Boolean).join(" ").toLocaleLowerCase();
  for (const { raw, quoted } of tokens) {
    let body = raw;
    let negated = false;
    if (!quoted && body.startsWith("-") && body.length > 1) {
      negated = true;
      body = body.slice(1);
    }
    const needle = body.toLocaleLowerCase();
    if (!needle) continue;
    const matched = haystack.includes(needle)
      || (!quoted && needle.startsWith("@") && needle.length > 1 && haystack.includes(needle.slice(1)));
    if (negated ? matched : !matched) return false;
  }
  return true;
}

/** Fallback GitHub web search URL for queries with no local notification match. */
export function githubExternalSearchUrl(query: string, repository?: string): string {
  const tokens = tokenizeQuery(query);
  const kept: string[] = [];
  let hasRepoQualifier = false;
  for (const { raw, quoted } of tokens) {
    if (!quoted) {
      const stripped = raw.startsWith("-") ? raw.slice(1) : raw;
      const lower = stripped.toLocaleLowerCase();
      if (lower.startsWith("repo:")) hasRepoQualifier = true;
      if (
        lower === "is:unread"
        || lower === "is:read"
        || lower === "is:linked"
        || lower === "is:thread"
        || lower.startsWith("channel:")
        || lower.startsWith("reason:")
      ) {
        continue;
      }
    }
    kept.push(quoted ? `"${raw}"` : raw);
  }
  if (repository && !hasRepoQualifier) {
    kept.unshift(`repo:${repository}`);
  }
  const encoded = encodeURIComponent(kept.join(" ").trim());
  return encoded
    ? `https://github.com/search?q=${encoded}&type=issues`
    : "https://github.com/notifications";
}
