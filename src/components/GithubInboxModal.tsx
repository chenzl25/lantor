import {
  AtSign,
  ExternalLink,
  Eye,
  EyeOff,
  Github,
  LoaderCircle,
  type LucideIcon,
  MailOpen,
  MessagesSquare,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  SlidersHorizontal,
  UserCheck,
  Users,
  X,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { shouldDismissOnEscape } from "../escape-dismiss";
import {
  GITHUB_INBOX_FILTERS,
  type GithubInboxFilter,
  type GithubInboxSearchContext,
  type GithubInboxTypeFilter,
  githubExternalSearchUrl,
  githubInboxCounts,
  githubInboxHasRepositoryFilter,
  githubInboxManagedRepositories,
  githubInboxRepositories,
  githubInboxRepositoryPreferences,
  githubInboxSearchHighlightTerms,
  githubInboxVisibleItems,
  isGithubInboxItemClosed,
  isGithubInboxRepositoryVisible,
  isValidGithubRepositoryName,
  matchesGithubInboxFilter,
  matchesGithubInboxSearch,
  matchesGithubInboxTypeFilter,
  resetGithubInboxRepositoryPreferences,
  setGithubInboxRepositoryFilterMode,
  toggleGithubInboxRepositoryVisibility,
  watchBoundGithubRepositories,
} from "../github-inbox";
import {
  getGithubInboxDetail,
  getGithubInboxDetailsVersion,
  githubInboxDetailKey,
  subscribeGithubInboxDetails,
} from "../github-inbox-details";
import {
  getGithubReferenceIndex,
  getGithubReferenceLookupsVersion,
  githubReferenceKey,
  lookedUpGithubReference,
  subscribeGithubReferenceLookups,
  subscribeGithubReferences,
} from "../github-references";
import { useGithubInboxMarks } from "../hooks/useGithubInboxMarks";
import { useGithubInboxUnreadOnly } from "../hooks/useGithubInboxUnreadOnly";
import { useTouchPullToRefresh } from "../hooks/useTouchPullToRefresh";
import type {
  Agent,
  Channel,
  GithubInbox,
  GithubInboxItem,
  GithubInboxRepositoryPreferences,
} from "../types";
import { formatRelativeTime, formatTime } from "../ui-utils";
import { DialogHeader } from "./DialogHeader";
import { DialogSurface } from "./DialogSurface";
import {
  GithubLookupCard,
  invalidateGithubResourceLookup,
  useGithubResourceLookup,
} from "./GithubLookupCard";
import { parseGithubLookupInput } from "../github-lookup";
import { GithubInboxRow, GithubInboxTableHeader } from "./GithubInboxRow";
import { GithubReviewDialog, type GithubReviewTarget } from "./GithubReviewDialog";

/** Opening the inbox syncs it when the last sync is older than this. */
const STALE_AFTER_MS = 30_000;
const GITHUB_NOTIFICATIONS_URL = "https://github.com/notifications";
const FILTER_ICONS: Record<GithubInboxFilter, LucideIcon> = {
  participating: MessagesSquare,
  review_requested: Eye,
  assign: UserCheck,
  mention: AtSign,
  team_mention: Users,
};
const TYPE_FILTERS: readonly { id: GithubInboxTypeFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "pull", label: "PRs" },
  { id: "issue", label: "Issues" },
];

type GithubInboxModalProps = {
  open: boolean;
  desktopBack?: ReactNode;
  desktopNavigation?: ReactNode;
  mobileNavigation?: ReactNode;
  inbox: GithubInbox | undefined;
  /** Names the channels bound to a thread's repository. */
  channels: readonly Channel[];
  /** Agents that can review a pull request in a channel. */
  reviewAgents: (channelId: string) => Agent[];
  onRefresh: () => Promise<void>;
  onMarkRead: (threadId: string) => Promise<void>;
  onMarkDone: (threadId: string) => Promise<void>;
  onMarkRepositoryRead?: (repository: string) => Promise<void>;
  onUpdatePreferences?: (preferences: GithubInboxRepositoryPreferences) => Promise<void>;
  onOpenUrl: (url: string) => void;
  onOpenThread: (threadRootId: string) => void;
  /** Opens the GitHub tab of the thread's channel, at the thread. */
  onOpenChannel: (item: GithubInboxItem) => void;
  onCreateReviewTask: (
    channelId: string,
    pullNumber: number,
    agentId: string,
    focus?: string,
  ) => Promise<unknown>;
  onRereviewPullRequest: (
    channelId: string,
    pullNumber: number,
    repository: string,
  ) => Promise<unknown>;
  onClose: () => void;
};

export function GithubInboxModal({
  open,
  desktopBack,
  desktopNavigation,
  mobileNavigation,
  inbox,
  channels,
  reviewAgents,
  onRefresh,
  onMarkRead,
  onMarkDone,
  onMarkRepositoryRead,
  onUpdatePreferences,
  onOpenUrl,
  onOpenThread,
  onOpenChannel,
  onCreateReviewTask,
  onRereviewPullRequest,
  onClose,
}: GithubInboxModalProps) {
  const [filter, setFilter] = useState<GithubInboxFilter>("participating");
  const [repository, setRepository] = useState("");
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [openOnly, setOpenOnly] = useState(false);
  const [typeFilter, setTypeFilter] = useState<GithubInboxTypeFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [markingRepoRead, setMarkingRepoRead] = useState(false);
  const [rereviewingThreadId, setRereviewingThreadId] = useState<string | null>(null);
  const [manageReposOpen, setManageReposOpen] = useState(false);
  const [showHiddenRepos, setShowHiddenRepos] = useState(false);
  const [includeHiddenForSearch, setIncludeHiddenForSearch] = useState(false);
  const [customRepoInput, setCustomRepoInput] = useState("");
  const [customRepoError, setCustomRepoError] = useState<string | null>(null);
  const [pendingPreferences, setPendingPreferences] = useState<GithubInboxRepositoryPreferences | null>(null);
  const [review, setReview] = useState<{ channelId: string; target: GithubReviewTarget } | null>(null);
  const refreshingRef = useRef(false);
  const preferenceSaveSeqRef = useRef(0);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const references = useSyncExternalStore(subscribeGithubReferences, getGithubReferenceIndex, getGithubReferenceIndex);
  const needsMetadata = Boolean(searchQuery.trim() || openOnly);
  const getDetailVersion = useCallback(
    () => (needsMetadata ? getGithubInboxDetailsVersion() : 0),
    [needsMetadata],
  );
  const detailVersion = useSyncExternalStore(subscribeGithubInboxDetails, getDetailVersion, () => 0);
  const getLookupVersion = useCallback(
    () => (needsMetadata ? getGithubReferenceLookupsVersion() : 0),
    [needsMetadata],
  );
  const lookupVersion = useSyncExternalStore(subscribeGithubReferenceLookups, getLookupVersion, () => 0);
  const { items, mark, actionError, setActionError } = useGithubInboxMarks(inbox?.items ?? [], onMarkRead, onMarkDone);
  const channelNames = useMemo(() => new Map(channels.map((channel) => [channel.id, channel.name])), [channels]);
  const savedPreferences = useMemo(() => githubInboxRepositoryPreferences(inbox), [inbox]);
  const preferences = pendingPreferences ?? savedPreferences;
  const hasRepositoryFilter = githubInboxHasRepositoryFilter(preferences);
  const boundRepositories = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const repo of inbox?.bound_repositories ?? []) {
      const trimmed = repo.trim();
      const key = trimmed.toLowerCase();
      if (!trimmed || seen.has(key)) continue;
      seen.add(key);
      list.push(trimmed);
    }
    for (const item of items) {
      if (!item.channel_id) continue;
      const key = item.repository.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      list.push(item.repository);
    }
    return list;
  }, [inbox?.bound_repositories, items]);
  const allRepositories = useMemo(() => githubInboxRepositories(items), [items]);
  const visibleRepositories = useMemo(
    () => allRepositories.filter((entry) => isGithubInboxRepositoryVisible(entry.repository, preferences)),
    [allRepositories, preferences],
  );
  const hiddenRepositories = useMemo(
    () => allRepositories.filter((entry) => !isGithubInboxRepositoryVisible(entry.repository, preferences)),
    [allRepositories, preferences],
  );
  const managedRepositories = useMemo(
    () => githubInboxManagedRepositories(items, preferences, boundRepositories, channelNames),
    [boundRepositories, channelNames, items, preferences],
  );
  const visibleScopedItems = useMemo(() => githubInboxVisibleItems(items, preferences), [items, preferences]);
  const hiddenItemsCount = items.length - visibleScopedItems.length;
  const trimmedQuery = searchQuery.trim();
  const selectedRepoIsHidden = Boolean(repository && !isGithubInboxRepositoryVisible(repository, preferences));
  const repositoryItems = useMemo(() => {
    if (repository) return items.filter((item) => item.repository === repository);
    if (trimmedQuery && includeHiddenForSearch) return items;
    return visibleScopedItems;
  }, [includeHiddenForSearch, items, repository, trimmedQuery, visibleScopedItems]);
  const counts = useMemo(() => githubInboxCounts(repositoryItems), [repositoryItems]);
  const reasonItems = useMemo(
    () => repositoryItems.filter((item) => matchesGithubInboxFilter(item, filter)),
    [repositoryItems, filter],
  );
  // Newest first, as GitHub lists them; read threads keep their place while Unread only is on.
  const unreadScopedItems = useGithubInboxUnreadOnly(reasonItems, unreadOnly, open);

  const contextForItem = useCallback((item: GithubInboxItem): GithubInboxSearchContext => {
    const hasLink = item.number !== null && (item.subject_type === "PullRequest" || item.subject_type === "Issue");
    const detail = hasLink ? getGithubInboxDetail(githubInboxDetailKey(item.repository, item.number!)) : null;
    const refKey = hasLink ? githubReferenceKey({ nameWithOwner: item.repository, number: item.number! }) : "";
    const reference = refKey ? (references.items.get(refKey) ?? lookedUpGithubReference(refKey)) : null;
    const channelName = item.channel_id && hasLink ? channelNames.get(item.channel_id) ?? null : null;
    const repositoryAlias = references.repositories.get(item.repository.toLowerCase())?.shortName ?? null;
    return { detail, reference, channelName, repositoryAlias };
  }, [channelNames, references]);

  const visibleItems = useMemo(() => {
    void detailVersion;
    void lookupVersion;
    if (!trimmedQuery && !openOnly && typeFilter === "all") return unreadScopedItems;
    return unreadScopedItems.filter((item) => {
      if (!matchesGithubInboxTypeFilter(item, typeFilter)) return false;
      const context = contextForItem(item);
      if (openOnly && isGithubInboxItemClosed(item, context)) return false;
      if (trimmedQuery && !matchesGithubInboxSearch(item, trimmedQuery, context)) return false;
      return true;
    });
  }, [contextForItem, detailVersion, lookupVersion, openOnly, trimmedQuery, typeFilter, unreadScopedItems]);

  const highlightTerms = useMemo(() => githubInboxSearchHighlightTerms(trimmedQuery), [trimmedQuery]);
  const parsedLookupTarget = useMemo(
    () =>
      parseGithubLookupInput(trimmedQuery, {
        references,
        defaultRepository: repository || null,
        boundRepositories,
      }),
    [boundRepositories, references, repository, trimmedQuery],
  );
  const lookupSuppressed = useMemo(() => {
    if (!parsedLookupTarget) return true;
    return visibleItems.some(
      (item) =>
        item.number === parsedLookupTarget.number &&
        item.repository.toLowerCase() === parsedLookupTarget.repository.toLowerCase(),
    );
  }, [parsedLookupTarget, visibleItems]);
  const resourceLookup = useGithubResourceLookup(parsedLookupTarget, {
    suppressed: lookupSuppressed,
  });
  const hasLookupCard = Boolean(
    resourceLookup.target && (resourceLookup.loading || resourceLookup.result || resourceLookup.error),
  );
  const hasTransientFilter = Boolean(
    filter !== "participating" || repository || unreadOnly || openOnly || typeFilter !== "all" || includeHiddenForSearch,
  );
  const hasSearchNarrowingScope = Boolean(
    hasTransientFilter || (!includeHiddenForSearch && hiddenItemsCount > 0),
  );
  const hasAnyActiveFilter = Boolean(trimmedQuery || hasTransientFilter);

  const unscopedMatchCount = useMemo(() => {
    void detailVersion;
    void lookupVersion;
    if (!trimmedQuery || !hasSearchNarrowingScope) return visibleItems.length;
    let count = 0;
    for (const item of items) {
      if (matchesGithubInboxSearch(item, trimmedQuery, contextForItem(item))) count += 1;
    }
    return count;
  }, [contextForItem, detailVersion, hasSearchNarrowingScope, items, lookupVersion, trimmedQuery, visibleItems.length]);

  const repoUnreadWorkCount = useMemo(() => {
    if (!repository) return 0;
    return repositoryItems.filter(
      (item) => item.unread && item.number !== null && (item.subject_type === "PullRequest" || item.subject_type === "Issue"),
    ).length;
  }, [repository, repositoryItems]);

  const refresh = useCallback(async () => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    setActionError(null);
    try {
      await onRefresh();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      refreshingRef.current = false;
      setRefreshing(false);
    }
  }, [onRefresh, setActionError]);

  const { pullPx, armed: pullArmed } = useTouchPullToRefresh({
    containerRef: scrollContainerRef,
    enabled: open && !review,
    refreshing,
    onRefresh: refresh,
  });

  async function savePreferences(next: GithubInboxRepositoryPreferences) {
    if (!onUpdatePreferences) return;
    const seq = preferenceSaveSeqRef.current + 1;
    preferenceSaveSeqRef.current = seq;
    setPendingPreferences(next);
    setActionError(null);
    setCustomRepoError(null);
    try {
      await onUpdatePreferences(next);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      if (preferenceSaveSeqRef.current === seq) {
        setPendingPreferences(null);
      }
    }
  }

  function handleToggleManagedRepository(repoName: string) {
    const next = toggleGithubInboxRepositoryVisibility(preferences, repoName);
    if (repository && repository.toLowerCase() === repoName.toLowerCase()
      && !isGithubInboxRepositoryVisible(repoName, next)) {
      setRepository("");
    }
    void savePreferences(next);
  }

  function handleSwitchFilterMode(mode: "all" | "watched") {
    const fallback = visibleRepositories.length > 0
      ? visibleRepositories.map((entry) => entry.repository)
      : boundRepositories;
    const next = setGithubInboxRepositoryFilterMode(preferences, mode, fallback);
    if (repository && !isGithubInboxRepositoryVisible(repository, next)) {
      setRepository("");
    }
    void savePreferences(next);
  }

  function handleWatchBoundChannels() {
    if (boundRepositories.length === 0) return;
    const next = watchBoundGithubRepositories(preferences, boundRepositories);
    if (repository && !isGithubInboxRepositoryVisible(repository, next)) {
      setRepository("");
    }
    void savePreferences(next);
  }

  function handleResetRepositoryPreferences() {
    void savePreferences(resetGithubInboxRepositoryPreferences(preferences));
  }

  function handleAddWatchedRepository(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = customRepoInput.trim();
    if (!trimmed) return;
    if (!isValidGithubRepositoryName(trimmed)) {
      setCustomRepoError("Use owner/repo format (for example, vllm-project/vllm).");
      return;
    }
    setCustomRepoInput("");
    setCustomRepoError(null);
    const alreadyWatched = preferences.watchedRepositories.some(
      (entry) => entry.toLowerCase() === trimmed.toLowerCase(),
    );
    const nextWatched = alreadyWatched
      ? preferences.watchedRepositories
      : [...preferences.watchedRepositories, trimmed];
    void savePreferences({
      ...preferences,
      repositoryFilterMode: "watched",
      watchedRepositories: nextWatched,
    });
  }

  async function markSelectedRepositoryRead() {
    if (!repository || !onMarkRepositoryRead || markingRepoRead || repoUnreadWorkCount === 0) return;
    setMarkingRepoRead(true);
    setActionError(null);
    try {
      await onMarkRepositoryRead(repository);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setMarkingRepoRead(false);
    }
  }

  const openItem = useCallback((item: GithubInboxItem) => {
    onOpenUrl(item.url);
    if (item.unread) void mark(item, "read");
  }, [mark, onOpenUrl]);

  const scrollRowIntoView = useCallback((threadId: string) => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const rows = container.querySelectorAll<HTMLElement>(".github-inbox-row[data-thread-id]");
    for (const row of rows) {
      if (row.dataset.threadId === threadId) {
        row.scrollIntoView({ block: "nearest" });
        break;
      }
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    const syncedAt = inbox?.synced_at ? new Date(inbox.synced_at).getTime() : 0;
    if (!inbox?.enabled || !Number.isFinite(syncedAt) || Date.now() - syncedAt > STALE_AFTER_MS) {
      void refresh();
    }
    // Only when the panel opens; the backend keeps it current while it stays open.
  }, [open]);

  useEffect(() => {
    if (repository && !allRepositories.some((entry) => entry.repository === repository)) setRepository("");
  }, [allRepositories, repository]);

  useEffect(() => {
    if (!trimmedQuery && includeHiddenForSearch) setIncludeHiddenForSearch(false);
  }, [includeHiddenForSearch, trimmedQuery]);

  useEffect(() => {
    if (!selectedThreadId) return;
    if (!visibleItems.some((item) => item.thread_id === selectedThreadId)) {
      setSelectedThreadId(null);
    }
  }, [selectedThreadId, visibleItems]);

  useEffect(() => {
    if (!open) {
      setSelectedThreadId(null);
      setManageReposOpen(false);
      setIncludeHiddenForSearch(false);
      setCustomRepoError(null);
    }
  }, [open]);

  useEffect(() => {
    if (!trimmedQuery && includeHiddenForSearch) {
      setIncludeHiddenForSearch(false);
    }
  }, [includeHiddenForSearch, trimmedQuery]);

  useEffect(() => {
    scrollContainerRef.current?.scrollTo({ top: 0 });
  }, [filter, includeHiddenForSearch, openOnly, repository, trimmedQuery, typeFilter, unreadOnly]);

  useEffect(() => {
    if (!open || review) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing) return;
      if (shouldDismissOnEscape(event)) {
        if (manageReposOpen) {
          event.preventDefault();
          setManageReposOpen(false);
        } else if (searchQuery.length > 0) {
          event.preventDefault();
          setSearchQuery("");
        }
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;

      const target = event.target as HTMLElement | null;
      const inEditable = Boolean(
        target && (target.matches("input, textarea, select") || target.isContentEditable),
      );
      if (inEditable) {
        if (target === searchInputRef.current && event.key === "ArrowDown" && visibleItems.length > 0) {
          event.preventDefault();
          searchInputRef.current?.blur();
          const firstId = visibleItems[0].thread_id;
          setSelectedThreadId(firstId);
          scrollRowIntoView(firstId);
        }
        return;
      }

      if (event.key === "/") {
        event.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        return;
      }

      if (visibleItems.length === 0) return;

      if (event.key === "ArrowDown" || event.key === "j") {
        event.preventDefault();
        const currentIndex = selectedThreadId
          ? visibleItems.findIndex((item) => item.thread_id === selectedThreadId)
          : -1;
        const nextIndex = currentIndex < 0 ? 0 : Math.min(visibleItems.length - 1, currentIndex + 1);
        const nextId = visibleItems[nextIndex].thread_id;
        setSelectedThreadId(nextId);
        scrollRowIntoView(nextId);
        return;
      }

      if (event.key === "ArrowUp" || event.key === "k") {
        event.preventDefault();
        const currentIndex = selectedThreadId
          ? visibleItems.findIndex((item) => item.thread_id === selectedThreadId)
          : visibleItems.length;
        const nextIndex = currentIndex <= 0 ? 0 : currentIndex - 1;
        const nextId = visibleItems[nextIndex].thread_id;
        setSelectedThreadId(nextId);
        scrollRowIntoView(nextId);
        return;
      }

      if (!selectedThreadId) return;
      const selectedIndex = visibleItems.findIndex((item) => item.thread_id === selectedThreadId);
      if (selectedIndex < 0) return;
      const selectedItem = visibleItems[selectedIndex];

      if (event.key === "Enter") {
        if (target?.closest("button, a, input, select, textarea, [role='button']")) return;
        event.preventDefault();
        openItem(selectedItem);
      } else if (event.key === "e") {
        event.preventDefault();
        const fallback = visibleItems[selectedIndex + 1]?.thread_id
          ?? visibleItems[selectedIndex - 1]?.thread_id
          ?? null;
        setSelectedThreadId(fallback);
        void mark(selectedItem, "done");
      }
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [manageReposOpen, mark, open, openItem, review, scrollRowIntoView, searchQuery.length, selectedThreadId, visibleItems]);

  if (!open) return null;

  function startReview(item: GithubInboxItem, authorLogin?: string | null, authorOrg?: string | null) {
    if (!item.channel_id || item.number === null) return;
    setReview({
      channelId: item.channel_id,
      target: {
        repository: item.repository,
        number: item.number,
        title: item.title,
        authorLogin: authorLogin ?? null,
        authorOrg: authorOrg ?? null,
      },
    });
  }

  async function rereviewItem(item: GithubInboxItem, channelId: string | null) {
    const targetChannelId = channelId ?? item.review_channel_id ?? item.channel_id;
    if (!targetChannelId || item.number === null || rereviewingThreadId !== null) return;
    setRereviewingThreadId(item.thread_id);
    setActionError(null);
    try {
      await onRereviewPullRequest(targetChannelId, item.number, item.repository);
      if (item.unread) void mark(item, "read");
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setRereviewingThreadId(null);
    }
  }

  async function rereviewLookupPull(
    targetChannelId: string,
    repo: string,
    pullNumber: number,
  ) {
    if (rereviewingThreadId !== null) return;
    setRereviewingThreadId(`lookup:${repo}#${pullNumber}`);
    setActionError(null);
    try {
      invalidateGithubResourceLookup(repo, pullNumber);
      await onRereviewPullRequest(targetChannelId, pullNumber, repo);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setRereviewingThreadId(null);
    }
  }

  function showAllSearchMatches() {
    setFilter("participating");
    setRepository("");
    setUnreadOnly(false);
    setOpenOnly(false);
    setTypeFilter("all");
    setIncludeHiddenForSearch(true);
  }

  function resetAllFilters() {
    setSearchQuery("");
    setFilter("participating");
    setRepository("");
    setUnreadOnly(false);
    setOpenOnly(false);
    setTypeFilter("all");
    setIncludeHiddenForSearch(false);
  }

  const unread = counts.participating;
  const error = actionError ?? inbox?.error ?? null;
  const syncAge = refreshing
    ? { label: "", value: "syncing…" }
    : inbox?.synced_at
      ? { label: "synced ", value: formatRelativeTime(inbox.synced_at) }
      : null;
  const subtitle = inbox?.account_login ? (
    <>
      <span>@{inbox.account_login} · {unread} unread</span>
      {syncAge && (
        <span className="github-inbox-sync-age">
          {" · "}
          {syncAge.label && <span className="github-inbox-sync-label">{syncAge.label}</span>}
          {syncAge.value}
        </span>
      )}
    </>
  ) : refreshing ? "Connecting to GitHub…" : "Your GitHub notifications";

  const extraMatchesOutsideScope = trimmedQuery && hasSearchNarrowingScope
    ? Math.max(0, unscopedMatchCount - visibleItems.length)
    : 0;
  const showRepositoriesSection = allRepositories.length > 1
    || hasRepositoryFilter
    || boundRepositories.length > 0
    || manageReposOpen;
  const countText = visibleItems.length !== reasonItems.length
    ? `${visibleItems.length} of ${reasonItems.length} ${reasonItems.length === 1 ? "notification" : "notifications"}`
    : `${visibleItems.length} ${visibleItems.length === 1 ? "notification" : "notifications"}`;

  return (
    <DialogSurface
      label="GitHub notifications"
      backdropClassName="workspace-backdrop"
      className="activity-feed-panel workspace-panel github-inbox-panel"
      onClose={onClose}
    >
      <DialogHeader
        title="GitHub"
        subtitle={subtitle}
        leading={desktopBack}
        center={desktopNavigation}
        closeLabel="Close GitHub notifications"
        onClose={onClose}
        actions={<>
          <button
            type="button"
            className="github-inbox-refresh"
            disabled={refreshing}
            title={inbox?.synced_at ? `Checked ${formatTime(inbox.synced_at)}` : "Check GitHub now"}
            aria-label="Check GitHub now"
            onClick={() => void refresh()}
          >
            <RefreshCw size={16} className={refreshing ? "spin" : undefined} />
          </button>
          <button
            type="button"
            className="github-inbox-open-github"
            title="Open notifications on GitHub"
            aria-label="Open notifications on GitHub"
            onClick={() => onOpenUrl(GITHUB_NOTIFICATIONS_URL)}
          >
            <ExternalLink size={16} />
          </button>
        </>}
      />

      <div className="github-inbox-layout">
        {/* As on github.com/notifications: filters and repositories beside the list. */}
        <aside className="github-inbox-rail">
          <h3 className="github-inbox-rail-heading">Filters</h3>
          <div
            className="github-inbox-filters"
            role="tablist"
            aria-label="Notification filters"
            aria-orientation="vertical"
          >
            {GITHUB_INBOX_FILTERS.map(({ id, label }) => {
              const Icon = FILTER_ICONS[id];
              return (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={filter === id}
                  className={filter === id ? "active" : ""}
                  onClick={() => setFilter(id)}
                >
                  <Icon size={15} aria-hidden="true" />
                  <span className="github-inbox-filter-label">{label}</span>
                  {counts[id] > 0 && <span className="github-inbox-filter-count">{counts[id]}</span>}
                </button>
              );
            })}
          </div>
          {showRepositoriesSection && (
            <>
              <div className="github-inbox-repositories-header">
                <h3 className="github-inbox-rail-heading github-inbox-repositories-heading">
                  Repositories
                  {preferences.repositoryFilterMode === "watched" && (
                    <span className="github-inbox-repositories-mode-badge">Watched</span>
                  )}
                </h3>
                {onUpdatePreferences && (
                  <button
                    type="button"
                    className={`github-inbox-manage-repos-trigger${manageReposOpen ? " active" : ""}`}
                    aria-expanded={manageReposOpen}
                    aria-label="Manage repositories"
                    onClick={() => setManageReposOpen((current) => !current)}
                  >
                    <SlidersHorizontal size={12} aria-hidden="true" />
                    {manageReposOpen ? "Done" : "Manage"}
                  </button>
                )}
              </div>
              {visibleRepositories.length > 0 && (
                <div className="github-inbox-repositories" role="group" aria-label="Repositories">
                  {visibleRepositories.map((entry) => (
                    <button
                      key={entry.repository}
                      type="button"
                      aria-pressed={repository === entry.repository}
                      className={entry.unread > 0 ? "has-unread" : undefined}
                      title={entry.unread > 0
                        ? `${entry.repository} · ${entry.unread} unread of ${entry.total}`
                        : `${entry.repository} · ${entry.total}`}
                      onClick={() => setRepository((current) => (current === entry.repository ? "" : entry.repository))}
                    >
                      {entry.unread > 0 && <span className="github-inbox-repo-unread-dot" aria-hidden="true" />}
                      <span className="github-inbox-repository-name">{entry.repository}</span>
                      <span className="github-inbox-repository-count">{entry.total}</span>
                    </button>
                  ))}
                </div>
              )}
              {hiddenRepositories.length > 0 && (
                <>
                  <button
                    type="button"
                    className="github-inbox-hidden-repos-toggle"
                    aria-expanded={showHiddenRepos}
                    onClick={() => setShowHiddenRepos((current) => !current)}
                  >
                    <EyeOff size={12} aria-hidden="true" />
                    <span>Hidden ({hiddenRepositories.length})</span>
                  </button>
                  {showHiddenRepos && (
                    <div
                      className="github-inbox-repositories github-inbox-hidden-repositories"
                      role="group"
                      aria-label="Hidden repositories"
                    >
                      {hiddenRepositories.map((entry) => (
                        <button
                          key={entry.repository}
                          type="button"
                          aria-pressed={repository === entry.repository}
                          className={`is-hidden-repo${entry.unread > 0 ? " has-unread" : ""}`}
                          title={`${entry.repository} (hidden) · ${entry.unread} unread of ${entry.total}`}
                          onClick={() => setRepository((current) => (current === entry.repository ? "" : entry.repository))}
                        >
                          <span className="github-inbox-repository-name">{entry.repository}</span>
                          <span className="github-inbox-repository-count">{entry.total}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </>
              )}
            </>
          )}
          <div className="github-inbox-shortcuts" aria-hidden="true">
            <span><kbd>/</kbd> search</span>
            <span><kbd>↑↓</kbd> move</span>
            <span><kbd>Enter</kbd> open</span>
            <span><kbd>e</kbd> done</span>
          </div>
        </aside>

        <div className="github-inbox-main">
          <div className="github-inbox-controls">
            <label className="github-inbox-search">
              <Search size={15} className="github-inbox-search-icon" aria-hidden="true" />
              <input
                ref={searchInputRef}
                type="search"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder="Search notifications or paste PR/issue URL (e.g. vllm#71360)…"
                aria-label="Search GitHub notifications"
                enterKeyHint="search"
                autoComplete="off"
                spellCheck={false}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && resourceLookup.target) {
                    event.preventDefault();
                    resourceLookup.lookupNow();
                  }
                }}
              />
              {searchQuery ? (
                <button
                  type="button"
                  className="github-inbox-search-clear"
                  aria-label="Clear search"
                  title="Clear search"
                  onClick={() => {
                    setSearchQuery("");
                    searchInputRef.current?.focus();
                  }}
                >
                  <X size={14} />
                </button>
              ) : (
                <kbd className="github-inbox-search-kbd" aria-hidden="true">/</kbd>
              )}
            </label>

            <div className="github-inbox-toolbar">
              <div className="github-inbox-toolbar-meta">
                <span className="github-inbox-count">{countText}</span>
                {hasAnyActiveFilter && (
                  <button
                    type="button"
                    className="github-inbox-reset"
                    onClick={resetAllFilters}
                  >
                    <RotateCcw size={12} aria-hidden="true" />
                    Reset
                  </button>
                )}
              </div>

              <div className="github-inbox-toolbar-actions">
                {(visibleRepositories.length > 1 || selectedRepoIsHidden) && (
                  <select
                    className="github-inbox-repository"
                    aria-label="Repository"
                    value={repository}
                    onChange={(event) => setRepository(event.target.value)}
                  >
                    <option value="">
                      {preferences.repositoryFilterMode === "watched" ? "Watched repos" : "All repos"}
                    </option>
                    {visibleRepositories.map((entry) => (
                      <option key={entry.repository} value={entry.repository}>
                        {entry.repository}{entry.unread > 0 ? ` (${entry.unread})` : ""}
                      </option>
                    ))}
                    {selectedRepoIsHidden && (
                      <option value={repository}>{repository} (hidden)</option>
                    )}
                  </select>
                )}

                {onUpdatePreferences && showRepositoriesSection && (
                  <button
                    type="button"
                    className={`github-inbox-manage-repos-mobile${manageReposOpen || hasRepositoryFilter ? " active" : ""}`}
                    aria-expanded={manageReposOpen}
                    aria-label="Manage repositories"
                    onClick={() => setManageReposOpen((current) => !current)}
                  >
                    <SlidersHorizontal size={13} aria-hidden="true" />
                    Repos{hiddenRepositories.length > 0 ? ` (${visibleRepositories.length})` : ""}
                  </button>
                )}

                <div className="github-inbox-type-filter" role="group" aria-label="Filter by type">
                  {TYPE_FILTERS.map(({ id, label }) => (
                    <button
                      key={id}
                      type="button"
                      className={typeFilter === id ? "active" : ""}
                      aria-pressed={typeFilter === id}
                      onClick={() => setTypeFilter(id)}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  className="github-inbox-open-toggle"
                  aria-pressed={openOnly}
                  onClick={() => setOpenOnly((current) => !current)}
                >
                  <span className="github-inbox-open-toggle-dot" aria-hidden="true" />
                  Open only
                </button>

                <button
                  type="button"
                  className="github-inbox-unread-toggle"
                  aria-pressed={unreadOnly}
                  onClick={() => setUnreadOnly((current) => !current)}
                >
                  <span className="github-inbox-unread-toggle-dot" aria-hidden="true" />
                  Unread only
                </button>

                {repository && onMarkRepositoryRead && repoUnreadWorkCount > 0 && (
                  <button
                    type="button"
                    className="github-inbox-repo-read-all"
                    disabled={markingRepoRead}
                    title={`Mark ${repoUnreadWorkCount} unread PR/issue threads in ${repository} read`}
                    onClick={() => void markSelectedRepositoryRead()}
                  >
                    {markingRepoRead ? <LoaderCircle className="spin" size={14} /> : <MailOpen size={14} />}
                    Mark repo read
                  </button>
                )}
              </div>
            </div>

            {manageReposOpen && onUpdatePreferences && (
              <section className="github-inbox-repo-manager" aria-label="Manage GitHub notification repositories">
                <div className="github-inbox-repo-manager-header">
                  <div className="github-inbox-repo-mode-group" role="group" aria-label="Repository filter mode">
                    <button
                      type="button"
                      className={preferences.repositoryFilterMode === "all" ? "active" : ""}
                      aria-pressed={preferences.repositoryFilterMode === "all"}
                      onClick={() => handleSwitchFilterMode("all")}
                    >
                      All repos
                    </button>
                    <button
                      type="button"
                      className={preferences.repositoryFilterMode === "watched" ? "active" : ""}
                      aria-pressed={preferences.repositoryFilterMode === "watched"}
                      onClick={() => handleSwitchFilterMode("watched")}
                    >
                      Watched only
                    </button>
                  </div>
                  <div className="github-inbox-repo-manager-actions">
                    {boundRepositories.length > 0 && (
                      <button
                        type="button"
                        className="github-inbox-repo-manager-action"
                        onClick={handleWatchBoundChannels}
                      >
                        Bound channels ({boundRepositories.length})
                      </button>
                    )}
                    {hasRepositoryFilter && (
                      <button
                        type="button"
                        className="github-inbox-repo-manager-action"
                        onClick={handleResetRepositoryPreferences}
                      >
                        Show all
                      </button>
                    )}
                    <button
                      type="button"
                      className="github-inbox-repo-manager-done"
                      onClick={() => setManageReposOpen(false)}
                    >
                      Done
                    </button>
                  </div>
                </div>
                <p className="github-inbox-repo-manager-note">
                  {preferences.repositoryFilterMode === "watched"
                    ? "Only checked repositories show here and count toward the GitHub unread badge. Remote GitHub watch settings are unchanged."
                    : "Unchecked repositories are hidden from this inbox and excluded from the GitHub unread badge. Remote GitHub watch settings are unchanged."}
                </p>
                {preferences.repositoryFilterMode === "watched" && (
                  <form className="github-inbox-repo-add-form" onSubmit={handleAddWatchedRepository}>
                    <input
                      type="text"
                      value={customRepoInput}
                      onChange={(event) => {
                        setCustomRepoInput(event.target.value);
                        if (customRepoError) setCustomRepoError(null);
                      }}
                      placeholder="Add owner/repo to watch…"
                      aria-label="Add repository to watch"
                      autoComplete="off"
                      spellCheck={false}
                    />
                    <button type="submit" disabled={!customRepoInput.trim()}>
                      <Plus size={13} aria-hidden="true" />
                      Add
                    </button>
                  </form>
                )}
                {customRepoError && (
                  <div className="github-inbox-repo-add-error" role="alert">{customRepoError}</div>
                )}
                {managedRepositories.length === 0 ? (
                  <div className="github-inbox-repo-manager-empty">
                    No repositories yet. Add an <code>owner/repo</code> above or sync notifications.
                  </div>
                ) : (
                  <div className="github-inbox-repo-checklist">
                    {managedRepositories.map((entry) => (
                      <label
                        key={entry.repository}
                        className={`github-inbox-repo-check-row${entry.visible ? "" : " is-muted"}`}
                      >
                        <input
                          type="checkbox"
                          checked={entry.visible}
                          onChange={() => handleToggleManagedRepository(entry.repository)}
                        />
                        <span className="github-inbox-repo-check-name">{entry.repository}</span>
                        {entry.channelName && (
                          <span className="github-inbox-repo-check-channel">#{entry.channelName}</span>
                        )}
                        {!entry.channelName && entry.bound && (
                          <span className="github-inbox-repo-check-channel">Bound</span>
                        )}
                        <span className="github-inbox-repo-check-count">
                          {entry.unread > 0 ? `${entry.unread} unread` : entry.total > 0 ? `${entry.total}` : "0"}
                        </span>
                      </label>
                    ))}
                  </div>
                )}
              </section>
            )}
          </div>

          <div className="github-inbox-scroll" ref={scrollContainerRef}>
            {pullPx > 0 && (
              <div
                className={`touch-pull-indicator${pullArmed ? " armed" : ""}`}
                style={{ height: pullPx }}
                aria-live="polite"
              >
                <RefreshCw size={14} className={pullArmed ? "spin" : undefined} aria-hidden="true" />
                <span>{pullArmed ? "Release to refresh" : "Pull to refresh"}</span>
              </div>
            )}
            {error && (
              <div className="github-inbox-error" role="alert">
                <span>{error}</span>
                {!actionError && inbox?.error && <small>Lantor reads notifications with the GitHub CLI; check <code>gh auth status</code>.</small>}
              </div>
            )}

            {selectedRepoIsHidden && (
              <div className="github-inbox-hidden-banner">
                <span>
                  Showing hidden repository <strong>{repository}</strong>
                </span>
                <div className="github-inbox-hidden-banner-actions">
                  {onUpdatePreferences && (
                    <button
                      type="button"
                      onClick={() => void savePreferences(toggleGithubInboxRepositoryVisibility(preferences, repository))}
                    >
                      {preferences.repositoryFilterMode === "watched" ? "Watch" : "Unhide"}
                    </button>
                  )}
                  <button type="button" onClick={() => setRepository("")}>
                    Back
                  </button>
                </div>
              </div>
            )}

            <GithubLookupCard
              state={resourceLookup}
              canReviewInChannel={(targetChannelId) => reviewAgents(targetChannelId).length > 0}
              rereviewing={
                resourceLookup.result?.pull_request != null &&
                rereviewingThreadId ===
                  `lookup:${resourceLookup.result.repository}#${resourceLookup.result.pull_request.number}`
              }
              onOpenUrl={onOpenUrl}
              onOpenThread={onOpenThread}
              onReviewPullRequest={(targetChannelId, repo, pr) => {
                setReview({
                  channelId: targetChannelId,
                  target: {
                    repository: repo,
                    number: pr.number,
                    title: pr.title,
                    authorLogin: pr.author_login,
                  },
                });
              }}
              onRereviewPullRequest={(targetChannelId, repo, pr) =>
                void rereviewLookupPull(targetChannelId, repo, pr.number)
              }
            />

            {visibleItems.length === 0 ? (
              hasLookupCard ? null : (
              <div className="search-empty github-inbox-empty">
                <Github size={34} />
                {!inbox?.enabled || (refreshing && items.length === 0) ? (
                  <>
                    <h3>{refreshing ? "Loading notifications" : "GitHub notifications"}</h3>
                    <p>Review requests, mentions and threads you take part in, from every repository.</p>
                  </>
                ) : trimmedQuery && unscopedMatchCount > 0 ? (
                  <>
                    <h3>No matches in this view</h3>
                    <p>
                      {unscopedMatchCount} matching {unscopedMatchCount === 1 ? "notification" : "notifications"} in
                      {hiddenItemsCount > 0 && !includeHiddenForSearch
                        ? " other filters or hidden repositories."
                        : " other filters or repositories."}
                    </p>
                    <div className="github-inbox-empty-actions">
                      <button
                        type="button"
                        className="empty-state-action"
                        onClick={showAllSearchMatches}
                      >
                        Show all {unscopedMatchCount} {unscopedMatchCount === 1 ? "match" : "matches"}
                      </button>
                      <button
                        type="button"
                        className="github-inbox-empty-secondary"
                        onClick={() => setSearchQuery("")}
                      >
                        Clear search
                      </button>
                    </div>
                  </>
                ) : trimmedQuery ? (
                  <>
                    <h3>No matching notifications</h3>
                    <p>Try another keyword, #number, @author, org, or repo.</p>
                    <div className="github-inbox-empty-actions">
                      <button
                        type="button"
                        className="empty-state-action"
                        onClick={() => setSearchQuery("")}
                      >
                        Clear search
                      </button>
                      <button
                        type="button"
                        className="github-inbox-empty-secondary"
                        onClick={() => onOpenUrl(githubExternalSearchUrl(trimmedQuery, repository || undefined))}
                      >
                        <ExternalLink size={14} />
                        Search on GitHub
                      </button>
                    </div>
                  </>
                ) : !repository && visibleScopedItems.length === 0 && items.length > 0 ? (
                  <>
                    <h3>
                      {preferences.repositoryFilterMode === "watched"
                        ? "No notifications in watched repositories"
                        : "All notifications are hidden"}
                    </h3>
                    <p>
                      {items.length} {items.length === 1 ? "notification is" : "notifications are"} in hidden{" "}
                      {hiddenRepositories.length === 1 ? "repository" : "repositories"}.
                    </p>
                    <div className="github-inbox-empty-actions">
                      {onUpdatePreferences && (
                        <button
                          type="button"
                          className="empty-state-action"
                          onClick={() => setManageReposOpen(true)}
                        >
                          <SlidersHorizontal size={14} />
                          Manage repositories
                        </button>
                      )}
                      {onUpdatePreferences && (
                        <button
                          type="button"
                          className="github-inbox-empty-secondary"
                          onClick={handleResetRepositoryPreferences}
                        >
                          Show all repositories
                        </button>
                      )}
                    </div>
                  </>
                ) : (
                  <>
                    <h3>Nothing here</h3>
                    <p>
                      {unreadOnly && openOnly
                        ? "No open unread notifications here."
                        : unreadOnly
                          ? "No unread notifications here."
                          : openOnly
                            ? "No open notifications here."
                            : typeFilter === "pull"
                              ? "No pull request notifications here."
                              : typeFilter === "issue"
                                ? "No issue notifications here."
                                : filter === "participating"
                                  ? "No notifications you take part in."
                                  : "No notifications for this filter."}
                    </p>
                    {hasAnyActiveFilter && (
                      <div className="github-inbox-empty-actions">
                        <button
                          type="button"
                          className="empty-state-action"
                          onClick={resetAllFilters}
                        >
                          <RotateCcw size={14} />
                          Reset filters
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>
              )
            ) : (
              <>
                <div className="github-inbox-list">
                  <GithubInboxTableHeader />
                  {visibleItems.map((item) => {
                    // The channel's GitHub tab lists pull requests and issues, not releases or advisories.
                    const listedInChannel = item.number !== null
                      && (item.subject_type === "PullRequest" || item.subject_type === "Issue");
                    const channelName = item.channel_id && listedInChannel ? channelNames.get(item.channel_id) ?? null : null;
                    const reviewable = item.subject_type === "PullRequest" && item.number !== null && channelName !== null
                      && !item.thread_root_id && reviewAgents(item.channel_id!).length > 0;
                    return (
                      <GithubInboxRow
                        key={item.thread_id}
                        item={item}
                        references={references}
                        selected={selectedThreadId === item.thread_id}
                        highlightTerms={highlightTerms}
                        channelName={channelName}
                        rereviewing={rereviewingThreadId === item.thread_id}
                        rereviewBusy={rereviewingThreadId !== null}
                        onOpen={openItem}
                        onDone={(target) => void mark(target, "done")}
                        onOpenThread={(target, threadRootId) => {
                          if (target.unread) void mark(target, "read");
                          onOpenThread(threadRootId);
                        }}
                        onOpenChannel={onOpenChannel}
                        onReview={reviewable ? startReview : undefined}
                        onRereview={(target, targetChannelId) => void rereviewItem(target, targetChannelId)}
                      />
                    );
                  })}
                </div>
                {extraMatchesOutsideScope > 0 && (
                  <div className="github-inbox-scope-hint">
                    <span>
                      {extraMatchesOutsideScope} more matching {extraMatchesOutsideScope === 1 ? "notification" : "notifications"} in other filters
                    </span>
                    <button type="button" onClick={showAllSearchMatches}>
                      Show all {unscopedMatchCount}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </div>
      {mobileNavigation}
      <GithubReviewDialog
        target={review?.target ?? null}
        agents={review ? reviewAgents(review.channelId) : []}
        onStart={(agentId, focus) => {
          invalidateGithubResourceLookup(review!.target.repository, review!.target.number);
          return onCreateReviewTask(review!.channelId, review!.target.number, agentId, focus);
        }}
        onClose={() => setReview(null)}
      />
    </DialogSurface>
  );
}
