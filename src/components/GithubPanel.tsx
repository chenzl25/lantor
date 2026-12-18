import {
  Bell,
  CircleDot,
  ExternalLink,
  GitPullRequest,
  Github,
  LoaderCircle,
  MailOpen,
  RefreshCw,
  RotateCcw,
  Search,
  Settings2,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { apiInvoke, openExternalUrl } from "../apiClient";
import {
  type GithubInboxTypeFilter,
  githubExternalSearchUrl,
  githubInboxSearchHighlightTerms,
  githubInboxWorkItems,
  githubNotificationKey,
  githubNotificationsByResource,
  isGithubInboxItemClosed,
  matchesGithubInboxSearch,
  matchesGithubInboxTypeFilter,
} from "../github-inbox";
import {
  getGithubInboxDetail,
  getGithubInboxDetailsVersion,
  githubInboxDetailKey,
  subscribeGithubInboxDetails,
  updateGithubInboxDetailHeadSha,
} from "../github-inbox-details";
import {
  githubResourceSearchHighlightTerms,
  matchesGithubIssueSearch,
  matchesGithubPullRequestSearch,
} from "../github-resource-search";
import {
  OVERVIEW_PREFETCH_FRESH_MS,
  cacheGithubOverview,
  getCachedGithubOverview,
  invalidateCachedGithubOverview,
  loadGithubOverviewDeduped,
} from "../github-overview-cache";
import { githubComparisonRequestKey, mergeGithubReviewComparisons } from "../github-review";
import { formatRelativeTime } from "../ui-utils";
import {
  derivedReferenceAlias,
  getGithubReferenceIndex,
  getGithubReferenceLookupsVersion,
  githubReferenceKey,
  loadGithubReferences,
  lookedUpGithubReference,
  setGithubReferences,
  subscribeGithubReferenceLookups,
  subscribeGithubReferences,
} from "../github-references";
import { useGithubInboxMarks } from "../hooks/useGithubInboxMarks";
import { useTouchPullToRefresh } from "../hooks/useTouchPullToRefresh";
import type {
  Agent,
  Channel,
  GithubChannelOverview,
  GithubInbox,
  GithubInboxItem,
  GithubIssue,
  GithubIssueDetail,
  GithubIssueTaskResult,
  GithubPullRequest,
  GithubReviewTaskResult,
  GithubReviewComparisons,
} from "../types";
import { GithubInboxRow } from "./GithubInboxRow";
import { GithubIssueDrawer } from "./GithubIssueDrawer";
import {
  GithubLookupCard,
  invalidateGithubResourceLookup,
  useGithubResourceLookup,
} from "./GithubLookupCard";
import { parseGithubLookupInput } from "../github-lookup";
import {
  GithubIssueTableRow,
  GithubPullTableRow,
  GithubTableHeader,
} from "./GithubResourceTable";
import { GithubReviewDialog } from "./GithubReviewDialog";
import { Modal } from "./Modal";

type GithubPanelProps = {
  channel: Channel;
  agents: Agent[];
  /** The owner's GitHub inbox; its threads in the bound repository are this tab's unread state. */
  inbox: GithubInbox | undefined;
  /** A notification thread to show, from the GitHub inbox; `nonce` repeats a request. */
  focusThread: { threadId: string; nonce: number } | null;
  /** A pull request or issue to select, from its Lantor thread; `nonce` repeats a request. */
  focusResource?: { kind: "pull" | "issue"; number: number; nonce: number } | null;
  /** Called once a requested thread or resource is shown. */
  onFocusThreadShown: () => void;
  onCreateReviewTask: (
    pullNumber: number,
    agentId: string,
    focus?: string,
  ) => Promise<GithubReviewTaskResult>;
  onCreateIssueTask: (issueNumber: number, agentId: string) => Promise<GithubIssueTaskResult>;
  onOpenThread: (threadRootId: string) => void;
  onRefreshInbox: () => Promise<void>;
  onMarkInboxRead: (threadId: string) => Promise<void>;
  onMarkInboxDone: (threadId: string) => Promise<void>;
  onMarkRepositoryRead: (repository: string) => Promise<void>;
  reviewAgentsForChannel?: (channelId: string) => Agent[];
  onCreateReviewTaskInChannel?: (
    channelId: string,
    pullNumber: number,
    agentId: string,
    focus?: string,
  ) => Promise<GithubReviewTaskResult>;
  onOpenAnyThread?: (threadRootId: string) => void;
};

/** What the panel takes from the GitHub inbox, passed through the conversation. */
export type GithubPanelInboxProps = Pick<
  GithubPanelProps,
  | "inbox"
  | "focusThread"
  | "focusResource"
  | "onFocusThreadShown"
  | "onRefreshInbox"
  | "onMarkInboxRead"
  | "onMarkInboxDone"
  | "onMarkRepositoryRead"
  | "reviewAgentsForChannel"
  | "onCreateReviewTaskInChannel"
  | "onOpenAnyThread"
>;

type GithubResource = "pulls" | "issues";
type GithubPanelView = GithubResource | "notifications";
type GithubPullRequestFilter = "review_requested" | "authored" | "linked" | "all";
type GithubIssueFilter = "related" | "assigned" | "authored" | "linked" | "open";

const GITHUB_AUTO_REFRESH_INTERVAL_MS = 60_000;
const NOTIFICATION_TYPE_FILTERS: { id: GithubInboxTypeFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "pull", label: "PRs" },
  { id: "issue", label: "Issues" },
];
const githubRefreshRequests = new Map<string, Promise<GithubChannelOverview>>();
const githubComparisonRequests = new Map<string, Promise<GithubReviewComparisons>>();

function githubQueueSyncedAt(overview: GithubChannelOverview, resource: GithubResource) {
  return resource === "pulls"
    ? overview.binding?.review_queue_synced_at
    : overview.binding?.issue_queue_synced_at;
}

function githubQueueNeedsRefresh(overview: GithubChannelOverview, resource: GithubResource) {
  const refreshedAt = githubQueueSyncedAt(overview, resource);
  if (!overview.binding || !refreshedAt) return Boolean(overview.binding);
  const refreshedAtMs = new Date(refreshedAt).getTime();
  return (
    !Number.isFinite(refreshedAtMs) ||
    Date.now() - refreshedAtMs >= GITHUB_AUTO_REFRESH_INTERVAL_MS
  );
}

function requestGithubRefresh(channelId: string, resource: GithubResource) {
  const requestKey = `${channelId}:${resource}`;
  const existing = githubRefreshRequests.get(requestKey);
  if (existing) return existing;
  const request = apiInvoke(
    resource === "pulls" ? "refresh_github_review_queue" : "refresh_github_issue_queue",
    { channelId },
  ).finally(() => {
    if (githubRefreshRequests.get(requestKey) === request) {
      githubRefreshRequests.delete(requestKey);
    }
  });
  githubRefreshRequests.set(requestKey, request);
  return request;
}

function errorMessage(error: unknown, fallback: string) {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error.trim()) return error;
  return fallback;
}

function formattedUpdate(value: string) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

function loginMatches(left: string, right: string) {
  return left.localeCompare(right, undefined, { sensitivity: "accent" }) === 0;
}

function issueRelation(issue: GithubIssue, login: string) {
  const authored = loginMatches(issue.author_login, login);
  const assigned = issue.assignee_logins.some((assignee) => loginMatches(assignee, login));
  return { authored, assigned, involved: issue.is_related && !authored && !assigned };
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export function GithubPanel({
  channel,
  agents,
  inbox,
  focusThread,
  focusResource = null,
  onFocusThreadShown,
  onCreateReviewTask,
  onCreateIssueTask,
  onOpenThread,
  onRefreshInbox,
  onMarkInboxRead,
  onMarkInboxDone,
  onMarkRepositoryRead,
  reviewAgentsForChannel,
  onCreateReviewTaskInChannel,
  onOpenAnyThread,
}: GithubPanelProps) {
  const [overview, setOverview] = useState<GithubChannelOverview | null>(
    () => getCachedGithubOverview(channel.id),
  );
  const [loading, setLoading] = useState(() => !getCachedGithubOverview(channel.id));
  const [activeResource, setActiveResource] = useState<GithubPanelView>("pulls");
  const [refreshingResource, setRefreshingResource] = useState<GithubResource | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showBindingModal, setShowBindingModal] = useState(false);
  const [repositoryDraft, setRepositoryDraft] = useState("");
  const [localPathDraft, setLocalPathDraft] = useState("");
  const [aliasDraft, setAliasDraft] = useState("");
  const [reviewLoginDraft, setReviewLoginDraft] = useState("");
  const [bindingBusy, setBindingBusy] = useState(false);
  const [bindingError, setBindingError] = useState<string | null>(null);
  const [reviewTarget, setReviewTarget] = useState<
    {
      channelId: string;
      repository: string;
      number: number;
      title: string;
      authorLogin: string | null;
      authorOrg?: string | null;
    } | null
  >(null);
  const [markingAllRead, setMarkingAllRead] = useState(false);
  const [refreshingInbox, setRefreshingInbox] = useState(false);
  const [highlightedThreadId, setHighlightedThreadId] = useState<string | null>(null);
  const pendingScrollThreadRef = useRef<string | null>(null);
  const [rereviewingPullNumber, setRereviewingPullNumber] = useState<number | null>(null);
  const [pullRequestFilter, setPullRequestFilter] =
    useState<GithubPullRequestFilter>("review_requested");
  const [pullRequestSearch, setPullRequestSearch] = useState("");
  const [issueFilter, setIssueFilter] = useState<GithubIssueFilter>("related");
  const [issueSearch, setIssueSearch] = useState("");
  const [notificationSearch, setNotificationSearch] = useState("");
  const [notificationTypeFilter, setNotificationTypeFilter] =
    useState<GithubInboxTypeFilter>("all");
  const [notificationUnreadOnly, setNotificationUnreadOnly] = useState(false);
  const [notificationOpenOnly, setNotificationOpenOnly] = useState(false);
  const [selectedRowKey, setSelectedRowKey] = useState<string | null>(null);
  const [selectedIssue, setSelectedIssue] = useState<GithubIssue | null>(null);
  const [issueDetail, setIssueDetail] = useState<GithubIssueDetail | null>(null);
  const [issueDetailLoading, setIssueDetailLoading] = useState(false);
  const [issueDetailError, setIssueDetailError] = useState<string | null>(null);
  const requestEpochRef = useRef(0);
  const detailRequestEpochRef = useRef(0);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const attentionSnapshotRef = useRef({
    channelId: channel.id,
    count: channel.github_unread_count,
    syncedAt: channel.github_review_synced_at,
    issueSyncedAt: channel.github_issue_synced_at,
  });
  const references = useSyncExternalStore(
    subscribeGithubReferences,
    getGithubReferenceIndex,
    getGithubReferenceIndex,
  );
  const boundRepository = overview?.binding?.name_with_owner ?? null;
  const hasSearchQuery = Boolean(
    pullRequestSearch.trim() || issueSearch.trim() || notificationSearch.trim() || notificationOpenOnly,
  );
  const getDetailSearchVersion = useCallback(
    () => (hasSearchQuery ? getGithubInboxDetailsVersion() : 0),
    [hasSearchQuery],
  );
  const detailSearchVersion = useSyncExternalStore(
    subscribeGithubInboxDetails,
    getDetailSearchVersion,
    () => 0,
  );
  const getLookupSearchVersion = useCallback(
    () => (notificationSearch.trim() || notificationOpenOnly ? getGithubReferenceLookupsVersion() : 0),
    [notificationOpenOnly, notificationSearch],
  );
  const lookupSearchVersion = useSyncExternalStore(
    subscribeGithubReferenceLookups,
    getLookupSearchVersion,
    () => 0,
  );
  const notificationsShown = channel.github_unread_from_inbox && Boolean(boundRepository);
  const repositoryNotifications = useMemo(
    () => (notificationsShown && boundRepository
      ? githubInboxWorkItems(inbox?.items ?? [], boundRepository)
      : []),
    [boundRepository, inbox?.items, notificationsShown],
  );
  const {
    items: notifications,
    mark: markNotification,
    actionError: notificationError,
    setActionError: setNotificationError,
  } = useGithubInboxMarks(repositoryNotifications, onMarkInboxRead, onMarkInboxDone);
  const notificationByResource = useMemo(
    () => githubNotificationsByResource(notifications),
    [notifications],
  );
  const unreadNotificationCount = notifications.filter((item) => item.unread).length;

  const enrichOverview = useCallback((next: GithubChannelOverview, requestEpoch: number) => {
    const requestKey = githubComparisonRequestKey(next);
    if (!requestKey) return;
    let request = githubComparisonRequests.get(requestKey);
    if (!request) {
      request = apiInvoke("load_github_review_comparisons", { channelId: channel.id })
        .finally(() => {
          if (githubComparisonRequests.get(requestKey) === request) {
            githubComparisonRequests.delete(requestKey);
          }
        });
      githubComparisonRequests.set(requestKey, request);
    }
    void request.then((comparisons) => {
      if (requestEpochRef.current !== requestEpoch) return;
      setOverview((current) => {
        if (!current) return current;
        const updated = mergeGithubReviewComparisons(current, comparisons);
        if (updated !== current) cacheGithubOverview(channel.id, updated);
        return updated;
      });
    }).catch(() => {
      // Counts are optional. Keep "New commits" and retry on the next load/refresh.
    });
  }, [channel.id]);

  const refreshOverview = useCallback(async (resource: GithubResource) => {
    const requestEpoch = requestEpochRef.current + 1;
    requestEpochRef.current = requestEpoch;
    setRefreshingResource(resource);
    setError(null);
    try {
      const next = await requestGithubRefresh(channel.id, resource);
      if (requestEpochRef.current !== requestEpoch) return;
      cacheGithubOverview(channel.id, next);
      setOverview(next);
      if (resource === "pulls") enrichOverview(next, requestEpoch);
    } catch (loadError) {
      if (requestEpochRef.current !== requestEpoch) return;
      setError(errorMessage(
        loadError,
        resource === "pulls"
          ? "Couldn’t update PRs"
          : "Couldn’t update issues",
      ));
    } finally {
      if (requestEpochRef.current === requestEpoch) setRefreshingResource(null);
    }
  }, [channel.id, enrichOverview]);

  const loadOverview = useCallback(async () => {
    const requestEpoch = requestEpochRef.current + 1;
    requestEpochRef.current = requestEpoch;
    const cached = getCachedGithubOverview(channel.id);
    setOverview(cached);
    setLoading(!cached);
    setRefreshingResource(null);
    setError(null);
    try {
      const next = await loadGithubOverviewDeduped(channel.id, {
        reuseFreshMs: OVERVIEW_PREFETCH_FRESH_MS,
      });
      if (requestEpochRef.current !== requestEpoch) return;
      setOverview(next);
      setLoading(false);
      if (activeResource === "notifications") {
        // The inbox keeps notifications current; queues refresh when shown.
      } else if (githubQueueNeedsRefresh(next, activeResource)) {
        void refreshOverview(activeResource);
      } else if (activeResource === "pulls") {
        enrichOverview(next, requestEpoch);
      }
    } catch (loadError) {
      if (requestEpochRef.current !== requestEpoch) return;
      if (!cached) setOverview(null);
      setError(errorMessage(loadError, "Couldn’t load PRs"));
      setLoading(false);
    }
  }, [activeResource, channel.id, enrichOverview, refreshOverview]);

  useEffect(() => {
    void loadOverview();
    return () => {
      requestEpochRef.current += 1;
    };
  }, [loadOverview]);

  useEffect(() => {
    const previous = attentionSnapshotRef.current;
    attentionSnapshotRef.current = {
      channelId: channel.id,
      count: channel.github_unread_count,
      syncedAt: channel.github_review_synced_at,
      issueSyncedAt: channel.github_issue_synced_at,
    };
    if (previous.channelId !== channel.id) return;
    const hasNewAttention = channel.github_unread_count > previous.count;
    // A queue refreshed elsewhere: by an agent, or in the background after
    // new activity in the GitHub inbox.
    const hasNewSync = Boolean(
      (channel.github_review_synced_at
        && channel.github_review_synced_at !== previous.syncedAt)
      || (channel.github_issue_synced_at
        && channel.github_issue_synced_at !== previous.issueSyncedAt),
    );
    if (!hasNewAttention && !hasNewSync) return;
    invalidateCachedGithubOverview(channel.id);
    void loadOverview();
  }, [
    channel.github_issue_synced_at,
    channel.github_review_synced_at,
    channel.github_unread_count,
    channel.id,
    loadOverview,
  ]);

  const focusThreadId = focusThread?.threadId ?? null;
  const focusNonce = focusThread?.nonce ?? 0;
  useEffect(() => {
    if (!focusThreadId) return;
    setActiveResource("notifications");
    setHighlightedThreadId(focusThreadId);
    pendingScrollThreadRef.current = focusThreadId;
    // Shown once: coming back to the tab later starts where the owner left it.
    onFocusThreadShown();
  }, [focusThreadId, focusNonce]);

  // A pull request or issue opened from its Lantor thread: its row in the
  // Pull requests or Issues view, selected once the queue lists it.
  const pendingFocusResourceRef = useRef<{ kind: "pull" | "issue"; number: number } | null>(null);
  const focusResourceKind = focusResource?.kind ?? null;
  const focusResourceNumber = focusResource?.number ?? null;
  const focusResourceNonce = focusResource?.nonce ?? 0;
  useEffect(() => {
    if (!focusResourceKind || focusResourceNumber === null) return;
    if (focusResourceKind === "pull") {
      setActiveResource("pulls");
      setPullRequestSearch("");
    } else {
      setActiveResource("issues");
      setIssueSearch("");
    }
    pendingFocusResourceRef.current = { kind: focusResourceKind, number: focusResourceNumber };
    onFocusThreadShown();
  }, [focusResourceKind, focusResourceNumber, focusResourceNonce]);

  useEffect(() => {
    if (!highlightedThreadId) return;
    const timer = window.setTimeout(() => setHighlightedThreadId(null), 2400);
    return () => window.clearTimeout(timer);
  }, [highlightedThreadId]);

  useEffect(() => {
    const threadId = pendingScrollThreadRef.current;
    if (!threadId || activeResource !== "notifications") return;
    const row = Array.from(document.querySelectorAll<HTMLElement>(".github-notification-list [data-thread-id]"))
      .find((element) => element.dataset.threadId === threadId);
    if (!row) return;
    pendingScrollThreadRef.current = null;
    row.scrollIntoView({ block: "center" });
  });

  useEffect(() => {
    if (activeResource === "notifications" && !notificationsShown && overview) {
      setActiveResource("pulls");
    }
  }, [activeResource, notificationsShown, overview]);

  function openBindingModal() {
    setRepositoryDraft(overview?.binding?.name_with_owner ?? "");
    setLocalPathDraft(overview?.binding?.local_path ?? "");
    setAliasDraft(getGithubReferenceIndex().aliasByChannel.get(channel.id) ?? "");
    setReviewLoginDraft(overview?.binding?.review_login ?? overview?.account.login ?? "");
    setBindingError(null);
    setShowBindingModal(true);
  }

  async function saveBinding() {
    const repository = repositoryDraft.trim();
    if (!repository || bindingBusy) return;
    setBindingBusy(true);
    setBindingError(null);
    try {
      await apiInvoke("bind_github_repository", {
        channelId: channel.id,
        repository,
        localPath: localPathDraft.trim() || null,
        reviewLogin: reviewLoginDraft.trim() || null,
      });
      const alias = aliasDraft.trim();
      if (alias !== (getGithubReferenceIndex().aliasByChannel.get(channel.id) ?? "")) {
        setGithubReferences(await apiInvoke("set_github_reference_alias", { channelId: channel.id, alias }));
      } else {
        void loadGithubReferences();
      }
      setShowBindingModal(false);
      invalidateCachedGithubOverview(channel.id);
      await loadOverview();
    } catch (saveError) {
      setBindingError(errorMessage(saveError, "Couldn’t connect the repo"));
    } finally {
      setBindingBusy(false);
    }
  }

  function chooseReviewAgent(pullRequest: GithubPullRequest) {
    if (!boundRepository) return;
    const detail = getGithubInboxDetail(githubInboxDetailKey(boundRepository, pullRequest.number));
    setReviewTarget({
      channelId: channel.id,
      repository: boundRepository,
      number: pullRequest.number,
      title: pullRequest.title,
      authorLogin: pullRequest.author_login,
      authorOrg: detail?.author_org || null,
    });
  }

  function focusPullLookupInput() {
    setActiveResource("pulls");
    window.requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
  }

  function agentsForTargetChannel(targetChannelId: string): Agent[] {
    if (targetChannelId === channel.id) return agents;
    return reviewAgentsForChannel ? reviewAgentsForChannel(targetChannelId) : [];
  }

  function openResolvedThread(threadRootId: string, targetChannelId: string | null) {
    if (targetChannelId && targetChannelId !== channel.id && onOpenAnyThread) {
      onOpenAnyThread(threadRootId);
      return;
    }
    onOpenThread(threadRootId);
  }

  /** The notification about a pull request or issue, if the inbox has one. */
  function notificationFor(kind: "PullRequest" | "Issue", number: number) {
    return notificationByResource.get(githubNotificationKey(kind, number)) ?? null;
  }

  function readNotification(item: GithubInboxItem | null) {
    if (item?.unread) void markNotification(item, "read");
  }

  function openNotification(item: GithubInboxItem) {
    void openGithubUrl(item.url);
    readNotification(item);
  }

  async function markAllNotificationsRead() {
    if (!boundRepository || markingAllRead) return;
    setMarkingAllRead(true);
    setNotificationError(null);
    try {
      await onMarkRepositoryRead(boundRepository);
    } catch (markError) {
      setNotificationError(errorMessage(markError, "Couldn’t mark notifications read"));
    } finally {
      setMarkingAllRead(false);
    }
  }

  async function refreshInbox() {
    if (refreshingInbox) return;
    setRefreshingInbox(true);
    setNotificationError(null);
    try {
      await onRefreshInbox();
    } catch (refreshError) {
      setNotificationError(errorMessage(refreshError, "Couldn’t check GitHub"));
    } finally {
      setRefreshingInbox(false);
    }
  }

  async function rereviewPullByNumber(
    pullNumber: number,
    targetChannelId: string,
    notificationItem?: GithubInboxItem | null,
  ) {
    if (rereviewingPullNumber !== null) return;
    setRereviewingPullNumber(pullNumber);
    setError(null);
    setNotificationError(null);
    try {
      const result = await apiInvoke("rereview_github_pull_request", {
        channelId: targetChannelId,
        pullNumber,
      });
      const repository = notificationItem?.repository ?? boundRepository;
      if (repository) {
        updateGithubInboxDetailHeadSha(repository, pullNumber, result.head_sha);
        invalidateGithubResourceLookup(repository, pullNumber);
      }
      if (targetChannelId === channel.id) {
        setOverview((current) => {
          if (!current) return current;
          const next = {
            ...current,
            review_requests: current.review_requests.map((item) =>
              item.number === pullNumber
                ? {
                    ...item,
                    head_sha: result.head_sha,
                    review_anchor_sha: result.head_sha,
                    review_is_stale: false,
                    review_commits_ahead: null,
                    linked_task_status: "in_progress",
                  }
                : item
            ),
          };
          cacheGithubOverview(channel.id, next);
          return next;
        });
      } else {
        invalidateCachedGithubOverview(targetChannelId);
      }
      readNotification(notificationItem ?? notificationFor("PullRequest", pullNumber));
      onOpenThread(result.thread_root_id);
    } catch (rereviewError) {
      const message = errorMessage(rereviewError, "Couldn’t start the re-review");
      if (notificationItem) setNotificationError(message);
      else setError(message);
    } finally {
      setRereviewingPullNumber(null);
    }
  }

  async function rereviewPullRequest(pullRequest: GithubPullRequest) {
    if (!pullRequest.review_is_stale) return;
    await rereviewPullByNumber(pullRequest.number, channel.id);
  }

  async function loadIssueDetail(issue: GithubIssue) {
    const requestEpoch = detailRequestEpochRef.current + 1;
    detailRequestEpochRef.current = requestEpoch;
    setIssueDetail(null);
    setIssueDetailLoading(true);
    setIssueDetailError(null);
    try {
      const detail = await apiInvoke("load_github_issue_detail", {
        channelId: channel.id,
        issueNumber: issue.number,
      });
      if (detailRequestEpochRef.current !== requestEpoch) return;
      setIssueDetail(detail);
    } catch (detailError) {
      if (detailRequestEpochRef.current !== requestEpoch) return;
      setIssueDetailError(errorMessage(detailError, "Couldn’t load the issue"));
    } finally {
      if (detailRequestEpochRef.current === requestEpoch) setIssueDetailLoading(false);
    }
  }

  function openIssue(issue: GithubIssue) {
    setSelectedIssue(issue);
    void loadIssueDetail(issue);
  }

  function closeIssue() {
    detailRequestEpochRef.current += 1;
    setSelectedIssue(null);
    setIssueDetail(null);
    setIssueDetailLoading(false);
    setIssueDetailError(null);
  }

  async function openGithubUrl(url: string) {
    try {
      await openExternalUrl(url);
    } catch (openError) {
      setError(errorMessage(openError, "Couldn’t open GitHub"));
    }
  }

  const repoAlias = boundRepository
    ? references.repositories.get(boundRepository.toLowerCase())?.shortName ?? null
    : null;
  const pullByNumber = useMemo(
    () => new Map((overview?.review_requests ?? []).map((pr) => [pr.number, pr])),
    [overview?.review_requests],
  );
  const pullRequestCounts = useMemo(() => {
    const pullRequests = overview?.review_requests ?? [];
    return {
      review_requested: pullRequests.filter((pullRequest) => pullRequest.is_review_requested)
        .length,
      authored: pullRequests.filter((pullRequest) => pullRequest.is_authored).length,
      linked: pullRequests.filter((pullRequest) => Boolean(pullRequest.linked_thread_root_id))
        .length,
      all: pullRequests.length,
    };
  }, [overview]);

  const trimmedPullRequestSearch = pullRequestSearch.trim();
  const pullHighlightTerms = useMemo(
    () => githubResourceSearchHighlightTerms(trimmedPullRequestSearch),
    [trimmedPullRequestSearch],
  );
  const allMatchingPullRequests = useMemo(() => {
    void detailSearchVersion;
    const pullRequests = overview?.review_requests ?? [];
    if (!trimmedPullRequestSearch || !boundRepository) return pullRequests;
    return pullRequests.filter((pullRequest) =>
      matchesGithubPullRequestSearch(pullRequest, trimmedPullRequestSearch, {
        repository: boundRepository,
        repositoryAlias: repoAlias,
        detail: getGithubInboxDetail(githubInboxDetailKey(boundRepository, pullRequest.number)),
        notification: notificationByResource.get(githubNotificationKey("PullRequest", pullRequest.number)) ?? null,
      }),
    );
  }, [boundRepository, detailSearchVersion, notificationByResource, overview, repoAlias, trimmedPullRequestSearch]);

  const filteredPullRequests = useMemo(
    () => allMatchingPullRequests.filter((pullRequest) => (
      pullRequestFilter === "review_requested"
        ? pullRequest.is_review_requested
        : pullRequestFilter === "authored"
          ? pullRequest.is_authored
          : pullRequestFilter === "linked"
            ? Boolean(pullRequest.linked_thread_root_id)
            : true
    )),
    [allMatchingPullRequests, pullRequestFilter],
  );
  const extraPullMatchesOutsideFilter = trimmedPullRequestSearch
    ? Math.max(0, allMatchingPullRequests.length - filteredPullRequests.length)
    : 0;

  const issueCounts = useMemo(() => {
    const login = overview?.binding?.review_login ?? "";
    const issues = overview?.issues ?? [];
    return {
      related: issues.filter((issue) => issue.is_related).length,
      assigned: issues.filter((issue) => issueRelation(issue, login).assigned).length,
      authored: issues.filter((issue) => issueRelation(issue, login).authored).length,
      linked: issues.filter((issue) => Boolean(issue.linked_thread_root_id)).length,
      open: issues.length,
    };
  }, [overview]);

  const trimmedIssueSearch = issueSearch.trim();
  const issueHighlightTerms = useMemo(
    () => githubResourceSearchHighlightTerms(trimmedIssueSearch),
    [trimmedIssueSearch],
  );
  const allMatchingIssues = useMemo(() => {
    void detailSearchVersion;
    const issues = overview?.issues ?? [];
    if (!trimmedIssueSearch || !boundRepository) return issues;
    const login = overview?.binding?.review_login ?? "";
    return issues.filter((issue) =>
      matchesGithubIssueSearch(issue, trimmedIssueSearch, {
        repository: boundRepository,
        repositoryAlias: repoAlias,
        reviewLogin: login,
        detail: getGithubInboxDetail(githubInboxDetailKey(boundRepository, issue.number)),
        notification: notificationByResource.get(githubNotificationKey("Issue", issue.number)) ?? null,
      }),
    );
  }, [boundRepository, detailSearchVersion, notificationByResource, overview, repoAlias, trimmedIssueSearch]);

  const filteredIssues = useMemo(() => {
    const login = overview?.binding?.review_login ?? "";
    return allMatchingIssues.filter((issue) => {
      const relation = issueRelation(issue, login);
      return issueFilter === "related"
        ? issue.is_related
        : issueFilter === "assigned"
          ? relation.assigned
          : issueFilter === "authored"
            ? relation.authored
            : issueFilter === "linked"
              ? Boolean(issue.linked_thread_root_id)
              : true;
    });
  }, [allMatchingIssues, issueFilter, overview?.binding?.review_login]);
  const extraIssueMatchesOutsideFilter = trimmedIssueSearch
    ? Math.max(0, allMatchingIssues.length - filteredIssues.length)
    : 0;

  const trimmedNotificationSearch = notificationSearch.trim();
  const notificationHighlightTerms = useMemo(
    () => githubInboxSearchHighlightTerms(trimmedNotificationSearch),
    [trimmedNotificationSearch],
  );
  const allMatchingNotifications = useMemo(() => {
    void detailSearchVersion;
    void lookupSearchVersion;
    if (!trimmedNotificationSearch) return notifications;
    return notifications.filter((item) => {
      const hasLink = item.number !== null && (item.subject_type === "PullRequest" || item.subject_type === "Issue");
      const detail = hasLink ? getGithubInboxDetail(githubInboxDetailKey(item.repository, item.number!)) : null;
      const refKey = hasLink ? githubReferenceKey({ nameWithOwner: item.repository, number: item.number! }) : "";
      const reference = refKey ? (references.items.get(refKey) ?? lookedUpGithubReference(refKey)) : null;
      return matchesGithubInboxSearch(item, trimmedNotificationSearch, {
        detail,
        reference,
        channelName: channel.name,
        repositoryAlias: repoAlias,
      });
    });
  }, [
    channel.name,
    detailSearchVersion,
    lookupSearchVersion,
    notifications,
    references,
    repoAlias,
    trimmedNotificationSearch,
  ]);
  const filteredNotifications = useMemo(() => {
    void detailSearchVersion;
    void lookupSearchVersion;
    if (notificationTypeFilter === "all" && !notificationUnreadOnly && !notificationOpenOnly) {
      return allMatchingNotifications;
    }
    return allMatchingNotifications.filter((item) => {
      if (!matchesGithubInboxTypeFilter(item, notificationTypeFilter)) return false;
      if (notificationUnreadOnly && !item.unread) return false;
      if (notificationOpenOnly) {
        const hasLink = item.number !== null && (item.subject_type === "PullRequest" || item.subject_type === "Issue");
        const detail = hasLink ? getGithubInboxDetail(githubInboxDetailKey(item.repository, item.number!)) : null;
        const refKey = hasLink ? githubReferenceKey({ nameWithOwner: item.repository, number: item.number! }) : "";
        const reference = refKey ? (references.items.get(refKey) ?? lookedUpGithubReference(refKey)) : null;
        if (isGithubInboxItemClosed(item, { detail, reference, channelName: channel.name, repositoryAlias: repoAlias })) {
          return false;
        }
      }
      return true;
    });
  }, [
    allMatchingNotifications,
    channel.name,
    detailSearchVersion,
    lookupSearchVersion,
    notificationOpenOnly,
    notificationTypeFilter,
    notificationUnreadOnly,
    references,
    repoAlias,
  ]);
  const extraNotificationMatchesOutsideFilter = trimmedNotificationSearch
    ? Math.max(0, allMatchingNotifications.length - filteredNotifications.length)
    : 0;

  const activeLookupQuery = activeResource === "pulls"
    ? trimmedPullRequestSearch
    : activeResource === "issues"
      ? trimmedIssueSearch
      : trimmedNotificationSearch;
  const parsedLookupTarget = useMemo(
    () =>
      parseGithubLookupInput(activeLookupQuery, {
        references,
        channelId: channel.id,
        defaultRepository: boundRepository,
        preferredKind: activeResource === "pulls" ? "pull" : activeResource === "issues" ? "issue" : null,
      }),
    [activeLookupQuery, activeResource, boundRepository, channel.id, references],
  );
  const lookupSuppressed = useMemo(() => {
    if (!parsedLookupTarget) return true;
    const sameBoundRepo =
      Boolean(boundRepository) &&
      parsedLookupTarget.repository.toLowerCase() === boundRepository!.toLowerCase();
    if (activeResource === "pulls") {
      return sameBoundRepo && filteredPullRequests.some((pr) => pr.number === parsedLookupTarget.number);
    }
    if (activeResource === "issues") {
      return sameBoundRepo && filteredIssues.some((issue) => issue.number === parsedLookupTarget.number);
    }
    return filteredNotifications.some(
      (item) =>
        item.number === parsedLookupTarget.number &&
        item.repository.toLowerCase() === parsedLookupTarget.repository.toLowerCase(),
    );
  }, [activeResource, boundRepository, filteredIssues, filteredNotifications, filteredPullRequests, parsedLookupTarget]);
  const resourceLookup = useGithubResourceLookup(parsedLookupTarget, {
    channelId: channel.id,
    suppressed: lookupSuppressed,
  });
  const hasLookupCard = Boolean(
    resourceLookup.target && (resourceLookup.loading || resourceLookup.result || resourceLookup.error),
  );

  const activeRowKeys = useMemo(() => {
    if (activeResource === "pulls") return filteredPullRequests.map((pr) => `pull:${pr.number}`);
    if (activeResource === "issues") return filteredIssues.map((issue) => `issue:${issue.number}`);
    return filteredNotifications.map((item) => `notif:${item.thread_id}`);
  }, [activeResource, filteredIssues, filteredNotifications, filteredPullRequests]);

  useEffect(() => {
    setSelectedRowKey((current) => (current && activeRowKeys.includes(current) ? current : null));
  }, [activeRowKeys]);

  useEffect(() => {
    const target = pendingFocusResourceRef.current;
    if (!target || activeResource !== (target.kind === "pull" ? "pulls" : "issues")) return;
    const key = `${target.kind}:${target.number}`;
    if (activeRowKeys.includes(key)) {
      pendingFocusResourceRef.current = null;
      setSelectedRowKey(key);
      return;
    }
    // Outside the current filter: every resource with a Lantor thread is linked.
    if (target.kind === "pull" && pullRequestFilter !== "linked"
      && overview?.review_requests.some((pullRequest) => pullRequest.number === target.number)) {
      setPullRequestFilter("linked");
    } else if (target.kind === "issue" && issueFilter !== "linked"
      && overview?.issues.some((issue) => issue.number === target.number)) {
      setIssueFilter("linked");
    }
  }, [activeResource, activeRowKeys, issueFilter, overview, pullRequestFilter]);

  useEffect(() => {
    if (!selectedRowKey) return;
    const panel = panelRef.current;
    if (!panel) return;
    const target = panel.querySelector<HTMLElement>(".github-inbox-row.selected");
    target?.scrollIntoView({ block: "nearest" });
  }, [selectedRowKey]);

  useEffect(() => {
    if (!overview?.binding || showBindingModal || selectedIssue || reviewTarget) return;
    function handleKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (document.querySelector('[role="dialog"]')) return;
      const inSearch = document.activeElement === searchInputRef.current;
      const inEditable = isEditableKeyboardTarget(event.target);

      if (event.key === "/" && !inEditable) {
        event.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        return;
      }
      if (event.key === "Escape" && inSearch) {
        const hasQuery = activeResource === "pulls"
          ? Boolean(pullRequestSearch)
          : activeResource === "issues"
            ? Boolean(issueSearch)
            : Boolean(notificationSearch);
        if (hasQuery) {
          event.preventDefault();
          if (activeResource === "pulls") setPullRequestSearch("");
          else if (activeResource === "issues") setIssueSearch("");
          else setNotificationSearch("");
        } else {
          searchInputRef.current?.blur();
        }
        return;
      }
      if (inEditable && !inSearch) return;
      if (activeRowKeys.length === 0) return;

      const isDown = event.key === "ArrowDown" || (!inSearch && event.key === "j");
      const isUp = event.key === "ArrowUp" || (!inSearch && event.key === "k");
      if (isDown || isUp) {
        event.preventDefault();
        if (inSearch) searchInputRef.current?.blur();
        setSelectedRowKey((current) => {
          const currentIndex = current ? activeRowKeys.indexOf(current) : -1;
          if (currentIndex === -1) return isDown ? activeRowKeys[0] : activeRowKeys[activeRowKeys.length - 1];
          const nextIndex = isDown
            ? Math.min(activeRowKeys.length - 1, currentIndex + 1)
            : Math.max(0, currentIndex - 1);
          return activeRowKeys[nextIndex];
        });
        return;
      }
      if (inSearch || !selectedRowKey) return;

      if (event.key === "Enter") {
        event.preventDefault();
        if (activeResource === "pulls") {
          const pr = filteredPullRequests.find((entry) => `pull:${entry.number}` === selectedRowKey);
          if (pr) {
            const notif = notificationFor("PullRequest", pr.number);
            void openGithubUrl(notif?.unread ? notif.url : pr.url);
            readNotification(notif);
          }
        } else if (activeResource === "issues") {
          const issue = filteredIssues.find((entry) => `issue:${entry.number}` === selectedRowKey);
          if (issue) {
            openIssue(issue);
            readNotification(notificationFor("Issue", issue.number));
          }
        } else {
          const notif = filteredNotifications.find((entry) => `notif:${entry.thread_id}` === selectedRowKey);
          if (notif) openNotification(notif);
        }
        return;
      }
      if (event.key === "e") {
        if (activeResource === "notifications") {
          const notif = filteredNotifications.find((entry) => `notif:${entry.thread_id}` === selectedRowKey);
          if (notif) {
            event.preventDefault();
            void markNotification(notif, "done");
          }
        } else if (activeResource === "pulls") {
          const pr = filteredPullRequests.find((entry) => `pull:${entry.number}` === selectedRowKey);
          const notif = pr ? notificationFor("PullRequest", pr.number) : null;
          if (notif) {
            event.preventDefault();
            void markNotification(notif, "done");
          }
        } else {
          const issue = filteredIssues.find((entry) => `issue:${entry.number}` === selectedRowKey);
          const notif = issue ? notificationFor("Issue", issue.number) : null;
          if (notif) {
            event.preventDefault();
            void markNotification(notif, "done");
          }
        }
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    activeResource,
    activeRowKeys,
    filteredIssues,
    filteredNotifications,
    filteredPullRequests,
    issueSearch,
    markNotification,
    notificationSearch,
    overview?.binding,
    pullRequestSearch,
    reviewTarget,
    selectedIssue,
    selectedRowKey,
    showBindingModal,
  ]);

  const refreshCurrentView = useCallback(() => {
    if (activeResource === "notifications") return refreshInbox();
    return refreshOverview(activeResource);
  }, [activeResource, refreshOverview]);

  const isRefreshingActive = activeResource === "notifications"
    ? refreshingInbox
    : refreshingResource === activeResource;

  const { pullPx: panelPullPx, armed: panelPullArmed } = useTouchPullToRefresh({
    containerRef: panelRef,
    enabled: Boolean(overview?.binding) && !showBindingModal && !selectedIssue && !reviewTarget,
    refreshing: isRefreshingActive,
    onRefresh: refreshCurrentView,
  });

  if (loading && !overview) {
    return (
      <div className="github-panel github-panel-loading" aria-live="polite">
        <LoaderCircle className="spin" size={24} />
        <span>Loading GitHub review queue…</span>
      </div>
    );
  }

  if (error && !overview) {
    return (
      <div className="github-panel">
        <div className="empty-state github-empty-state" role="alert">
          <Github size={36} />
          <h2>Can’t reach GitHub</h2>
          <p>{error}</p>
          <button type="button" className="empty-state-action" onClick={() => void loadOverview()}>
            <RefreshCw size={15} />
            Retry
          </button>
        </div>
      </div>
    );
  }

  if (!overview) return null;

  const binding = overview.binding;
  const showingNotifications = activeResource === "notifications";
  const refreshing = showingNotifications ? refreshingInbox : refreshingResource === activeResource;
  const syncedAt = activeResource === "notifications"
    ? inbox?.synced_at ?? null
    : githubQueueSyncedAt(overview, activeResource);
  const refreshLabel = activeResource === "notifications"
    ? "notifications"
    : activeResource === "pulls" ? "pull requests" : "issues";
  const drawerIssue = selectedIssue
    ? overview.issues.find((issue) => issue.number === selectedIssue.number) ?? selectedIssue
    : null;
  return (
    <div className="github-panel" ref={panelRef}>
      {panelPullPx > 0 && (
        <div
          className={`touch-pull-indicator${panelPullArmed ? " armed" : ""}`}
          style={{ height: panelPullPx }}
          aria-live="polite"
        >
          <RefreshCw size={14} className={panelPullArmed ? "spin" : undefined} aria-hidden="true" />
          <span>{panelPullArmed ? "Release to refresh" : "Pull to refresh"}</span>
        </div>
      )}
      {binding ? (
        <>
          <header className="github-panel-toolbar">
            <div className="github-repository-summary">
              <button
                type="button"
                className="github-repository-link"
                onClick={() => void openGithubUrl(binding.url)}
                title="Open repository on GitHub"
              >
                <Github size={18} />
                <strong>{binding.name_with_owner}</strong>
                <ExternalLink size={14} />
              </button>
              <span>
                Personal queues for <b>@{binding.review_login}</b>
                {binding.local_path ? ` · ${binding.local_path}` : ""}
              </span>
              <span
                className="github-sync-status"
                title={syncedAt ? formattedUpdate(syncedAt) : undefined}
              >
                {refreshing && <LoaderCircle className="spin" size={12} />}
                {syncedAt
                  ? `${refreshing ? "Refreshing · " : ""}Last synced ${formatRelativeTime(
                      syncedAt,
                    )}`
                  : refreshing
                    ? `Syncing ${refreshLabel}…`
                    : "Not updated yet"}
              </span>
            </div>
            <div className="github-toolbar-actions">
              {agents.length > 0 && (
                <button
                  type="button"
                  className="github-toolbar-review-pr"
                  onClick={focusPullLookupInput}
                  title="Review any pull request by URL or #number"
                >
                  <GitPullRequest size={15} />
                  Review PR
                </button>
              )}
              <button
                type="button"
                disabled={showingNotifications ? refreshingInbox : Boolean(refreshingResource)}
                onClick={() => {
                  if (activeResource === "notifications") void refreshInbox();
                  else void refreshOverview(activeResource);
                }}
                title={`Refresh ${refreshLabel}`}
              >
                <RefreshCw className={refreshing ? "spin" : ""} size={16} />
                Refresh
              </button>
              <button type="button" onClick={openBindingModal}>
                <Settings2 size={16} />
                Binding
              </button>
            </div>
          </header>

          <div className="github-resource-tabs" role="tablist" aria-label="GitHub work items">
            <button
              type="button"
              role="tab"
              aria-selected={activeResource === "pulls"}
              className={activeResource === "pulls" ? "active" : ""}
              onClick={() => setActiveResource("pulls")}
            >
              <GitPullRequest size={16} />
              Pull requests
              <mark>{pullRequestCounts.review_requested}</mark>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeResource === "issues"}
              className={activeResource === "issues" ? "active" : ""}
              onClick={() => setActiveResource("issues")}
            >
              <CircleDot size={16} />
              Issues
              <mark>{issueCounts.related}</mark>
            </button>
            {notificationsShown && (
              <button
                type="button"
                role="tab"
                aria-selected={activeResource === "notifications"}
                className={[
                  activeResource === "notifications" ? "active" : "",
                  unreadNotificationCount > 0 ? "has-unread" : "",
                ].filter(Boolean).join(" ")}
                onClick={() => setActiveResource("notifications")}
              >
                <Bell size={16} />
                Notifications
                <mark aria-label={`${unreadNotificationCount} unread`}>{unreadNotificationCount}</mark>
              </button>
            )}
          </div>

          {activeResource === "notifications" ? (
            <section className="github-queue github-notifications" aria-label="GitHub notifications">
              <div className="github-panel-controls">
                <label className="github-inbox-search">
                  <Search size={15} className="github-inbox-search-icon" aria-hidden="true" />
                  <input
                    ref={searchInputRef}
                    type="search"
                    value={notificationSearch}
                    onChange={(event) => setNotificationSearch(event.target.value)}
                    placeholder="Search notifications or paste PR/issue URL (e.g. #71360)…"
                    aria-label="Search GitHub notifications"
                    enterKeyHint="search"
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && resourceLookup.target) {
                        event.preventDefault();
                        resourceLookup.lookupNow();
                      }
                    }}
                  />
                  {notificationSearch ? (
                    <button
                      type="button"
                      className="github-inbox-search-clear"
                      aria-label="Clear search"
                      onClick={() => setNotificationSearch("")}
                    >
                      <X size={14} />
                    </button>
                  ) : (
                    <kbd className="github-inbox-search-kbd" aria-hidden="true">/</kbd>
                  )}
                </label>
                <div className="github-panel-toolbar-row">
                  <div className="github-panel-toolbar-left">
                    <div className="github-inbox-type-filter" role="group" aria-label="Filter notifications by type">
                      {NOTIFICATION_TYPE_FILTERS.map(({ id, label }) => (
                        <button
                          key={id}
                          type="button"
                          className={notificationTypeFilter === id ? "active" : ""}
                          aria-pressed={notificationTypeFilter === id}
                          onClick={() => setNotificationTypeFilter(id)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    <span className="github-inbox-count">
                      {filteredNotifications.length === notifications.length
                        ? `${notifications.length} ${notifications.length === 1 ? "notification" : "notifications"}`
                        : `${filteredNotifications.length} of ${notifications.length}`}
                    </span>
                    {(trimmedNotificationSearch || notificationTypeFilter !== "all" || notificationOpenOnly || notificationUnreadOnly) && (
                      <button
                        type="button"
                        className="github-inbox-reset"
                        onClick={() => {
                          setNotificationSearch("");
                          setNotificationTypeFilter("all");
                          setNotificationOpenOnly(false);
                          setNotificationUnreadOnly(false);
                        }}
                      >
                        <RotateCcw size={12} aria-hidden="true" />
                        Reset
                      </button>
                    )}
                  </div>
                  <div className="github-notifications-actions">
                    <button
                      type="button"
                      className="github-inbox-open-toggle"
                      aria-pressed={notificationOpenOnly}
                      onClick={() => setNotificationOpenOnly((current) => !current)}
                    >
                      <span className="github-inbox-open-toggle-dot" aria-hidden="true" />
                      Open only
                    </button>
                    <button
                      type="button"
                      className="github-inbox-unread-toggle"
                      aria-pressed={notificationUnreadOnly}
                      onClick={() => setNotificationUnreadOnly((current) => !current)}
                    >
                      <span className="github-inbox-unread-toggle-dot" aria-hidden="true" />
                      Unread only
                    </button>
                    <button
                      type="button"
                      className="github-notifications-read-all"
                      disabled={unreadNotificationCount === 0 || markingAllRead}
                      onClick={() => void markAllNotificationsRead()}
                    >
                      {markingAllRead ? <LoaderCircle className="spin" size={15} /> : <MailOpen size={15} />}
                      Mark all read
                    </button>
                  </div>
                </div>
              </div>
              {(notificationError ?? inbox?.error) && (
                <div className="github-inline-error" role="alert">
                  {notificationError ?? inbox?.error}
                </div>
              )}
              <GithubLookupCard
                state={resourceLookup}
                canReviewInChannel={(targetChannelId) => agentsForTargetChannel(targetChannelId).length > 0}
                rereviewing={
                  resourceLookup.result?.pull_request != null &&
                  rereviewingPullNumber === resourceLookup.result.pull_request.number
                }
                onOpenUrl={(url) => void openGithubUrl(url)}
                onOpenThread={(threadRootId) =>
                  openResolvedThread(threadRootId, resourceLookup.result?.channel_id ?? null)
                }
                onReviewPullRequest={(targetChannelId, repo, pr) => {
                  setReviewTarget({
                    channelId: targetChannelId,
                    repository: repo,
                    number: pr.number,
                    title: pr.title,
                    authorLogin: pr.author_login,
                  });
                }}
                onRereviewPullRequest={(targetChannelId, _repo, pr) =>
                  void rereviewPullByNumber(pr.number, targetChannelId)
                }
                onInspectIssue={(targetChannelId, issue) => {
                  if (targetChannelId === channel.id) openIssue(issue);
                  else void openGithubUrl(issue.url);
                }}
              />
              {notifications.length === 0 ? (
                hasLookupCard ? null : (
                <div className="empty-state compact github-empty-state">
                  <Bell size={32} />
                  <h2>No notifications</h2>
                  <p>Review requests, mentions and replies on {binding.name_with_owner} show up here.</p>
                </div>
                )
              ) : filteredNotifications.length === 0 ? (
                hasLookupCard ? null : (
                <div className="empty-state compact github-empty-state">
                  <Bell size={32} />
                  <h2>No matching notifications</h2>
                  <p>
                    {extraNotificationMatchesOutsideFilter > 0
                      ? `${allMatchingNotifications.length} matching ${allMatchingNotifications.length === 1 ? "notification" : "notifications"} in other filters.`
                      : "Try another search term or clear the active filters."}
                  </p>
                  <div className="github-inbox-empty-actions">
                    {extraNotificationMatchesOutsideFilter > 0 ? (
                      <button
                        type="button"
                        className="empty-state-action"
                        onClick={() => {
                          setNotificationTypeFilter("all");
                          setNotificationUnreadOnly(false);
                          setNotificationOpenOnly(false);
                        }}
                      >
                        Show all {allMatchingNotifications.length} {allMatchingNotifications.length === 1 ? "match" : "matches"}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="empty-state-action"
                        onClick={() => {
                          setNotificationSearch("");
                          setNotificationTypeFilter("all");
                          setNotificationUnreadOnly(false);
                          setNotificationOpenOnly(false);
                        }}
                      >
                        <RotateCcw size={14} />
                        Reset filters
                      </button>
                    )}
                    {trimmedNotificationSearch && (
                      <button
                        type="button"
                        className="github-inbox-empty-secondary"
                        onClick={() => void openGithubUrl(githubExternalSearchUrl(trimmedNotificationSearch, binding.name_with_owner))}
                      >
                        <ExternalLink size={14} />
                        Search on GitHub
                      </button>
                    )}
                  </div>
                </div>
                )
              ) : (
                <>
                  <div className="github-notification-list github-inbox-list">
                    <GithubTableHeader layout="default" />
                    {filteredNotifications.map((item) => {
                      const reviewable = item.subject_type === "PullRequest" && item.number !== null
                        && !item.thread_root_id && agents.length > 0;
                      const pullContext = item.subject_type === "PullRequest" && item.number !== null
                        ? pullByNumber.get(item.number) ?? null
                        : null;
                      return (
                        <GithubInboxRow
                          key={item.thread_id}
                          item={item}
                          references={references}
                          highlighted={highlightedThreadId === item.thread_id}
                          selected={selectedRowKey === `notif:${item.thread_id}`}
                          highlightTerms={notificationHighlightTerms}
                          pullContext={pullContext}
                          rereviewing={
                            item.subject_type === "PullRequest"
                            && item.number !== null
                            && rereviewingPullNumber === item.number
                          }
                          rereviewBusy={rereviewingPullNumber !== null}
                          onOpen={openNotification}
                          onDone={(target) => void markNotification(target, "done")}
                          onOpenThread={(target, threadRootId) => {
                            readNotification(target);
                            onOpenThread(threadRootId);
                          }}
                          onReview={reviewable
                            ? (target, authorLogin, authorOrg) => setReviewTarget({
                                channelId: channel.id,
                                repository: target.repository,
                                number: target.number!,
                                title: target.title,
                                authorLogin: authorLogin ?? null,
                                authorOrg: authorOrg ?? null,
                              })
                            : undefined}
                          onRereview={(target, targetChannelId) => {
                            if (target.number === null) return;
                            void rereviewPullByNumber(
                              target.number,
                              targetChannelId ?? channel.id,
                              target,
                            );
                          }}
                        />
                      );
                    })}
                  </div>
                  {extraNotificationMatchesOutsideFilter > 0 && (
                    <div className="github-inbox-scope-hint">
                      <span>
                        {extraNotificationMatchesOutsideFilter} more matching {extraNotificationMatchesOutsideFilter === 1 ? "notification" : "notifications"} in other filters
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setNotificationTypeFilter("all");
                          setNotificationUnreadOnly(false);
                          setNotificationOpenOnly(false);
                        }}
                      >
                        Show all {allMatchingNotifications.length}
                      </button>
                    </div>
                  )}
                </>
              )}
            </section>
          ) : activeResource === "pulls" ? (
            <section className="github-queue" aria-label="GitHub pull requests">
              <div className="github-panel-controls">
                <label className="github-inbox-search">
                  <Search size={15} className="github-inbox-search-icon" aria-hidden="true" />
                  <input
                    ref={searchInputRef}
                    type="search"
                    value={pullRequestSearch}
                    onChange={(event) => setPullRequestSearch(event.target.value)}
                    placeholder="Search PRs or paste PR URL / #number (e.g. #71360)…"
                    aria-label="Search GitHub pull requests"
                    enterKeyHint="search"
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && resourceLookup.target) {
                        event.preventDefault();
                        resourceLookup.lookupNow();
                      }
                    }}
                  />
                  {pullRequestSearch ? (
                    <button
                      type="button"
                      className="github-inbox-search-clear"
                      aria-label="Clear search"
                      onClick={() => setPullRequestSearch("")}
                    >
                      <X size={14} />
                    </button>
                  ) : (
                    <kbd className="github-inbox-search-kbd" aria-hidden="true">/</kbd>
                  )}
                </label>
                <div className="github-panel-toolbar-row">
                  <div className="github-issue-filters" role="group" aria-label="Filter pull requests">
                    {([
                      ["review_requested", "Review requested"],
                      ["authored", "Authored"],
                      ["linked", "Linked"],
                      ["all", "All mine"],
                    ] as Array<[GithubPullRequestFilter, string]>).map(([filter, label]) => (
                      <button
                        type="button"
                        className={pullRequestFilter === filter ? "active" : ""}
                        aria-pressed={pullRequestFilter === filter}
                        onClick={() => setPullRequestFilter(filter)}
                        key={filter}
                      >
                        {label}
                        <span>{pullRequestCounts[filter]}</span>
                      </button>
                    ))}
                  </div>
                  <div className="github-panel-toolbar-right">
                    <span className="github-inbox-count">
                      {filteredPullRequests.length} {filteredPullRequests.length === 1 ? "PR" : "PRs"}
                    </span>
                    {(trimmedPullRequestSearch || pullRequestFilter !== "review_requested") && (
                      <button
                        type="button"
                        className="github-inbox-reset"
                        onClick={() => {
                          setPullRequestSearch("");
                          setPullRequestFilter("review_requested");
                        }}
                      >
                        <RotateCcw size={12} aria-hidden="true" />
                        Reset
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {error && <div className="github-inline-error" role="alert">{error}</div>}
              <GithubLookupCard
                state={resourceLookup}
                canReviewInChannel={(targetChannelId) => agentsForTargetChannel(targetChannelId).length > 0}
                rereviewing={
                  resourceLookup.result?.pull_request != null &&
                  rereviewingPullNumber === resourceLookup.result.pull_request.number
                }
                onOpenUrl={(url) => void openGithubUrl(url)}
                onOpenThread={(threadRootId) =>
                  openResolvedThread(threadRootId, resourceLookup.result?.channel_id ?? null)
                }
                onReviewPullRequest={(targetChannelId, repo, pr) => {
                  setReviewTarget({
                    channelId: targetChannelId,
                    repository: repo,
                    number: pr.number,
                    title: pr.title,
                    authorLogin: pr.author_login,
                  });
                }}
                onRereviewPullRequest={(targetChannelId, _repo, pr) =>
                  void rereviewPullByNumber(pr.number, targetChannelId)
                }
                onInspectIssue={(targetChannelId, issue) => {
                  if (targetChannelId === channel.id) openIssue(issue);
                  else void openGithubUrl(issue.url);
                }}
              />
              {overview.review_requests.length === 0 &&
              refreshing &&
              !binding.review_queue_synced_at ? (
                <div className="empty-state compact github-empty-state" aria-live="polite">
                  <LoaderCircle className="spin" size={28} />
                  <h2>Loading review requests…</h2>
                  <p>Fetching your PRs for the first time…</p>
                </div>
              ) : overview.review_requests.length === 0 ? (
                hasLookupCard ? null : (
                <div className="empty-state compact github-empty-state">
                  <GitPullRequest size={32} />
                  <h2>No open PRs</h2>
                  <p>
                    No open pull requests are currently authored by or requesting review from @
                    {binding.review_login}. Paste any PR URL or #number above to review it with an agent.
                  </p>
                </div>
                )
              ) : filteredPullRequests.length === 0 ? (
                hasLookupCard ? null : (
                <div className="empty-state compact github-empty-state">
                  <GitPullRequest size={32} />
                  <h2>{trimmedPullRequestSearch ? "No matching PRs" : "No open PRs"}</h2>
                  <p>
                    {extraPullMatchesOutsideFilter > 0
                      ? `${allMatchingPullRequests.length} matching ${allMatchingPullRequests.length === 1 ? "PR" : "PRs"} in All mine.`
                      : `No open pull requests match the ${pullRequestFilter.replace(/_/g, " ")} filter${trimmedPullRequestSearch ? " and current search" : ""}.`}
                  </p>
                  <div className="github-inbox-empty-actions">
                    {extraPullMatchesOutsideFilter > 0 ? (
                      <button
                        type="button"
                        className="empty-state-action"
                        onClick={() => setPullRequestFilter("all")}
                      >
                        Show all {allMatchingPullRequests.length} {allMatchingPullRequests.length === 1 ? "match" : "matches"}
                      </button>
                    ) : (trimmedPullRequestSearch || pullRequestFilter !== "all") ? (
                      <button
                        type="button"
                        className="empty-state-action"
                        onClick={() => {
                          setPullRequestSearch("");
                          setPullRequestFilter("all");
                        }}
                      >
                        <RotateCcw size={14} />
                        Show all PRs
                      </button>
                    ) : null}
                    {trimmedPullRequestSearch && (
                      <button
                        type="button"
                        className="github-inbox-empty-secondary"
                        onClick={() => void openGithubUrl(githubExternalSearchUrl(trimmedPullRequestSearch, binding.name_with_owner))}
                      >
                        <ExternalLink size={14} />
                        Search on GitHub
                      </button>
                    )}
                  </div>
                </div>
                )
              ) : (
                <>
                  <div className="github-pull-list github-inbox-list">
                    <GithubTableHeader layout="default" />
                    {filteredPullRequests.map((pullRequest) => (
                      <GithubPullTableRow
                        key={pullRequest.number}
                        repository={binding.name_with_owner}
                        pullRequest={pullRequest}
                        notification={notificationFor("PullRequest", pullRequest.number)}
                        selected={selectedRowKey === `pull:${pullRequest.number}`}
                        highlightTerms={pullHighlightTerms}
                        canReview={agents.length > 0}
                        rereviewing={rereviewingPullNumber === pullRequest.number}
                        rereviewBusy={rereviewingPullNumber !== null}
                        onOpen={(pr, notification) => {
                          void openGithubUrl(notification?.unread ? notification.url : pr.url);
                          readNotification(notification ?? null);
                        }}
                        onDone={(target) => void markNotification(target, "done")}
                        onOpenThread={onOpenThread}
                        onReview={chooseReviewAgent}
                        onRereview={(pr) => void rereviewPullRequest(pr)}
                      />
                    ))}
                  </div>
                  {extraPullMatchesOutsideFilter > 0 && (
                    <div className="github-inbox-scope-hint">
                      <span>
                        {extraPullMatchesOutsideFilter} more matching {extraPullMatchesOutsideFilter === 1 ? "PR" : "PRs"} in All mine
                      </span>
                      <button type="button" onClick={() => setPullRequestFilter("all")}>
                        Show all {allMatchingPullRequests.length}
                      </button>
                    </div>
                  )}
                </>
              )}
            </section>
          ) : (
            <section className="github-queue github-issue-queue" aria-label="GitHub issues">
              <div className="github-panel-controls">
                <label className="github-inbox-search">
                  <Search size={15} className="github-inbox-search-icon" aria-hidden="true" />
                  <input
                    ref={searchInputRef}
                    type="search"
                    value={issueSearch}
                    onChange={(event) => setIssueSearch(event.target.value)}
                    placeholder="Search issues or paste issue URL / #number…"
                    aria-label="Search GitHub issues"
                    enterKeyHint="search"
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && resourceLookup.target) {
                        event.preventDefault();
                        resourceLookup.lookupNow();
                      }
                    }}
                  />
                  {issueSearch ? (
                    <button
                      type="button"
                      className="github-inbox-search-clear"
                      aria-label="Clear search"
                      onClick={() => setIssueSearch("")}
                    >
                      <X size={14} />
                    </button>
                  ) : (
                    <kbd className="github-inbox-search-kbd" aria-hidden="true">/</kbd>
                  )}
                </label>
                <div className="github-panel-toolbar-row">
                  <div className="github-issue-filters" role="group" aria-label="Filter issues">
                    {([
                      ["related", "Related"],
                      ["assigned", "Assigned"],
                      ["authored", "Authored"],
                      ["linked", "Linked"],
                      ["open", "Open"],
                    ] as Array<[GithubIssueFilter, string]>).map(([filter, label]) => (
                      <button
                        type="button"
                        className={issueFilter === filter ? "active" : ""}
                        aria-pressed={issueFilter === filter}
                        onClick={() => setIssueFilter(filter)}
                        key={filter}
                      >
                        {label}
                        <span>{issueCounts[filter]}</span>
                      </button>
                    ))}
                  </div>
                  <div className="github-panel-toolbar-right">
                    <span className="github-inbox-count">
                      {filteredIssues.length} {filteredIssues.length === 1 ? "issue" : "issues"}
                    </span>
                    {(trimmedIssueSearch || issueFilter !== "related") && (
                      <button
                        type="button"
                        className="github-inbox-reset"
                        onClick={() => {
                          setIssueSearch("");
                          setIssueFilter("related");
                        }}
                      >
                        <RotateCcw size={12} aria-hidden="true" />
                        Reset
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {error && <div className="github-inline-error" role="alert">{error}</div>}
              <GithubLookupCard
                state={resourceLookup}
                canReviewInChannel={(targetChannelId) => agentsForTargetChannel(targetChannelId).length > 0}
                rereviewing={
                  resourceLookup.result?.pull_request != null &&
                  rereviewingPullNumber === resourceLookup.result.pull_request.number
                }
                onOpenUrl={(url) => void openGithubUrl(url)}
                onOpenThread={(threadRootId) =>
                  openResolvedThread(threadRootId, resourceLookup.result?.channel_id ?? null)
                }
                onReviewPullRequest={(targetChannelId, repo, pr) => {
                  setReviewTarget({
                    channelId: targetChannelId,
                    repository: repo,
                    number: pr.number,
                    title: pr.title,
                    authorLogin: pr.author_login,
                  });
                }}
                onRereviewPullRequest={(targetChannelId, _repo, pr) =>
                  void rereviewPullByNumber(pr.number, targetChannelId)
                }
                onInspectIssue={(targetChannelId, issue) => {
                  if (targetChannelId === channel.id) openIssue(issue);
                  else void openGithubUrl(issue.url);
                }}
              />
              {overview.issues.length === 0 &&
              refreshing &&
              !binding.issue_queue_synced_at ? (
                <div className="empty-state compact github-empty-state" aria-live="polite">
                  <LoaderCircle className="spin" size={28} />
                  <h2>Loading issues…</h2>
                  <p>Issues show up after the first update.</p>
                </div>
              ) : filteredIssues.length === 0 ? (
                hasLookupCard ? null : (
                <div className="empty-state compact github-empty-state">
                  <CircleDot size={32} />
                  <h2>{trimmedIssueSearch ? "No matching issues" : "No open issues"}</h2>
                  <p>
                    {extraIssueMatchesOutsideFilter > 0
                      ? `${allMatchingIssues.length} matching ${allMatchingIssues.length === 1 ? "issue" : "issues"} in Open.`
                      : trimmedIssueSearch
                        ? "Try another word, qualifier, or filter."
                        : `No open issues match the ${issueFilter} filter for @${binding.review_login}.`}
                  </p>
                  <div className="github-inbox-empty-actions">
                    {extraIssueMatchesOutsideFilter > 0 ? (
                      <button
                        type="button"
                        className="empty-state-action"
                        onClick={() => setIssueFilter("open")}
                      >
                        Show all {allMatchingIssues.length} {allMatchingIssues.length === 1 ? "match" : "matches"}
                      </button>
                    ) : (trimmedIssueSearch || issueFilter !== "open") ? (
                      <button
                        type="button"
                        className="empty-state-action"
                        onClick={() => {
                          setIssueSearch("");
                          setIssueFilter("open");
                        }}
                      >
                        <RotateCcw size={14} />
                        Show all open issues
                      </button>
                    ) : null}
                    {trimmedIssueSearch && (
                      <button
                        type="button"
                        className="github-inbox-empty-secondary"
                        onClick={() => void openGithubUrl(githubExternalSearchUrl(trimmedIssueSearch, binding.name_with_owner))}
                      >
                        <ExternalLink size={14} />
                        Search on GitHub
                      </button>
                    )}
                  </div>
                </div>
                )
              ) : (
                <>
                  <div className="github-issue-list github-inbox-list" data-layout="issues">
                    <GithubTableHeader layout="issues" />
                    {filteredIssues.map((issue) => (
                      <GithubIssueTableRow
                        key={issue.number}
                        repository={binding.name_with_owner}
                        issue={issue}
                        relation={issueRelation(issue, binding.review_login)}
                        notification={notificationFor("Issue", issue.number)}
                        selected={selectedRowKey === `issue:${issue.number}`}
                        highlightTerms={issueHighlightTerms}
                        canInvestigate={agents.length > 0}
                        onOpenDrawer={(target, notification) => {
                          openIssue(target);
                          readNotification(notification ?? null);
                        }}
                        onOpenGithub={(target, notification) => {
                          void openGithubUrl(notification?.unread ? notification.url : target.url);
                          readNotification(notification ?? null);
                        }}
                        onDone={(target) => void markNotification(target, "done")}
                        onOpenThread={onOpenThread}
                      />
                    ))}
                  </div>
                  {extraIssueMatchesOutsideFilter > 0 && (
                    <div className="github-inbox-scope-hint">
                      <span>
                        {extraIssueMatchesOutsideFilter} more matching {extraIssueMatchesOutsideFilter === 1 ? "issue" : "issues"} in Open
                      </span>
                      <button type="button" onClick={() => setIssueFilter("open")}>
                        Show all {allMatchingIssues.length}
                      </button>
                    </div>
                  )}
                </>
              )}
            </section>
          )}
        </>
      ) : (
        <div className="empty-state github-empty-state">
          <Github size={38} />
          <h2>Connect a repo</h2>
          <p>
            Signed in as @{overview.account.login}. See your PRs and issues here.
          </p>
          <button type="button" className="empty-state-action" onClick={openBindingModal}>
            <Github size={15} />
            Connect repo
          </button>
        </div>
      )}

      <GithubIssueDrawer
        channelId={channel.id}
        issue={drawerIssue}
        detail={issueDetail}
        loading={issueDetailLoading}
        error={issueDetailError}
        agents={agents}
        onClose={closeIssue}
        onOpenGithub={(url) => {
          void openGithubUrl(url);
        }}
        onRetry={() => {
          if (drawerIssue) void loadIssueDetail(drawerIssue);
        }}
        onCreateTask={onCreateIssueTask}
        onOpenThread={onOpenThread}
      />

      <Modal
        open={showBindingModal}
        title={binding ? "Repo settings" : "Connect a repo"}
        onClose={() => {
          if (!bindingBusy) setShowBindingModal(false);
        }}
        closeOnBackdrop={!bindingBusy}
        closeOnEscape={!bindingBusy}
        width={580}
      >
        <div className="modal-form">
          <label>
            <span>Repo</span>
            <input
              autoFocus
              value={repositoryDraft}
              onChange={(event) => setRepositoryDraft(event.target.value)}
              placeholder="owner/repo or link"
            />
          </label>
          <label>
            <span>Your GitHub username</span>
            <input
              value={reviewLoginDraft}
              onChange={(event) => setReviewLoginDraft(event.target.value)}
              placeholder={overview.account.login}
            />
          </label>
          <label>
            <span>Short name for references (optional)</span>
            <input
              value={aliasDraft}
              onChange={(event) => setAliasDraft(event.target.value)}
              placeholder={derivedReferenceAlias(repositoryDraft.split("/").pop() ?? "") || "e.g. rw"}
            />
          </label>
          <label>
            <span>Local folder (optional)</span>
            <input
              value={localPathDraft}
              onChange={(event) => setLocalPathDraft(event.target.value)}
              placeholder="/absolute/path/to/repository"
            />
          </label>
          <p className="github-modal-note">
            Authentication uses the active <code>gh</code> account @{overview.account.login}.
            This identity filters review requests and related issues. The local checkout is
            included in Agent tasks. Messages link <code>#123</code> in this channel, and
            <code>short-name#123</code> anywhere, to this repository.
          </p>
          {bindingError && <div className="github-inline-error" role="alert">{bindingError}</div>}
          <div className="modal-actions">
            <button type="button" disabled={bindingBusy} onClick={() => setShowBindingModal(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="primary"
              disabled={!repositoryDraft.trim() || bindingBusy}
              onClick={() => void saveBinding()}
            >
              {bindingBusy ? "Connecting…" : binding ? "Save" : "Connect repo"}
            </button>
          </div>
        </div>
      </Modal>

      <GithubReviewDialog
        target={reviewTarget
          ? {
              repository: reviewTarget.repository,
              number: reviewTarget.number,
              title: reviewTarget.title,
              authorLogin: reviewTarget.authorLogin,
              authorOrg: reviewTarget.authorOrg,
            }
          : null}
        agents={reviewTarget ? agentsForTargetChannel(reviewTarget.channelId) : agents}
        onStart={async (agentId, focus) => {
          if (!reviewTarget) return;
          invalidateGithubResourceLookup(reviewTarget.repository, reviewTarget.number);
          if (reviewTarget.channelId !== channel.id && onCreateReviewTaskInChannel) {
            return onCreateReviewTaskInChannel(
              reviewTarget.channelId,
              reviewTarget.number,
              agentId,
              focus,
            );
          }
          invalidateCachedGithubOverview(channel.id);
          return onCreateReviewTask(reviewTarget.number, agentId, focus);
        }}
        onClose={() => setReviewTarget(null)}
      />
    </div>
  );
}
