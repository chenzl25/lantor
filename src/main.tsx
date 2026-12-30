import { activeDialog } from "./dialog-layers";
import { AppToast } from "./components/AppToast";
import { AttachmentSheetHost } from "./components/AttachmentSheet";
import { UI_ERROR_EVENT } from "./ui-notice";
import { reportClientCrash, watchWindowErrors } from "./crash-report";
import {
  Component,
  lazy,
  Profiler,
  Suspense,
  type CSSProperties,
  type ErrorInfo,
  type ProfilerOnRenderCallback,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { ArrowLeft, Github, Hand, Hash, Home, Inbox, Search } from "lucide-react";
import {
  apiInvoke,
  apiInvokeMeasured,
  captureWebviewSnapshot,
  completeStartupSplash,
  isTauriRuntime,
  openExternalUrl,
  sendMessage,
  setDesktopWebBaseUrl,
  subscribeBackendEvents,
} from "./apiClient";
import { githubInboxUnreadCount } from "./github-inbox";
import type { GithubResourceTarget } from "./github-references";
import type { ApiArgsTuple, ApiCommand, ApiResult } from "./api-contract";
import {
  applyUiStatePatch,
  buildThreadUnreadCounts,
  reconcileShallowRecord,
  scopesForRefresh,
  type UiStatePatchOptions,
  type UiStateScope,
} from "./ui-state-sync";
import { streamingMessages, type StreamingMessageSnapshot } from "./streaming-message-store";
import { mergeHydratedRows, mergeThreadActivities } from "./bootstrap-hydration";
import { eventRetryDelay, type EventSubscription } from "./web-event-stream";
import { APP_DISPLAY_NAME } from "./branding";
import { resolveThemeColor, syncDocumentThemeColor } from "./theme-color";
import startupLogo from "../public/lantor-icon-v2.png";
import "../public/startup.css";
import {
  isAppModal,
  resolveAppModalHistoryPop,
  shouldPopAppModalHistory,
  shouldReplaceActiveAppModalHistory,
  type AppModal,
} from "./app-modal-history";
import {
  initialNavigationState,
  navigate,
  type ActiveTab,
  type ChannelThreadMemory,
  type HistoryMode,
  type NavigationAction,
} from "./navigation";
import type { AgentPerformance } from "./components/AgentDetailDrawer";
import { AgentFormModal } from "./components/AgentFormModal";
import { randomDylanAvatarSpec } from "./avatar-utils";
import { ChannelAgentsModal } from "./components/ChannelAgentsModal";
import { ChannelSettingsModal } from "./components/ChannelSettingsModal";
import { ConfirmModal } from "./components/ConfirmModal";
import { Conversation } from "./components/Conversation";
import { CreateChannelModal } from "./components/CreateChannelModal";
import { MobileBottomNav } from "./components/MobileBottomNav";
import {
  buildActivityFeedItems,
  buildOwnerMentionHandles,
  countActivityFeedUnread,
} from "./activity-feed";
import {
  enrichActiveTopics,
  fallbackTopicsFromBootstrap,
  type EnrichedTopic,
} from "./topics";
import { OwnerProfileModal, ownerProfileToForm, type OwnerProfileForm } from "./components/OwnerProfileModal";
import { DEFAULT_WATCHED_APPS } from "./components/AgentTools";
import { NeedsYouModal } from "./components/NeedsYouModal";
import { WorkspaceSwitcher, type WorkspaceViewId } from "./components/WorkspaceSwitcher";
import {
  PinpointOverlay,
  type PinpointSession,
  type PinpointSubmitPayload,
} from "./components/PinpointOverlay";
import { PinpointContext, type PinpointContextSnapshot } from "./pinpoint";
import { FleetIsland, type FleetPlacement } from "./components/FleetIsland";
import { deriveFleetSnapshot, type FleetEntry } from "./fleet-status";
import { useMobileViewport } from "./hooks/useMobileViewport";
import { useSyncedPreference } from "./hooks/useSyncedPreference";

const AgentDetailDrawer = lazy(() =>
  import("./components/AgentDetailDrawer").then((module) => ({ default: module.AgentDetailDrawer })),
);
const ActivityFeedModal = lazy(() =>
  import("./components/ActivityFeedModal").then((module) => ({ default: module.ActivityFeedModal })),
);
const TopicsModal = lazy(() =>
  import("./components/TopicsModal").then((module) => ({ default: module.TopicsModal })),
);
const ArtifactReader = lazy(() =>
  import("./components/ArtifactReader").then((module) => ({ default: module.ArtifactReader })),
);
const GithubInboxModal = lazy(() =>
  import("./components/GithubInboxModal").then((module) => ({ default: module.GithubInboxModal })),
);
const SearchModal = lazy(() =>
  import("./components/SearchModal").then((module) => ({ default: module.SearchModal })),
);
import { DecisionStore, DecisionStoreContext, deriveNeedsYou } from "./decisions";
import { CliVersionStore, CliVersionStoreContext } from "./cli-versions";
import {
  AgentContextStore,
  AgentContextStoreContext,
  formatContextLimitInput,
  latestContextTokens,
  parseContextLimitTokens,
} from "./agent-context";
import { disablePush, isPushTarget, OPEN_TARGET_MESSAGE, parseOpenTargetHash, setAppBadge, syncPushSubscription, type PushTarget } from "./web-push";
import { SettingsModal, type ChatTextSize, type FontPreset, type ThemePreference } from "./components/SettingsModal";
import { Sidebar, type ChannelSortMode } from "./components/Sidebar";
import { ThreadPanel } from "./components/ThreadPanel";
import { WebAppStatus } from "./components/WebAppStatus";
import { clearWebSignInMarker, isWebSessionExpired, isWebSigningOut, signOutWebAccess, subscribeWebSession } from "./web-session";
import { followVisualViewport } from "./visual-viewport";
import { insertTranscript } from "./voice-input";
import {
  initTouchBridge,
  nextChannelTabForSwipe,
  subscribeTouchGestures,
} from "./touch-bridge";
import { ThreadPagePrefetches } from "./thread-page-prefetch";
import {
  clearGithubInboxDetails,
  notifyGithubInboxDetailsUpdated,
  seedGithubInboxDetails,
  snapshotGithubInboxDetails,
  subscribeGithubInboxDetails,
  updateGithubInboxDetailHeadSha,
} from "./github-inbox-details";
import {
  clearGithubOverviewCache,
  invalidateCachedGithubOverview,
  restoreGithubOverviews,
  snapshotGithubOverviews,
  subscribeGithubOverviewCache,
} from "./github-overview-cache";
import {
  appShellVersion, clearResumeSnapshot, isHomeScreenApp, loadResumeSnapshot, rememberRecent, saveResumeSnapshot,
  workspaceForResume,
  type ResumeRecent,
} from "./resume-cache";
import { channelPositionsSnapshot, restoreChannelPositions } from "./channel-reading-position";
import {
  addBackSwipeSample, backSwipeReleaseVelocity, backSwipeTransform, BACK_SWIPE_EDGE_PX, BACK_SWIPE_MAX_VERTICAL_PX,
  BACK_SWIPE_MIN_HORIZONTAL_PX, BACK_SWIPE_PEEK_PX, BACK_SWIPE_SETTLE_MS, completesBackSwipe, MOBILE_NAVIGATION_MS,
  mobileNavEase, prefersReducedMotion, type BackSwipePage, type BackSwipeSample, type BackSwipeSurface,
} from "./mobile-back-swipe";
import { isServerUnreachable, serverUnreachableMessage, subscribeServerReachability } from "./web-reachability";
import { useWebOnline } from "./hooks/useWebOnline";
import { useVisibleChannelRead } from "./hooks/useVisibleChannelRead";
import { useVisibleThreadRead } from "./hooks/useVisibleThreadRead";
import { clearAllComposerDrafts, loadComposerDrafts, useRememberedComposerDrafts, type ComposerDraftScope } from "./composer-drafts";
import { THREAD_PAGE_REPLIES, mergeThreadReplyStart, repliesInLoadedRun, threadPageRequest, type ThreadReplyStart } from "./thread-pages";
import type { ChannelReadLocation } from "./hooks/useChannelMessageScroll";
import { UnreadBadge } from "./components/UnreadBadge";
import { isProgressOnlyMessage, messageHasVisibleContent } from "./message-grouping";
import { messageReferenceLocation, type MessageReferenceKind } from "./message-references";
import { shouldDismissOnEscape } from "./escape-dismiss";
import { handOffSentImagePreviews } from "./sent-image-previews";
import { buildThreadReplySummaries } from "./thread-reply-summaries";
import {
  ACTIVE_RUN_STATUSES,
  Agent,
  AgentActivity,
  AgentForm,
  AgentRun,
  AgentWorkItem,
  AntigravityCapabilities,
  Artifact,
  Bootstrap,
  Channel,
  ChannelMessagePage,
  ChannelMember,
  ChannelWikiSearchHit,
  DraftAttachment,
  EMPTY_AGENT_FORM,
  ActivityFeedItem,
  ActiveTopic,
  Message,
  MessageAttachment,
  normalizeAntigravityReasoningEffortForModel,
  normalizeCodexReasoningEffortForModel,
  RUNTIME_PRESETS,
  splitAntigravityLegacyModel,
  Reminder,
  RuntimeCheck,
  SavedMessage,
  GithubInbox,
  GithubInboxItem,
  GithubInboxRepositoryPreferences,
  SearchResult,
  SearchScope,
  SearchTimeRange,
  Task,
  Decision,
  ThreadActivity,
  ThreadMessagePage,
} from "./types";
import { agentRequestSourceLabel, firstLines, formatTime, isDmChannelName, visibleChannelDescription } from "./ui-utils";
import { markdownPreviewText } from "./markdown-preview";
import { loadGithubReferences } from "./github-references";
import {
  createPerfDraft,
  initPerfTelemetry,
  recordPerfCommit,
  shouldEnablePerfTelemetry,
  waitForPerfCommit,
} from "./perf";
import {
  applyBackendEvent,
  applyBackendEvents,
  applyOptimisticMutation,
  applySnapshot,
  mergeMessages,
  parseBackendEventPayload,
  reconcileHydratedMessageDelta,
  reconcileHydration,
  reconcileThreadHydration,
  type MessageDelta,
  type UiBackendEvent,
} from "./state-sync";
import "@fontsource-variable/space-grotesk";
import "./allo.css";
import "@fontsource/space-mono/400.css";
import "@fontsource/space-mono/700.css";
import "./styles.css";

type BenchmarkCommit = {
  id: string;
  phase: string;
  actualDuration: number;
  baseDuration: number;
  startTime: number;
  commitTime: number;
};

declare global {
  interface Window {
    __LANTOR_BENCH_PROFILER__?: {
      commits: BenchmarkCommit[];
      reset: () => void;
    };
  }
}

function shouldEnableBenchProfiler() {
  if (typeof window === "undefined") return false;
  const params = new URLSearchParams(window.location.search);
  return params.has("lantorBenchProfiler") || window.localStorage.getItem("lantor:bench-profiler") === "1";
}

function ensureBenchProfilerStore() {
  if (!window.__LANTOR_BENCH_PROFILER__) {
    window.__LANTOR_BENCH_PROFILER__ = {
      commits: [],
      reset() {
        this.commits = [];
      },
    };
  }
  return window.__LANTOR_BENCH_PROFILER__;
}

const recordBenchCommit: ProfilerOnRenderCallback = (id, phase, actualDuration, baseDuration, startTime, commitTime) => {
  ensureBenchProfilerStore().commits.push({
    id,
    phase,
    actualDuration,
    baseDuration,
    startTime,
    commitTime,
  });
};

initPerfTelemetry();

const recordAppCommit: ProfilerOnRenderCallback = (id, phase, actualDuration, baseDuration, startTime, commitTime) => {
  recordPerfCommit(actualDuration, commitTime);
  if (shouldEnableBenchProfiler()) {
    recordBenchCommit(id, phase, actualDuration, baseDuration, startTime, commitTime);
  }
};

const ACTIVITY_PHASE_LABELS: Record<string, string> = {
  thinking: "Thinking",
  command: "Running command",
  file_edit: "Editing file",
  runtime: "Status",
  work: "Working",
  profile: "Profile",
  acting: "Working",
  tools: "Using tools",
  error: "Error",
  event: "Working",
  message: "Working",
  task: "Working",
  event_error: "Error",
  run_error: "Error",
  run_retry: "Retrying",
};

const LEGACY_DEFAULT_THREAD_PANEL_WIDTH = 420;
const DEFAULT_THREAD_PANEL_WIDTH = 560;
const MIN_THREAD_PANEL_WIDTH = 320;
const LEGACY_DEFAULT_AGENT_DRAWER_WIDTH = 420;
const DEFAULT_AGENT_DRAWER_WIDTH = 560;
const MIN_AGENT_DRAWER_WIDTH = 420;
const DEFAULT_SIDEBAR_WIDTH = 292;
const MIN_SIDEBAR_WIDTH = 240;
const MAX_SIDEBAR_WIDTH = 460;
const MIN_CONVERSATION_WIDTH = 480;
const MIN_AGENT_DETAIL_CONVERSATION_WIDTH = 360;
const COMPACT_LAYOUT_BREAKPOINT = 1100;
const MIN_COMPACT_CONTENT_WIDTH = 320;
const MIN_COMPACT_SIDEBAR_VISIBLE_WIDTH = 220;
const MOBILE_BREAKPOINT = 760;
const UI_REFRESH_DEBOUNCE_MS = 80;
const UI_STATE_REFRESH_MIN_INTERVAL_MS = 500;
const UI_RECONCILE_INTERVAL_MS = 60_000;
// Never leave "Updating…" up indefinitely when a catch-up request hangs.
const RESUME_SYNC_MAX_MS = 20_000;
const EPHEMERAL_FLUSH_FALLBACK_MS = 80;
const CHANNEL_PREVIEW_HYDRATION_DELAY_MS = 200;
const MAX_ATTACHMENT_MIB = 64;
const MAX_ATTACHMENT_BYTES = MAX_ATTACHMENT_MIB * 1024 * 1024;
const OLDER_CHANNEL_MESSAGES_PAGE_SIZE = 40;
// Terminal transitions bypass the ephemeral buffer (issue #82). Codex/Claude
// finish as "exited"; startup recovery marks orphaned runs "unknown".
const RUN_TERMINAL_STATUSES = new Set(["exited", "failed", "cancelled", "unknown", "completed", "stopped"]);
const DEFAULT_OWNER_DISPLAY_NAME = "Me";
const DEFAULT_OWNER_AVATAR = "dicebear:dylan:owner";
const DEFAULT_OWNER_DESCRIPTION = "local owner";
const ACTIVE_CHANNEL_STORAGE_KEY = "lantor.activeChannelId";
const CHANNEL_THREAD_MEMORY_STORAGE_KEY = "lantor.channelThreadMemory";
const THREAD_PANEL_WIDTH_STORAGE_KEY = "lantor.threadPanelWidth";
const THREAD_LAYOUT_MODE_STORAGE_KEY = "lantor.threadLayoutMode";
const AGENT_DRAWER_WIDTH_STORAGE_KEY = "lantor.agentDrawerWidth";
const SIDEBAR_WIDTH_STORAGE_KEY = "lantor.sidebarWidth";
const THEME_PREFERENCE_STORAGE_KEY = "lantor.themePreference";
const CHAT_TEXT_SIZE_STORAGE_KEY = "lantor.chatTextSize";
const FONT_PRESET_STORAGE_KEY = "lantor.fontPreset";
const CHANNEL_SORT_STORAGE_KEY = "lantor.sidebarChannelSort";
const SHOW_IMAGE_THUMBNAILS_STORAGE_KEY = "lantor.showImageThumbnails";
const CHAT_TEXT_SIZE_OPTIONS: ChatTextSize[] = ["compact", "default", "large", "xlarge"];
const UI_TYPE_SCALE: Record<ChatTextSize, Record<string, string>> = {
  compact: {
    "--type-size-caption": "10px",
    "--type-size-meta": "11px",
    "--type-size-body": "13px",
    "--type-size-message": "14px",
    "--type-size-control": "16px",
    "--type-size-title": "17px",
    "--type-size-display": "20px",
  },
  default: {
    "--type-size-caption": "11px",
    "--type-size-meta": "12px",
    "--type-size-body": "14px",
    "--type-size-message": "15px",
    "--type-size-control": "16px",
    "--type-size-title": "18px",
    "--type-size-display": "21px",
  },
  large: {
    "--type-size-caption": "12px",
    "--type-size-meta": "13px",
    "--type-size-body": "15px",
    "--type-size-message": "16px",
    "--type-size-control": "17px",
    "--type-size-title": "19px",
    "--type-size-display": "22px",
  },
  xlarge: {
    "--type-size-caption": "13px",
    "--type-size-meta": "14px",
    "--type-size-body": "16px",
    "--type-size-message": "17px",
    "--type-size-control": "18px",
    "--type-size-title": "20px",
    "--type-size-display": "23px",
  },
};

type ConfirmRequest = {
  title: string;
  body: string;
  confirmLabel: string;
  onConfirm: () => Promise<void> | void;
};

type AppHistoryState = {
  __lantorUiHistory?: true;
  __lantorMobileUi?: true;
  index: number;
  activeChannelId: string | null;
  activeThreadId: string | null;
  activeTab: ActiveTab;
  showThread: boolean;
  showMobileSidebar: boolean;
  selectedAgentId: string | null;
  activeModal: AppModal | null;
  focusedMessageId: string | null;
};

type AppErrorBoundaryState = {
  error: Error | null;
  info: ErrorInfo | null;
};

function phaseForActivity(kind: string) {
  return ACTIVITY_PHASE_LABELS[kind] ?? "Active";
}

function timestampSortValue(value: string) {
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

function compareActivityFeedItems(left: ActivityFeedItem, right: ActivityFeedItem) {
  if (left.unread !== right.unread) return left.unread ? -1 : 1;
  return timestampSortValue(right.timestamp) - timestampSortValue(left.timestamp);
}

function isTextInput(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  return ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || target.isContentEditable;
}

function isActionControl(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(target.closest("button, a, [role='button'], [role='tab'], .mobile-bottom-nav"));
}

function isMobileViewport() {
  return window.innerWidth <= MOBILE_BREAKPOINT;
}

function isCompactDesktopViewport() {
  return window.innerWidth > MOBILE_BREAKPOINT && window.innerWidth <= COMPACT_LAYOUT_BREAKPOINT;
}

function isAppHistoryState(value: unknown): value is AppHistoryState {
  if (!value || typeof value !== "object") return false;
  const state = value as Record<string, unknown>;
  return (state.__lantorUiHistory === true || state.__lantorMobileUi === true)
    && typeof state.index === "number"
    && (state.activeChannelId === undefined || state.activeChannelId === null || typeof state.activeChannelId === "string")
    && (state.activeThreadId === undefined || state.activeThreadId === null || typeof state.activeThreadId === "string")
    && (
      state.activeTab === undefined
      || state.activeTab === "chat"
      || state.activeTab === "tasks"
      || state.activeTab === "github"
      || state.activeTab === "wiki"
    )
    && typeof state.showThread === "boolean"
    && typeof state.showMobileSidebar === "boolean"
    && (state.selectedAgentId === null || typeof state.selectedAgentId === "string")
    && (state.focusedMessageId === undefined || state.focusedMessageId === null || typeof state.focusedMessageId === "string")
    && (state.activeModal === null || isAppModal(state.activeModal));
}

function appHistoryKey(state: AppHistoryState) {
  return [
    state.activeChannelId ?? "",
    state.activeThreadId ?? "",
    state.activeTab,
    state.showThread ? "thread" : "conversation",
    state.showMobileSidebar ? "sidebar" : "content",
    state.selectedAgentId ?? "",
    state.activeModal ?? "",
    state.focusedMessageId ?? "",
  ].join("|");
}

function errorMessage(err: unknown, fallback: string) {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string" && err.trim()) return err;
  return fallback;
}

function BootSplash({ appError, onRetry }: { appError: string | null; onRetry: () => void }) {
  const online = useWebOnline();

  return (
    <div className={`boot ${online ? "" : "offline"}`} aria-label="Starting Lantor">
      <div className="boot-panel">
        <div className="boot-symbol" aria-hidden="true">
          <img className="boot-logo" src={startupLogo} width="124" height="124" alt="" />
        </div>
        <div className="boot-copy">
          <strong>{APP_DISPLAY_NAME}</strong>
          {!online ? <div className="boot-offline" role="status">You’re offline. Connect to open Lantor.</div> : !appError ? (
            <div className="boot-status" role="status">
              <span>Opening your workspace</span>
              <span className="boot-pips" aria-hidden="true"><i /><i /><i /></span>
            </div>
          ) : null}
        </div>
        {appError && online ? (
          <div className="boot-error" role="alert">
            <p>{appError}</p>
            <button type="button" onClick={onRetry}>
              Retry
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

class AppErrorBoundary extends Component<{ children: ReactNode }, AppErrorBoundaryState> {
  state: AppErrorBoundaryState = { error: null, info: null };

  static getDerivedStateFromError(error: Error): AppErrorBoundaryState {
    return { error, info: null };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`${APP_DISPLAY_NAME} hit a problem`, error, info);
    reportClientCrash(error, info.componentStack, "render");
    this.setState({ info });
  }

  render() {
    if (!this.state.error) return this.props.children;
    const details = [
      this.state.error.stack || this.state.error.message,
      this.state.info?.componentStack,
    ].filter(Boolean).join("\n\n");

    return (
      <main className="fatal-shell">
        <section className="fatal-card" role="alert">
          <p className="eyebrow">{APP_DISPLAY_NAME} hit a problem</p>
          <h1>This screen stopped working</h1>
          <p>
            The backend is still running. Reload the app to recover; the details below are kept
            visible so this does not become a blank window, and were also recorded in the activity log.
          </p>
          <div className="fatal-actions">
            <button type="button" onClick={() => window.location.reload()}>Reload {APP_DISPLAY_NAME}</button>
          </div>
          <pre>{details}</pre>
        </section>
      </main>
    );
  }
}

function maxRightPanelWidth(
  sidebarWidth: number,
  minPanelWidth: number,
  capToViewport = true,
  minConversationWidth = MIN_CONVERSATION_WIDTH,
) {
  if (isMobileViewport()) return minPanelWidth;
  if (isCompactDesktopViewport()) {
    const availableWidth = Math.max(minPanelWidth, window.innerWidth - MIN_COMPACT_SIDEBAR_VISIBLE_WIDTH);
    return capToViewport
      ? Math.max(minPanelWidth, Math.min(Math.floor(window.innerWidth * (2 / 3)), availableWidth))
      : availableWidth;
  }
  const contentWidth = Math.max(0, window.innerWidth - sidebarWidth);
  const preserveConversationMax = contentWidth - minConversationWidth;
  const viewportMax = Math.floor(window.innerWidth * (2 / 3));
  const maxWidth = capToViewport
    ? Math.min(viewportMax, preserveConversationMax)
    : preserveConversationMax;
  return Math.max(minPanelWidth, maxWidth);
}

function maxThreadPanelWidth(sidebarWidth = DEFAULT_SIDEBAR_WIDTH) {
  return maxRightPanelWidth(sidebarWidth, MIN_THREAD_PANEL_WIDTH, false);
}

function maxAgentDrawerWidth(sidebarWidth = DEFAULT_SIDEBAR_WIDTH) {
  return maxRightPanelWidth(
    sidebarWidth,
    MIN_AGENT_DRAWER_WIDTH,
    true,
    MIN_AGENT_DETAIL_CONVERSATION_WIDTH,
  );
}

function matchesSearchTime(value: string | null, range: SearchTimeRange) {
  if (range === "any" || !value) return true;
  const timestamp = new Date(value).getTime();
  if (Number.isNaN(timestamp)) return true;
  const now = Date.now();
  if (range === "today") {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    return timestamp >= start.getTime();
  }
  const days = range === "7d" ? 7 : 30;
  return now - timestamp <= days * 24 * 60 * 60 * 1000;
}

function searchTimeRangeStart(range: SearchTimeRange) {
  if (range === "any") return null;
  if (range === "today") {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    return start.toISOString();
  }
  const days = range === "7d" ? 7 : 30;
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

function searchScopeAllows(scope: SearchScope, kind: SearchScope) {
  return scope === "all" || scope === kind;
}

function clientId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  // randomUUID requires a secure context; LAN HTTP clients still have
  // getRandomValues. Message identities must also be valid UUIDs there.
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function draftAttachmentFromFile(file: File): DraftAttachment {
  return {
    id: `${file.name}-${file.size}-${file.lastModified}-${clientId()}`,
    file,
    original_name: file.name,
    mime_type: file.type || "application/octet-stream",
    size_bytes: file.size,
  };
}

type ComposerDraftState = {
  text: string;
  attachments: DraftAttachment[];
};

const EMPTY_COMPOSER_DRAFT: ComposerDraftState = {
  text: "",
  attachments: [],
};

function isEmptyComposerDraft(draft: ComposerDraftState) {
  return draft.text.length === 0 && draft.attachments.length === 0;
}

function restoredComposerDrafts(scope: ComposerDraftScope): Record<string, ComposerDraftState> {
  return Object.fromEntries(Object.entries(loadComposerDrafts(scope))
    .map(([id, text]) => [id, { text, attachments: [] }]));
}

function updateComposerDraftRecord(
  current: Record<string, ComposerDraftState>,
  key: string | null | undefined,
  updater: (draft: ComposerDraftState) => ComposerDraftState,
) {
  if (!key) return current;
  const previous = current[key] ?? EMPTY_COMPOSER_DRAFT;
  const nextDraft = updater(previous);
  const next = { ...current };
  if (isEmptyComposerDraft(nextDraft)) {
    delete next[key];
  } else {
    next[key] = nextDraft;
  }
  return next;
}

function loadChannelThreadMemory(): ChannelThreadMemory {
  try {
    const raw = window.localStorage.getItem(CHANNEL_THREAD_MEMORY_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>)
        .filter(([channelId, threadId]) => channelId && (threadId === null || typeof threadId === "string")),
    ) as ChannelThreadMemory;
  } catch {
    return {};
  }
}

function getStoredActiveChannelId() {
  return window.localStorage.getItem(ACTIVE_CHANNEL_STORAGE_KEY)?.trim() ?? "";
}

function getStoredNumber(key: string, fallback: number) {
  const stored = window.localStorage.getItem(key);
  return stored ? Number(stored) : fallback;
}

function getStoredThemePreference(): ThemePreference {
  const stored = window.localStorage.getItem(THEME_PREFERENCE_STORAGE_KEY);
  return stored === "light" || stored === "dark" || stored === "auto" ? stored : "auto";
}

function getStoredChatTextSize(): ChatTextSize {
  const stored = window.localStorage.getItem(CHAT_TEXT_SIZE_STORAGE_KEY);
  return CHAT_TEXT_SIZE_OPTIONS.includes(stored as ChatTextSize) ? stored as ChatTextSize : "default";
}

function parseFontPreset(value: string | null | undefined): FontPreset | null {
  return value === "space-grotesk" || value === "allo" || value === "system" ? value : null;
}

function parseChannelSort(value: string | null | undefined): ChannelSortMode | null {
  return value === "name" || value === "recent" ? value : null;
}

function getStoredShowImageThumbnails() {
  return window.localStorage.getItem(SHOW_IMAGE_THUMBNAILS_STORAGE_KEY) !== "false";
}

function defaultAgentWorkspace(handle: string) {
  const normalized = handle.trim().replace(/^@/, "").replace(/[^A-Za-z0-9_-]/g, "-");
  return normalized ? `~/Library/Application Support/Lantor/agents/${normalized}` : "";
}

function newAgentDraft(): AgentForm {
  return {
    ...EMPTY_AGENT_FORM,
    avatar: randomDylanAvatarSpec("new-agent"),
  };
}

function normalizeAgentHandle(value: string) {
  const cleaned = value
    .trim()
    .replace(/^@/, "")
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const withLeadingLetter = /^[A-Za-z]/.test(cleaned)
    ? cleaned
    : cleaned
      ? `Agent-${cleaned}`
      : "Agent";
  return withLeadingLetter.length === 1 ? `${withLeadingLetter}Agent` : withLeadingLetter;
}

function availableAgentHandle(preferred: string, agents: Agent[], currentAgentId?: string) {
  const base = normalizeAgentHandle(preferred);
  const existing = new Set(
    agents
      .filter((agent) => agent.id !== currentAgentId)
      .map((agent) => agent.handle.toLowerCase()),
  );
  if (!existing.has(base.toLowerCase())) return base;
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const suffixText = String(suffix);
    const next = `${base.slice(0, Math.max(1, 32 - suffixText.length))}${suffixText}`;
    if (!existing.has(next.toLowerCase())) return next;
  }
  return `${base.slice(0, 24)}${Date.now().toString().slice(-8)}`;
}

function numericMetadata(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function percentile(values: number[], ratio: number) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1);
  return sorted[index];
}

function budgetMicrosFromForm(value: string) {
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.round(parsed * 1_000_000);
}

function budgetUsdFromMicros(value: number) {
  return value > 0 ? (value / 1_000_000).toFixed(2) : "";
}

function buildAgentPerformance(activities: AgentActivity[], runs: AgentRun[]): AgentPerformance {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const recent = activities.filter((activity) => {
    const timestamp = new Date(activity.created_at).getTime();
    return Number.isNaN(timestamp) || timestamp >= cutoff;
  });
  const recentRuns = runs.filter((run) => {
    const timestamp = new Date(run.started_at).getTime();
    return Number.isNaN(timestamp) || timestamp >= cutoff;
  });
  const firstTokenMs = recent
    .map((activity) => numericMetadata(activity.metadata.first_token_ms))
    .filter((value): value is number => value !== null);
  const finishedTurns = recent.filter((activity) =>
    activity.phase === "runtime" &&
    ["Completed", "Failed", "Stopped"].includes(activity.title || activity.summary));
  const turnDurations = finishedTurns
    .filter((activity) => activity.status === "success")
    .map((activity) => numericMetadata(activity.metadata.duration_ms))
    .filter((value): value is number => value !== null);
  const failedTurns = finishedTurns.filter((activity) => activity.status === "error").length;
  const completedTurns = finishedTurns.filter((activity) => activity.status === "success").length;
  const activeTurns = recent.filter((activity) =>
    activity.phase === "runtime" &&
    activity.status === "active" &&
    (activity.title === "Started working" || activity.summary === "Started working")).length;
  const turns = completedTurns + failedTurns + activeTurns;
  const inputTokens = recentRuns.reduce((total, run) => total + (run.input_tokens || 0), 0);
  const outputTokens = recentRuns.reduce((total, run) => total + (run.output_tokens || 0), 0);
  const costMicros = recentRuns.reduce((total, run) => total + (run.cost_micros || 0), 0);

  return {
    windowLabel: "Last 24h",
    turns,
    completedTurns,
    failedTurns,
    activeTurns,
    p50FirstTokenMs: percentile(firstTokenMs, 0.5),
    p95FirstTokenMs: percentile(firstTokenMs, 0.95),
    p50TurnMs: percentile(turnDurations, 0.5),
    p95TurnMs: percentile(turnDurations, 0.95),
    errorRate: completedTurns + failedTurns === 0 ? 0 : failedTurns / (completedTurns + failedTurns),
    inputTokens,
    outputTokens,
    costMicros,
  };
}

function App() {
  const [bootReady, setBootReady] = useState(false);
  const [backendEventStartCursor, setBackendEventStartCursor] = useState<number | null>(null);
  const startupSplashCompletedRef = useRef(false);
  const uiEventCursorRef = useRef<number | null>(null);
  const [data, setData] = useState<Bootstrap | null>(null);
  const setEphemeralData = useCallback((update: (current: Bootstrap | null) => Bootstrap | null) => {
    startTransition(() => {
      setData(update);
    });
  }, []);
  // The history effect records the intent id it wrote; steps dispatched
  // after that open a new intent. withHistoryMode sets the override.
  const historyWrittenIdRef = useRef(0);
  const historyModeOverrideRef = useRef<HistoryMode | undefined>(undefined);
  const [navigation, dispatchNavigationInput] = useReducer(
    navigate,
    null,
    () => initialNavigationState({
      activeChannelId: getStoredActiveChannelId(),
      channelThreadMemory: loadChannelThreadMemory(),
      showMobileSidebar: isMobileViewport(),
    }),
  );
  const { activeChannelId, activeThreadId, activeTab, channelThreadMemory } = navigation;
  const dispatchNavigation = useCallback((action: NavigationAction, historyMode?: HistoryMode) => {
    dispatchNavigationInput({
      action,
      writtenHistoryId: historyWrittenIdRef.current,
      historyMode: historyMode ?? historyModeOverrideRef.current,
    });
  }, []);
  /** Runs `run` with its navigation steps writing history as `mode`. */
  function withHistoryMode(mode: HistoryMode | undefined, run: () => void) {
    const previous = historyModeOverrideRef.current;
    historyModeOverrideRef.current = mode ?? previous;
    try {
      run();
    } finally {
      historyModeOverrideRef.current = previous;
    }
  }
  const switchTab = useCallback((tab: ActiveTab) => dispatchNavigation({ type: "switchTab", tab }), []);
  // Backend event subscriptions are long-lived; refresh callbacks must read the
  // latest channel instead of the value captured when the listener was created.
  const activeChannelIdRef = useRef(activeChannelId);
  const [rootComposerDrafts, setRootComposerDrafts] = useState<Record<string, ComposerDraftState>>(() => restoredComposerDrafts("channel"));
  const [replyComposerDrafts, setReplyComposerDrafts] = useState<Record<string, ComposerDraftState>>(() => restoredComposerDrafts("thread"));
  useRememberedComposerDrafts(rootComposerDrafts, replyComposerDrafts);
  const [taskTitleDrafts, setTaskTitleDrafts] = useState<Record<string, string>>({});
  const [searchQuery, setSearchQuery] = useState("");
  const [searchScope, setSearchScope] = useState<SearchScope>("all");
  const [searchTimeRange, setSearchTimeRange] = useState<SearchTimeRange>("any");
  const [messageSearchResults, setMessageSearchResults] = useState<Message[]>([]);
  const [messageSearchLoading, setMessageSearchLoading] = useState(false);
  const [wikiSearchResults, setWikiSearchResults] = useState<ChannelWikiSearchHit[]>([]);
  const [activityFeedSnapshotVersion, setActivityFeedSnapshotVersion] = useState(0);
  const [newChannel, setNewChannel] = useState("");
  const [newChannelNameSubmitError, setNewChannelNameSubmitError] = useState<string | null>(null);
  const [newChannelAgentIds, setNewChannelAgentIds] = useState<Set<string>>(() => new Set());
  const [channelNameDraft, setChannelNameDraft] = useState("");
  const [channelDescriptionDraft, setChannelDescriptionDraft] = useState("");
  const [ownerProfileDraft, setOwnerProfileDraft] = useState<OwnerProfileForm>({
    displayName: DEFAULT_OWNER_DISPLAY_NAME,
    avatar: DEFAULT_OWNER_AVATAR,
    description: DEFAULT_OWNER_DESCRIPTION,
  });
  const [agentDraft, setAgentDraft] = useState<AgentForm>(() => newAgentDraft());
  const [editingAgentId, setEditingAgentId] = useState<string | null>(null);
  const [agentEdit, setAgentEdit] = useState<AgentForm>(EMPTY_AGENT_FORM);
  const selectedAgentId = navigation.selectedAgentId;
  const activeAppModal = navigation.activeModal;
  const showMobileSidebar = navigation.showMobileSidebar;
  const showThread = navigation.threadRequested && Boolean(activeThreadId);
  const [showCreateChannelModal, setShowCreateChannelModal] = useState(false);
  const [showChannelSettingsModal, setShowChannelSettingsModal] = useState(false);
  const [showChannelAgentsModal, setShowChannelAgentsModal] = useState(false);
  const [showCreateAgentModal, setShowCreateAgentModal] = useState(false);
  const mobileViewport = useMobileViewport();
  const [compactDesktop, setCompactDesktop] = useState(() => (
    typeof window !== "undefined"
      && typeof window.matchMedia === "function"
      && window.matchMedia("(min-width: 761px) and (max-width: 1100px)").matches
  ));
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(min-width: 761px) and (max-width: 1100px)");
    const sync = () => setCompactDesktop(media.matches);
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);
  const [returnToCreateChannelAfterAgent, setReturnToCreateChannelAfterAgent] = useState(false);
  const [createChannelSubmitting, setCreateChannelSubmitting] = useState(false);
  const createChannelSubmittingRef = useRef(false);
  const createChannelOpenedFromMobileHomeRef = useRef(false);
  const createAgentOpenedFromMobileHomeRef = useRef(false);
  const showSearchModal = activeAppModal === "search";
  const showActivityFeedModal = activeAppModal === "activity";
  const showTopicsModal = activeAppModal === "topics";
  const showNeedsYouModal = activeAppModal === "needs";
  const showGithubInboxModal = activeAppModal === "github";
  /** A GitHub inbox thread, or a pull request or issue, to show in its channel's GitHub tab. */
  const [githubPanelFocus, setGithubPanelFocus] = useState<
    | { channelId: string; nonce: number; threadId: string }
    | { channelId: string; nonce: number; resource: GithubResourceTarget }
    | null
  >(null);
  const githubPanelFocusNonceRef = useRef(0);
  /** Closes `modal` if it is the open panel. */
  function dismissAppModal(modal: AppModal) {
    dispatchNavigation({ type: "closePanel", modal });
  }
  const [showOwnerProfileModal, setShowOwnerProfileModal] = useState(false);
  const [showSettingsModal, setShowSettingsModal] = useState(false);
  const [pinpointSession, setPinpointSession] = useState<PinpointSession | null>(null);
  const pinpointCaptureInFlightRef = useRef(false);
  const openPinpointLiveRef = useRef<() => Promise<void>>(async () => {});
  const openPinpointImageRef = useRef<(src: string, alt: string) => void>(() => {});
  const pinpointTriggerValue = useMemo(() => ({
    openPinpointLive: () => { void openPinpointLiveRef.current(); },
    openPinpointImage: (src: string, alt: string) => { openPinpointImageRef.current(src, alt); },
  }), []);
  const [themePreference, setThemePreference] = useState<ThemePreference>(() => getStoredThemePreference());
  const [chatTextSize, setChatTextSize] = useState<ChatTextSize>(() => getStoredChatTextSize());
  const [showImageThumbnails, setShowImageThumbnails] = useState(() => getStoredShowImageThumbnails());
  const [mobileSidebarFocus, setMobileSidebarFocus] = useState<"home" | "dms">("home");
  const appRef = useRef<HTMLElement | null>(null);
  const backSwipeRef = useRef<{ enabled: boolean; surface: "panel" | "sidebar"; complete: () => void }>({
    enabled: false,
    surface: "sidebar",
    complete: () => {},
  });
  // Set by the edge-swipe effect: slides the open panel out, then runs the
  // navigation. Returns false when it cannot, and the caller navigates itself.
  const slidePanelOutRef = useRef<(navigate: () => void) => boolean>(() => false);
  const [mobileComposerFocused, setMobileComposerFocused] = useState(false);
  const [focusedMessageId, setFocusedMessageId] = useState<string | null>(null);
  const openPushTargetRef = useRef<(target: PushTarget) => void>(() => {});
  const [appError, setAppError] = useState<string | null>(null);
  useEffect(() => {
    const onError = (event: Event) => setAppError((event as CustomEvent<string>).detail);
    window.addEventListener(UI_ERROR_EVENT, onError);
    return () => window.removeEventListener(UI_ERROR_EVENT, onError);
  }, []);
  const [confirmRequest, setConfirmRequest] = useState<ConfirmRequest | null>(null);
  const [artifactViewer, setArtifactViewer] = useState<Artifact | null>(null);
  const referenceNavigationRequestRef = useRef(0);
  const [runtimeChecks, setRuntimeChecks] = useState<Record<string, RuntimeCheck>>({});
  const [antigravityCapabilities, setAntigravityCapabilities] = useState<AntigravityCapabilities | null>(null);
  const antigravityCapsLoadedRef = useRef(false);
  const [threadPanelWidth, setThreadPanelWidth] = useState(() => {
    const value = getStoredNumber(
      THREAD_PANEL_WIDTH_STORAGE_KEY,
      DEFAULT_THREAD_PANEL_WIDTH,
    );
    const maxWidth = maxThreadPanelWidth(DEFAULT_SIDEBAR_WIDTH);
    if (!Number.isFinite(value)) return Math.min(maxWidth, DEFAULT_THREAD_PANEL_WIDTH);
    const preferredWidth = value <= LEGACY_DEFAULT_THREAD_PANEL_WIDTH
      ? DEFAULT_THREAD_PANEL_WIDTH
      : value;
    return Math.min(maxWidth, Math.max(MIN_THREAD_PANEL_WIDTH, preferredWidth));
  });
  // Wide desktop default: Focus mode (thread takes the main column with a
  // clickable `← #channel` breadcrumb). Users can switch to Split view anytime.
  const [threadExpanded, setThreadExpanded] = useState(
    () => window.localStorage.getItem(THREAD_LAYOUT_MODE_STORAGE_KEY) !== "split",
  );
  const [agentDrawerWidth, setAgentDrawerWidth] = useState(() => {
    const value = getStoredNumber(
      AGENT_DRAWER_WIDTH_STORAGE_KEY,
      DEFAULT_AGENT_DRAWER_WIDTH,
    );
    const maxWidth = maxAgentDrawerWidth(DEFAULT_SIDEBAR_WIDTH);
    if (!Number.isFinite(value)) return Math.min(maxWidth, DEFAULT_AGENT_DRAWER_WIDTH);
    const preferredWidth = value <= LEGACY_DEFAULT_AGENT_DRAWER_WIDTH
      ? DEFAULT_AGENT_DRAWER_WIDTH
      : value;
    return Math.min(maxWidth, Math.max(MIN_AGENT_DRAWER_WIDTH, preferredWidth));
  });
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const value = getStoredNumber(
      SIDEBAR_WIDTH_STORAGE_KEY,
      DEFAULT_SIDEBAR_WIDTH,
    );
    return Number.isFinite(value)
      ? Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, value))
      : DEFAULT_SIDEBAR_WIDTH;
  });
  const rootComposerDraft = activeChannelId ? rootComposerDrafts[activeChannelId] ?? EMPTY_COMPOSER_DRAFT : EMPTY_COMPOSER_DRAFT;
  const replyComposerDraft = activeThreadId ? replyComposerDrafts[activeThreadId] ?? EMPTY_COMPOSER_DRAFT : EMPTY_COMPOSER_DRAFT;
  const draft = rootComposerDraft.text;
  const draftAttachments = rootComposerDraft.attachments;
  const replyDraft = replyComposerDraft.text;
  const replyAttachments = replyComposerDraft.attachments;

  useEffect(() => {
    activeChannelIdRef.current = activeChannelId;
  }, [activeChannelId]);

  useEffect(() => {
    if (!focusedMessageId) return;
    const timer = window.setTimeout(() => {
      historyFocusedMessageIdRef.current = null;
      const historyState = isAppHistoryState(window.history.state)
        ? window.history.state
        : null;
      if (historyState?.index === appHistoryIndexRef.current) {
        const nextState = { ...historyState, focusedMessageId: null };
        window.history.replaceState(nextState, "");
        lastAppHistoryKeyRef.current = appHistoryKey(nextState);
      }
      setFocusedMessageId(null);
    }, 2600);
    return () => window.clearTimeout(timer);
  }, [focusedMessageId]);

  useEffect(() => {
    function clampRightPanels() {
      setThreadPanelWidth((current) => Math.min(maxThreadPanelWidth(sidebarWidth), current));
      setAgentDrawerWidth((current) => Math.min(maxAgentDrawerWidth(sidebarWidth), current));
    }

    clampRightPanels();
    window.addEventListener("resize", clampRightPanels);
    return () => window.removeEventListener("resize", clampRightPanels);
  }, [sidebarWidth]);

  const [channelAlertIds, setChannelAlertIds] = useState<Set<string>>(() => new Set());
  const [threadUnreadCounts, setThreadUnreadCounts] = useState<Record<string, number>>({});
  const [dismissedActivityFeedItems, setDismissedActivityFeedItems] = useState<Record<string, string>>({});
  const [readActivityFeedItems, setReadActivityFeedItems] = useState<Record<string, string>>({});
  const [rawActiveTopics, setRawActiveTopics] = useState<ActiveTopic[] | null>(null);
  const [topicsLoading, setTopicsLoading] = useState(false);
  const topicsIncludeArchivedRef = useRef(false);
  const topicsRequestRef = useRef(0);
  const [locallyUnfollowedThreadIds, setLocallyUnfollowedThreadIds] = useState<Set<string>>(() => new Set());
  const [loadingOlderChannelIds, setLoadingOlderChannelIds] = useState<Set<string>>(() => new Set());
  const [exhaustedOlderChannelIds, setExhaustedOlderChannelIds] = useState<Set<string>>(() => new Set());
  // Returning from the background: catching up on what changed meanwhile.
  const [resumeSyncing, setResumeSyncing] = useState(false);
  const knownMessageIdsRef = useRef<Set<string> | null>(null);
  const hydratedMessageIdsRef = useRef<Set<string>>(new Set());
  const hydratedMessageBodiesRef = useRef<Map<string, string>>(new Map());
  // Preview hydration is tracked separately and deliberately never marks
  // `initializedOlderChannelIdsRef`: selecting a channel must still fetch its
  // normal 80-root page before restoring a remembered thread.
  const previewHydratedChannelIdsRef = useRef<Set<string>>(new Set());
  const channelPreviewHydrationStartedRef = useRef(false);
  const pendingMessageHydrationIdsRef = useRef<Set<string>>(new Set());
  const messageHydrationAttemptsRef = useRef<Map<string, number>>(new Map());
  const messageHydrationEpochRef = useRef<Map<string, number>>(new Map());
  const loadedHistoricalMessageIdsRef = useRef<Set<string>>(new Set());
  const activityFeedMessageIdsRef = useRef<Set<string>>(new Set());
  const paginatedChannelIdsRef = useRef<Set<string>>(new Set());
  const initializedOlderChannelIdsRef = useRef<Set<string>>(new Set());
  const olderChannelBeforeSeqRef = useRef<Map<string, number>>(new Map());
  const loadingOlderChannelIdsRef = useRef<Set<string>>(new Set());
  const olderChannelRequestEpochRef = useRef<Map<string, number>>(new Map());
  const pendingChannelRestoreRef = useRef<Set<string>>(new Set());
  const activityFeedRequestRef = useRef(0);
  const messageSearchRequestRef = useRef(0);
  const wikiSearchRequestRef = useRef(0);
  const loadingThreadIdsRef = useRef(new Set<string>());
  const [threadReplyStarts, setThreadReplyStarts] = useState<Record<string, ThreadReplyStart>>({});
  const threadReplyStartsRef = useRef(threadReplyStarts);
  const threadPagePrefetchesRef = useRef(new ThreadPagePrefetches<ThreadMessagePage, ReadonlyMap<string, Message>>());
  const latestMessagesRef = useRef<Message[] | undefined>(undefined);
  // The workspace on screen came from the phone's resume copy, and no
  // bootstrap has replaced it yet (src/resume-cache.ts).
  const [showingResumeCopy, setShowingResumeCopy] = useState(false);
  // The resume copy may be older than the values this device cached.
  const sharedPreferences = showingResumeCopy ? undefined : data?.owner_profile;
  const [fontPreset, setFontPreset] = useSyncedPreference<FontPreset>({
    storageKey: FONT_PRESET_STORAGE_KEY,
    serverValue: sharedPreferences?.font_preset,
    fallback: "system",
    parse: parseFontPreset,
    save: (value) => saveUiPreferences({ fontPreset: value }),
  });
  const [channelSort, setChannelSort] = useSyncedPreference<ChannelSortMode>({
    storageKey: CHANNEL_SORT_STORAGE_KEY,
    serverValue: sharedPreferences?.channel_sort,
    fallback: "name",
    parse: parseChannelSort,
    save: (value) => saveUiPreferences({ channelSort: value }),
  });
  const bootstrappedRef = useRef(false);
  const resumeRecentRef = useRef<ResumeRecent>({ channelIds: [], threadIds: [] });
  // Messages drawn from the copy that no page has loaded again since. The event
  // stream never reports what changed while the page was gone, so the first
  // bootstrap drops those it does not return.
  const resumeCopyMessageIdsRef = useRef(new Set<string>());
  latestMessagesRef.current = data?.messages;
  const [loadingEarlierRepliesThreadId, setLoadingEarlierRepliesThreadId] = useState<string | null>(null);
  const loadingEarlierRepliesThreadIdRef = useRef<string | null>(null);
  const threadJumpRequestRef = useRef<string | null>(null);
  const [threadFindRequest, setThreadFindRequest] = useState(0);
  const agentDetailRequestsRef = useRef(new Map<string, Promise<ApiResult<"load_agent_detail">>>());
  const backendSubscriptionRef = useRef<EventSubscription | null>(null);
  const uiStateScopesRef = useRef(new Set<UiStateScope>());
  const uiStateThreadActivitiesChannelRef = useRef<string | null | undefined>(undefined);
  const uiStateInvalidateAgentDetailsRef = useRef(false);
  const uiStateLoadingScopesRef = useRef(new Set<UiStateScope>());
  const uiStateVersionsRef = useRef(new Map<UiStateScope, number>());
  const uiStatePromiseRef = useRef<Promise<void> | null>(null);
  const uiStateTimerRef = useRef<number | null>(null);
  const uiStateLastStartedRef = useRef(0);
  const refreshTimerRef = useRef<number | null>(null);
  const refreshInFlightRef = useRef(false);
  const refreshPromiseRef = useRef<Promise<void> | null>(null);
  const refreshQueuedRef = useRef(false);
  const refreshInvalidationRef = useRef(0);
  const messageDeltaBufferRef = useRef<Map<string, {
    append: string;
    bodyLength?: number;
    deliveryState: Message["delivery_state"];
  }>>(new Map());
  const optimisticMessagesRef = useRef<Map<string, Message>>(new Map());
  // Channels created locally but not yet reflected by an authoritative bootstrap.
  // Merged back in `refresh()` so an in-flight bootstrap can't drop the new
  // channel and fall the active channel back to another one before the backend
  // catches up. Entries self-evict once bootstrap returns the channel.
  const optimisticChannelsRef = useRef<Map<string, Channel>>(new Map());
  // Channels deleted locally but possibly still present in an in-flight
  // bootstrap. Filtered out in `refresh()` so a stale bootstrap that predates
  // the deletion can't resurrect the channel in the sidebar. Entries self-evict
  // once an authoritative bootstrap no longer returns the channel.
  const optimisticRemovedChannelsRef = useRef<Set<string>>(new Set());
  // Local blob-URL attachments of in-flight sends, keyed by message id.
  const optimisticAttachmentsRef = useRef<Map<string, MessageAttachment[]>>(new Map());
  // Per-message latest-intent sequence for save/unsave, so a late-failing
  // request cannot roll back over a newer toggle for the same message.
  const savedToggleSeqRef = useRef<Map<string, number>>(new Map());
  const pendingSavedToggleOverridesRef = useRef<Map<string, { saved: boolean; entry?: SavedMessage; seq: number }>>(new Map());
  const savedToggleRequestChainsRef = useRef<Map<string, Promise<void>>>(new Map());
  const messageDeltaFlushTimerRef = useRef<number | null>(null);
  // Ephemeral event buffer (issue #82): coalesces high-frequency progress
  // upserts keyed by (kind, id) — latest-wins — and flushes in a single
  // setData on the next animation frame, with an 80 ms fallback for
  // background tabs where rAF is throttled. Semantic events bypass the
  // buffer and apply immediately (see handleBackendEvent).
  const ephemeralActivityBufferRef = useRef<Map<string, AgentActivity>>(new Map());
  const ephemeralRunBufferRef = useRef<Map<string, Omit<AgentRun, "log"> & { log?: string }>>(new Map());
  const ephemeralFlushScheduledRef = useRef(false);
  const ephemeralFlushRafRef = useRef<number | null>(null);
  const ephemeralFlushTimerRef = useRef<number | null>(null);
  const appHistoryReadyRef = useRef(false);
  const appHistoryIndexRef = useRef(0);
  const appHistoryMaxIndexRef = useRef(0);
  const appModalHistoryBackPendingRef = useRef(false);
  const appHistorySnapshotRef = useRef<AppHistoryState | null>(null);
  const lastAppHistoryKeyRef = useRef<string | null>(null);
  const historyFocusedMessageIdRef = useRef<string | null>(null);
  const searchResultThreadIdRef = useRef<string | null>(null);
  const searchResultAgentIdRef = useRef<string | null>(null);
  const [appHistoryIndex, setAppHistoryIndex] = useState(0);
  const [appHistoryMaxIndex, setAppHistoryMaxIndex] = useState(0);
  const appSurfaceStateRef = useRef({
    activeModal: activeAppModal,
    blockingModalOpen: false,
    selectedAgentId,
    showThread,
  });
  appSurfaceStateRef.current = {
    activeModal: activeAppModal,
    blockingModalOpen:
      showCreateChannelModal ||
      showChannelSettingsModal ||
      showChannelAgentsModal ||
      showCreateAgentModal ||
      showOwnerProfileModal ||
      showSettingsModal ||
      Boolean(pinpointSession) ||
      Boolean(confirmRequest) ||
      Boolean(artifactViewer) ||
      Boolean(editingAgentId),
    selectedAgentId,
    showThread,
  };

  useEffect(() => {
    return () => {
      optimisticAttachmentsRef.current.forEach((attachments) => {
        attachments.forEach((attachment) => attachment.local_url && URL.revokeObjectURL(attachment.local_url));
      });
      optimisticAttachmentsRef.current.clear();
      optimisticMessagesRef.current.clear();
      optimisticChannelsRef.current.clear();
      optimisticRemovedChannelsRef.current.clear();
    };
  }, []);

  function setAppHistoryPosition(index: number, maxIndex?: number) {
    const nextMaxIndex = maxIndex ?? Math.max(appHistoryMaxIndexRef.current, index);
    // The history effect reruns on every data change, and on phones it resets
    // the position each run. Setting unchanged state while a transition update
    // to data is pending still schedules a sync render, which re-applies data's
    // later updates into a new object and reruns the effect: React error #185.
    if (index === appHistoryIndexRef.current && nextMaxIndex === appHistoryMaxIndexRef.current) return;
    appHistoryIndexRef.current = index;
    appHistoryMaxIndexRef.current = nextMaxIndex;
    setAppHistoryIndex(index);
    setAppHistoryMaxIndex(nextMaxIndex);
  }

  function buildAppHistoryState(index = appHistoryIndexRef.current): AppHistoryState {
    return {
      __lantorUiHistory: true,
      __lantorMobileUi: true,
      index,
      activeChannelId: activeChannelId || null,
      activeThreadId,
      activeTab,
      showThread,
      showMobileSidebar,
      selectedAgentId,
      activeModal: activeAppModal,
      focusedMessageId: historyFocusedMessageIdRef.current,
    };
  }

  useLayoutEffect(() => {
    appHistorySnapshotRef.current = buildAppHistoryState(appHistoryIndexRef.current);
  });

  async function refreshRuntimeChecks() {
    if (!isTauriRuntime()) {
      setRuntimeChecks({});
      return;
    }
    const entries = await Promise.all(
      Object.keys(RUNTIME_PRESETS).map(async (runtime) => {
        const check = await apiInvoke("check_runtime", { runtime });
        return [runtime, check] as const;
      }),
    );
    setRuntimeChecks(Object.fromEntries(entries));
  }

  async function refreshAntigravityCapabilities(refresh = false) {
    try {
      const caps = await apiInvoke("load_antigravity_capabilities", { refresh });
      antigravityCapsLoadedRef.current = true;
      setAntigravityCapabilities(caps);
    } catch {
      // Static Antigravity presets remain available when the probe is unreachable.
    }
  }

  function initializeChannelMessageHistory(next: Bootstrap) {
    const availableChannelIds = new Set(next.channels.map((channel) => channel.id));
    for (const channelId of Array.from(olderChannelBeforeSeqRef.current.keys())) {
      if (!availableChannelIds.has(channelId)) olderChannelBeforeSeqRef.current.delete(channelId);
    }
    for (const channelId of Array.from(initializedOlderChannelIdsRef.current)) {
      if (!availableChannelIds.has(channelId)) initializedOlderChannelIdsRef.current.delete(channelId);
    }
    for (const channelId of Array.from(previewHydratedChannelIdsRef.current)) {
      if (!availableChannelIds.has(channelId)) previewHydratedChannelIdsRef.current.delete(channelId);
    }
    for (const channelId of Array.from(paginatedChannelIdsRef.current)) {
      if (!availableChannelIds.has(channelId)) paginatedChannelIdsRef.current.delete(channelId);
    }
    let removedLoadingChannel = false;
    for (const channelId of Array.from(loadingOlderChannelIdsRef.current)) {
      if (availableChannelIds.has(channelId)) continue;
      loadingOlderChannelIdsRef.current.delete(channelId);
      olderChannelRequestEpochRef.current.set(
        channelId,
        (olderChannelRequestEpochRef.current.get(channelId) ?? 0) + 1,
      );
      removedLoadingChannel = true;
    }
    if (removedLoadingChannel) {
      setLoadingOlderChannelIds((current) => {
        const filtered = new Set(Array.from(current).filter((channelId) => availableChannelIds.has(channelId)));
        return filtered.size === current.size ? current : filtered;
      });
    }

    const newlyExhaustedChannelIds = new Set<string>();
    const newlyAvailableChannelIds = new Set<string>();
    for (const history of next.channel_message_history) {
      if (initializedOlderChannelIdsRef.current.has(history.channel_id)) continue;
      initializedOlderChannelIdsRef.current.add(history.channel_id);
      if (history.has_more && history.before_seq !== null) {
        olderChannelBeforeSeqRef.current.set(history.channel_id, history.before_seq);
        newlyAvailableChannelIds.add(history.channel_id);
      } else {
        paginatedChannelIdsRef.current.add(history.channel_id);
        newlyExhaustedChannelIds.add(history.channel_id);
      }
    }
    setExhaustedOlderChannelIds((current) => {
      const exhausted = new Set(Array.from(current).filter((channelId) => availableChannelIds.has(channelId)));
      let changed = exhausted.size !== current.size;
      for (const channelId of newlyAvailableChannelIds) {
        if (exhausted.delete(channelId)) changed = true;
      }
      for (const channelId of newlyExhaustedChannelIds) {
        if (exhausted.has(channelId)) continue;
        exhausted.add(channelId);
        changed = true;
      }
      return changed ? exhausted : current;
    });
  }

  function invalidatePendingRefreshResult() {
    refreshInvalidationRef.current += 1;
  }

  async function refresh(includeOptimistic = true, preferredActiveChannelId?: string) {
    const perf = shouldEnablePerfTelemetry() ? createPerfDraft("full-refresh") : null;
    const refreshInvalidation = refreshInvalidationRef.current;
    const scopeVersions = new Map(uiStateVersionsRef.current);
    const bootstrapChannelId = preferredActiveChannelId || activeChannelIdRef.current;
    const bootstrapArgs = {
      currentChannelOnly: true,
      ...(bootstrapChannelId ? { channelId: bootstrapChannelId } : {}),
    };
    const { payload, measurement } = perf
      ? await apiInvokeMeasured("bootstrap", bootstrapArgs)
      : { payload: await apiInvoke("bootstrap", bootstrapArgs), measurement: null };
    setDesktopWebBaseUrl(payload.web_base_url ?? null);
    if (
      uiEventCursorRef.current === null
      && Number.isSafeInteger(payload.ui_event_cursor)
      && payload.ui_event_cursor >= 0
    ) {
      uiEventCursorRef.current = payload.ui_event_cursor;
      setBackendEventStartCursor(payload.ui_event_cursor);
    }
    const backendMs = payload.__perf?.total_ms;
    if (perf && measurement) {
      perf.backend = payload.__perf;
      perf.payloadBytes = payload.__perf?.payload_bytes ?? undefined;
      perf.transportPayloadBytes = measurement.payloadBytes;
      perf.labels = {
        messageLoad: payload.__perf?.options.message_load ?? null,
        includeRunLogs: payload.__perf?.options.include_run_logs ?? null,
        compactAgentActivities: payload.__perf?.options.compact_agent_activities ?? null,
        includeArtifactContent: payload.__perf?.options.include_artifact_content ?? null,
        payloadBytesKind: measurement.payloadBytes === undefined ? "tauri-estimated" : "decoded-response",
        tauriTransportIncludesDeserialize: isTauriRuntime(),
      };
      perf.phases.backendMs = backendMs;
      perf.phases.transportMs = measurement.roundtripMs - (backendMs ?? 0);
      perf.phases.parseMs = measurement.parseMs;
    }
    const applyStartedAt = performance.now();
    for (const message of payload.messages) acknowledgeOptimisticMessage(message);
    const hydration = {
      snapshotInvalidated: refreshInvalidation !== refreshInvalidationRef.current,
      loadedHistoricalMessageIds: new Set([
        ...loadedHistoricalMessageIdsRef.current,
        ...activityFeedMessageIdsRef.current,
      ]),
      paginatedChannelIds: paginatedChannelIdsRef.current,
      initializedChannelIds: initializedOlderChannelIdsRef.current,
    };
    const optimistic = {
      messages: optimisticMessagesRef.current,
      channels: optimisticChannelsRef.current,
      removedChannelIds: optimisticRemovedChannelsRef.current,
      savedToggles: pendingSavedToggleOverridesRef.current,
    };
    const prepared = applySnapshot(null, payload, {
      includeOptimistic,
      optimistic,
      hydration,
    });
    for (const channelId of prepared.acknowledgedOptimisticChannelIds) {
      optimisticChannelsRef.current.delete(channelId);
    }
    for (const channelId of prepared.acknowledgedRemovedChannelIds) {
      optimisticRemovedChannelsRef.current.delete(channelId);
    }
    const refreshed = prepared.data;
    for (const message of refreshed.messages) {
      hydratedMessageIdsRef.current.add(message.id);
      hydratedMessageBodiesRef.current.set(message.id, message.body);
    }
    initializeChannelMessageHistory(refreshed);
    if (perf) {
      perf.counts = {
        channels: refreshed.channels.length,
        messages: refreshed.messages.length,
        agentRuns: refreshed.agent_runs.length,
        agentActivities: refreshed.agent_activities.length,
        artifacts: refreshed.artifacts.length,
        tasks: refreshed.tasks.length,
      };
    }
    bootstrappedRef.current = true;
    setShowingResumeCopy(false);
    const unconfirmedResumeIds = resumeCopyMessageIdsRef.current;
    resumeCopyMessageIdsRef.current = new Set();
    setData((latest) => {
      const current = latest && unconfirmedResumeIds.size
        ? { ...latest, messages: latest.messages.filter((message) => !unconfirmedResumeIds.has(message.id)) }
        : latest;
      const reconciled = reconcileHydration(current, refreshed, {
        ...hydration,
        snapshotInvalidated:
          refreshInvalidation !== refreshInvalidationRef.current,
      });
      for (const messageId of reconciled.retainedHistoricalMessageIds) {
        loadedHistoricalMessageIdsRef.current.add(messageId);
      }
      if (!current) return reconciled.data;
      const liveScopes = Object.fromEntries(Array.from(uiStateVersionsRef.current)
        .filter(([scope, version]) => version !== scopeVersions.get(scope))
        .map(([scope]) => [scope, current[scope]]));
      return { ...reconciled.data, ...liveScopes };
    });
    // Use the merged list so a still-optimistic channel keeps the active
    // selection instead of falling back to channels[0] when a stale bootstrap
    // that predates its creation lands.
    dispatchNavigation({
      type: "resolveChannel",
      channels: refreshed.channels,
      preferredChannelId: preferredActiveChannelId,
    });
    const applyEndedAt = performance.now();
    if (perf) {
      perf.phases.applyMs = applyEndedAt - applyStartedAt;
      perf.phases.parseApplyMs = (measurement?.parseMs ?? 0) + perf.phases.applyMs;
      waitForPerfCommit(perf, applyEndedAt);
    }
  }

  // Single-flight snapshot recovery for expired cursors or unsupported events. If a refresh
  // is already running, mark a follow-up as queued and return the in-flight
  // promise instead of starting a concurrent full bootstrap.
  function refreshExclusive(fallback = `Failed to refresh ${APP_DISPLAY_NAME} state`): Promise<void> {
    if (refreshInFlightRef.current) {
      refreshQueuedRef.current = true;
      return refreshPromiseRef.current ?? Promise.resolve();
    }
    refreshInFlightRef.current = true;
    const inFlight = (async () => {
      try {
        await refresh();
      } finally {
        refreshInFlightRef.current = false;
        refreshPromiseRef.current = null;
        if (refreshQueuedRef.current) {
          refreshQueuedRef.current = false;
          requestRefresh(fallback);
        }
      }
    })();
    refreshPromiseRef.current = inFlight;
    return inFlight;
  }

  function refreshWithError(fallback: string) {
    refreshExclusive(fallback).catch((err) => {
      setAppError(errorMessage(err, fallback));
      console.error(err);
    });
  }

  function requestRefresh(fallback = `Failed to refresh ${APP_DISPLAY_NAME} state`) {
    invalidatePendingRefreshResult();
    if (refreshTimerRef.current !== null) return;
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null;
      refreshWithError(fallback);
    }, UI_REFRESH_DEBOUNCE_MS);
  }

  function queueUiState(scopes: UiStateScope[], options?: UiStatePatchOptions) {
    for (const scope of scopes) {
      uiStateScopesRef.current.add(scope);
      uiStateVersionsRef.current.set(scope, (uiStateVersionsRef.current.get(scope) ?? 0) + 1);
    }
    if (scopes.includes("agents") && options?.invalidateAgentDetails) {
      uiStateInvalidateAgentDetailsRef.current = true;
    }
    if (scopes.includes("thread_activities")) {
      const requestedChannel = options?.threadActivitiesChannelId ?? null;
      const pendingChannel = uiStateThreadActivitiesChannelRef.current;
      if (pendingChannel === undefined) {
        uiStateThreadActivitiesChannelRef.current = requestedChannel;
      } else if (pendingChannel !== requestedChannel) {
        // Multiple channels (or a full invalidation) coalesced: reload all channels.
        uiStateThreadActivitiesChannelRef.current = null;
      }
    }
  }

  function flushUiState(): Promise<void> {
    if (uiStatePromiseRef.current) return uiStatePromiseRef.current;
    let failed = false;
    const pending = (async () => {
      if (uiStateScopesRef.current.size > 0) {
        uiStateLastStartedRef.current = performance.now();
        const scopes = Array.from(uiStateScopesRef.current);
        uiStateScopesRef.current.clear();
        const threadActivitiesChannelId = scopes.includes("thread_activities")
          ? (uiStateThreadActivitiesChannelRef.current ?? undefined)
          : undefined;
        if (scopes.includes("thread_activities")) {
          uiStateThreadActivitiesChannelRef.current = undefined;
        }
        const invalidateAgentDetails = scopes.includes("agents")
          ? uiStateInvalidateAgentDetailsRef.current
          : false;
        if (scopes.includes("agents")) {
          uiStateInvalidateAgentDetailsRef.current = false;
        }
        const versions = new Map(uiStateVersionsRef.current);
        uiStateLoadingScopesRef.current = new Set(scopes);
        let patch;
        try {
          patch = await apiInvoke(
            "load_ui_state",
            threadActivitiesChannelId ? { scopes, threadActivitiesChannelId } : { scopes },
          );
        } catch (err) {
          failed = true;
          // Retain failed invalidations for the next foreground/periodic retry.
          for (const scope of scopes) uiStateScopesRef.current.add(scope);
          if (scopes.includes("agents") && invalidateAgentDetails) {
            uiStateInvalidateAgentDetailsRef.current = true;
          }
          if (scopes.includes("thread_activities")) {
            uiStateThreadActivitiesChannelRef.current = null;
          }
          throw err;
        } finally {
          uiStateLoadingScopesRef.current.clear();
        }
        for (const scope of scopes) {
          if (versions.get(scope) !== uiStateVersionsRef.current.get(scope)) delete patch[scope];
        }
        const optimistic = {
          messages: new Map(optimisticMessagesRef.current),
          channels: new Map(optimisticChannelsRef.current),
          removedChannelIds: new Set(optimisticRemovedChannelsRef.current),
          savedToggles: new Map(pendingSavedToggleOverridesRef.current),
        };
        const patchOptions = (threadActivitiesChannelId || invalidateAgentDetails)
          ? {
            ...(threadActivitiesChannelId ? { threadActivitiesChannelId } : {}),
            ...(invalidateAgentDetails ? { invalidateAgentDetails: true } : {}),
          }
          : undefined;
        setData((current) => current ? applyUiStatePatch(current, patch, optimistic, patchOptions) : current);
        if (patch.channels) {
          const channels = patch.channels;
          for (const channel of channels) optimisticChannelsRef.current.delete(channel.id);
          for (const id of optimisticRemovedChannelsRef.current) {
            if (!channels.some((channel) => channel.id === id)) optimisticRemovedChannelsRef.current.delete(id);
          }
          const selectable = channels.filter((channel) => !optimistic.removedChannelIds.has(channel.id));
          for (const channel of optimistic.channels.values()) {
            if (!selectable.some((item) => item.id === channel.id) && !optimistic.removedChannelIds.has(channel.id)) selectable.push(channel);
          }
          dispatchNavigation({ type: "resolveChannel", channels: selectable });
        }
      }
    })().finally(() => {
      uiStatePromiseRef.current = null;
      // Drain invalidations at a bounded cadence, not a tight fetch loop when
      // messages arrive throughout the previous request.
      if (!failed && uiStateScopesRef.current.size > 0) scheduleUiState();
    });
    uiStatePromiseRef.current = pending;
    return pending;
  }

  async function reloadUiState(scopes: UiStateScope[]): Promise<void> {
    queueUiState(scopes);
    await flushUiState();
    if (uiStateScopesRef.current.size > 0) await flushUiState();
  }

  function requestUiState(scopes: UiStateScope[], options?: UiStatePatchOptions) {
    queueUiState(scopes, options);
    scheduleUiState();
  }

  function scheduleUiState() {
    if (uiStateTimerRef.current !== null) return;
    uiStateTimerRef.current = window.setTimeout(() => {
      uiStateTimerRef.current = null;
      // An explicit refresh may have started since this timer was queued.
      if (performance.now() - uiStateLastStartedRef.current < UI_STATE_REFRESH_MIN_INTERVAL_MS) {
        scheduleUiState();
        return;
      }
      void flushUiState().catch((err) => {
        setAppError(errorMessage(err, "Couldn’t sync"));
        console.error(err);
      });
    }, Math.max(UI_REFRESH_DEBOUNCE_MS, UI_STATE_REFRESH_MIN_INTERVAL_MS - (performance.now() - uiStateLastStartedRef.current)));
  }

  function hydrateAgentDetail(agentId: string) {
    const pending = agentDetailRequestsRef.current.get(agentId);
    if (pending) return pending;
    const baselineAgents = new Map(data?.agents.map((row) => [row.id, row]));
    const baselineActivities = new Map(data?.agent_activities.map((row) => [row.id, row]));
    const baselineWork = new Map(data?.agent_work_items.map((row) => [row.id, row]));
    const request = apiInvoke("load_agent_detail", { agentId }).then((detail) => {
      setData((current) => {
        if (!current) return current;
        const liveAgent = current.agents.find((agent) => agent.id === agentId);
        // A live subscription/status update can replace a compact profile while
        // `load_agent_detail` is in flight. Merge detail-only fields onto the
        // newer live agent instead of triggering another collection fetch.
        const mergedAgents = liveAgent && liveAgent !== baselineAgents.get(agentId)
          ? current.agents.map((agent) => agent.id === agentId
            ? {
              ...agent,
              launch_command: detail.agent.launch_command,
              environment_variables: detail.agent.environment_variables,
              workspace_exists: detail.agent.workspace_exists,
              workspace_memory_path: detail.agent.workspace_memory_path,
              workspace_memory_exists: detail.agent.workspace_memory_exists,
              workspace_entries: detail.agent.workspace_entries,
              details_loaded: true,
            }
            : agent)
          : mergeHydratedRows(current.agents, [detail.agent], baselineAgents);
        return {
          ...current,
          agents: mergedAgents,
          agent_activities: mergeHydratedRows(current.agent_activities, detail.agent_activities, baselineActivities),
          agent_work_items: mergeHydratedRows(current.agent_work_items, detail.agent_work_items, baselineWork),
        };
      });
      return detail;
    }).finally(() => agentDetailRequestsRef.current.delete(agentId));
    agentDetailRequestsRef.current.set(agentId, request);
    return request;
  }

  useEffect(() => {
    if (!selectedAgentId || data?.agents.find((agent) => agent.id === selectedAgentId)?.details_loaded !== false) return;
    void hydrateAgentDetail(selectedAgentId).catch((err) => {
      setAppError(errorMessage(err, "Couldn’t load agent"));
    });
  }, [selectedAgentId, data?.agents.find((agent) => agent.id === selectedAgentId)?.details_loaded]);

  function applyThreadPage(threadId: string, page: ThreadMessagePage, baseline: ReadonlyMap<string, Message>) {
    for (const message of page.messages) {
      acknowledgeOptimisticMessage(message);
      knownMessageIdsRef.current?.add(message.id);
      loadedHistoricalMessageIdsRef.current.add(message.id);
      resumeCopyMessageIdsRef.current.delete(message.id);
    }
    threadReplyStartsRef.current = {
      ...threadReplyStartsRef.current,
      [threadId]: mergeThreadReplyStart(threadReplyStartsRef.current[threadId], page),
    };
    setThreadReplyStarts(threadReplyStartsRef.current);
    setData((current) => current ? { ...current, messages: mergeMessages([], mergeHydratedRows(current.messages, page.messages, baseline)) } : current);
  }

  /** Loads every reply from `seq` on, so a find match in an earlier reply renders. */
  async function loadThreadRepliesSince(threadId: string, seq: number) {
    const baseline = new Map(data?.messages.map((row) => [row.id, row]));
    try {
      const page = await apiInvoke("load_thread_page", { threadRootId: threadId, sinceSeq: seq, limit: THREAD_PAGE_REPLIES });
      applyThreadPage(threadId, page, baseline);
    } catch (err) {
      setAppError(errorMessage(err, "Couldn’t load thread"));
      throw err;
    }
  }

  async function loadEarlierThreadReplies(threadId: string) {
    const start = threadReplyStartsRef.current[threadId];
    if (start === undefined || start === null || loadingEarlierRepliesThreadIdRef.current === threadId) return;
    loadingEarlierRepliesThreadIdRef.current = threadId;
    setLoadingEarlierRepliesThreadId(threadId);
    const baseline = new Map(data?.messages.map((row) => [row.id, row]));
    try {
      const page = await apiInvoke("load_thread_page", { threadRootId: threadId, beforeSeq: start, limit: THREAD_PAGE_REPLIES });
      applyThreadPage(threadId, page, baseline);
    } catch (err) {
      setAppError(errorMessage(err, "Couldn’t load earlier replies"));
    } finally {
      if (loadingEarlierRepliesThreadIdRef.current === threadId) {
        loadingEarlierRepliesThreadIdRef.current = null;
        setLoadingEarlierRepliesThreadId(null);
      }
    }
  }

  useEffect(() => {
    resumeRecentRef.current = {
      channelIds: rememberRecent(resumeRecentRef.current.channelIds, activeChannelId),
      threadIds: showThread
        ? rememberRecent(resumeRecentRef.current.threadIds, activeThreadId)
        : resumeRecentRef.current.threadIds,
    };
  }, [activeChannelId, activeThreadId, showThread]);

  // Keep the phone's resume copy current: shortly after the workspace or view
  // changes, and at once when the page is hidden, since iOS may discard it then.
  const saveResumeCopyRef = useRef<() => void>(() => {});
  saveResumeCopyRef.current = () => {
    const version = appShellVersion();
    if (!version || !data || !bootstrappedRef.current || isTauriRuntime() || !isMobileViewport() || !isHomeScreenApp()
      || isWebSessionExpired() || isWebSigningOut()) return;
    const recent = resumeRecentRef.current;
    const recentChannels = new Set(recent.channelIds);
    saveResumeSnapshot({
      version,
      savedAt: Date.now(),
      data: workspaceForResume(data, recent),
      recent,
      view: { activeChannelId, activeThreadId, threadOpen: showThread, homeOpen: showMobileSidebar },
      positions: channelPositionsSnapshot().filter(([channelId]) => recentChannels.has(channelId)),
      githubDetails: snapshotGithubInboxDetails(),
      githubOverviews: snapshotGithubOverviews(recentChannels),
    }).catch(() => {});
  };
  useEffect(() => {
    if (!data?.github_inbox?.details?.length) return;
    seedGithubInboxDetails(data.github_inbox.details, {
      fromResumeCopy: showingResumeCopy && !bootstrappedRef.current,
    });
  }, [data?.github_inbox, showingResumeCopy]);
  useEffect(() => {
    if (!data || !bootstrappedRef.current) return;
    const timer = window.setTimeout(() => saveResumeCopyRef.current(), 2_000);
    return () => window.clearTimeout(timer);
  }, [data, activeChannelId, activeThreadId, showThread, showMobileSidebar]);
  useEffect(() => {
    let timer: number | undefined;
    const schedule = () => {
      if (!bootstrappedRef.current) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => saveResumeCopyRef.current(), 2_000);
    };
    const unsubDetails = subscribeGithubInboxDetails(schedule);
    const unsubOverviews = subscribeGithubOverviewCache(schedule);
    return () => {
      window.clearTimeout(timer);
      unsubDetails();
      unsubOverviews();
    };
  }, []);
  useEffect(() => {
    const saveWhenHidden = () => {
      if (document.visibilityState === "hidden") saveResumeCopyRef.current();
    };
    const saveOnPageHide = () => saveResumeCopyRef.current();
    document.addEventListener("visibilitychange", saveWhenHidden);
    window.addEventListener("pagehide", saveOnPageHide);
    return () => {
      document.removeEventListener("visibilitychange", saveWhenHidden);
      window.removeEventListener("pagehide", saveOnPageHide);
    };
  }, []);
  // A signed-out phone keeps no workspace: drop the copy, and the screen too
  // if it still shows only the copy.
  useEffect(() => subscribeWebSession(() => {
    if (!isWebSessionExpired()) return;
    clearGithubInboxDetails();
    clearGithubOverviewCache();
    clearResumeSnapshot().catch(() => {});
    if (!bootstrappedRef.current) {
      setData(null);
      setShowingResumeCopy(false);
    }
  }), []);

  // A thread opens when the finger lifts off its reply summary; ask for its
  // newest replies when the finger lands, and let opening it take that request.
  useEffect(() => {
    function onPointerDown(event: PointerEvent) {
      if (!event.isPrimary || event.button !== 0 || !(event.target instanceof Element)) return;
      const threadId = event.target.closest(".thread-reply-summary")?.closest("[data-message-id]")?.getAttribute("data-message-id");
      if (!threadId) return;
      const request = threadPageRequest(threadId, threadReplyStartsRef.current[threadId]);
      threadPagePrefetchesRef.current.start(
        threadId,
        request,
        () => new Map(latestMessagesRef.current?.map((row) => [row.id, row])),
        () => apiInvoke("load_thread_page", request),
      );
    }
    document.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true });
    return () => document.removeEventListener("pointerdown", onPointerDown, { capture: true });
  }, []);

  useEffect(() => {
    if (!showThread || !activeThreadId) return;
    let cancelled = false;
    const threadId = activeThreadId;
    const request = threadPageRequest(threadId, threadReplyStartsRef.current[threadId]);
    const prefetched = threadPagePrefetchesRef.current.take(threadId, request);
    const baseline = prefetched?.baseline ?? new Map(data?.messages.map((row) => [row.id, row]));
    loadingThreadIdsRef.current.add(threadId);
    void (prefetched?.page ?? apiInvoke("load_thread_page", request)).then((page) => {
      if (cancelled) return;
      applyThreadPage(threadId, page, baseline);
      const threadChannelId = page.messages[0]?.channel_id ?? activeChannelId;
      requestUiState(
        ["thread_activities", "read_inbox_items", "dismissed_inbox_items"],
        threadChannelId ? { threadActivitiesChannelId: threadChannelId } : undefined,
      );
    }).catch((err) => {
      if (!cancelled) setAppError(errorMessage(err, "Couldn’t load thread"));
    }).finally(() => {
      if (!cancelled) loadingThreadIdsRef.current.delete(threadId);
    });
    return () => {
      cancelled = true;
      loadingThreadIdsRef.current.delete(threadId);
    };
  }, [activeThreadId, showThread, data?.ui_event_cursor]);

  async function hydrateActivityFeedMessages() {
    const requestId = activityFeedRequestRef.current + 1;
    activityFeedRequestRef.current = requestId;
    try {
      const mentionHandles = buildOwnerMentionHandles(
        data?.owner_profile?.display_name,
        data?.agents ?? [],
      );
      const messages = await apiInvoke("load_activity_messages", {
        mentionHandles,
      });
      if (activityFeedRequestRef.current !== requestId) return;

      const known = knownMessageIdsRef.current ?? new Set(
        data?.messages
          .filter((message) => !isProgressOnlyMessage(message))
          .map((message) => message.id) ?? [],
      );
      activityFeedMessageIdsRef.current = new Set(messages.map((message) => message.id));
      for (const message of messages) {
        hydratedMessageIdsRef.current.add(message.id);
        hydratedMessageBodiesRef.current.set(message.id, message.body);
        if (!isProgressOnlyMessage(message)) known.add(message.id);
      }
      knownMessageIdsRef.current = known;
      setData((current) => current
        ? { ...current, messages: mergeMessages(current.messages, messages) }
        : current);
      setActivityFeedSnapshotVersion((current) => current + 1);
    } catch (err) {
      if (activityFeedRequestRef.current !== requestId) return;
      setAppError(errorMessage(err, "Couldn’t load Activity"));
      console.error(err);
    }
  }

  async function loadChannelMessages(channelId: string) {
    const baselineActivities = new Map(data?.thread_activities.map(row => [row.thread_root_id, row]));
    if (
      initializedOlderChannelIdsRef.current.has(channelId)
      || loadingOlderChannelIdsRef.current.has(channelId)
    ) {
      return;
    }
    const requestEpoch = (olderChannelRequestEpochRef.current.get(channelId) ?? 0) + 1;
    olderChannelRequestEpochRef.current.set(channelId, requestEpoch);
    loadingOlderChannelIdsRef.current.add(channelId);
    setLoadingOlderChannelIds((current) => new Set(current).add(channelId));
    try {
      const mobile = !isTauriRuntime() && isMobileViewport();
      const page = await apiInvoke("load_channel_messages", {
        channelId, ...(mobile ? { limit: 30, rootsOnly: true } : {}),
      });
      if (olderChannelRequestEpochRef.current.get(channelId) !== requestEpoch) return;

      initializedOlderChannelIdsRef.current.add(channelId);
      if (page.has_more && page.next_before_seq !== null) {
        olderChannelBeforeSeqRef.current.set(channelId, page.next_before_seq);
        setExhaustedOlderChannelIds((current) => {
          if (!current.has(channelId)) return current;
          const next = new Set(current);
          next.delete(channelId);
          return next;
        });
      } else {
        olderChannelBeforeSeqRef.current.delete(channelId);
        paginatedChannelIdsRef.current.add(channelId);
        setExhaustedOlderChannelIds((current) => new Set(current).add(channelId));
      }
      for (const message of page.messages) {
        acknowledgeOptimisticMessage(message);
        hydratedMessageIdsRef.current.add(message.id);
        hydratedMessageBodiesRef.current.set(message.id, message.body);
        knownMessageIdsRef.current?.add(message.id);
        resumeCopyMessageIdsRef.current.delete(message.id);
      }
      if (page.messages.length > 0) {
        setData((current) => {
          if (!current || !current.channels.some((channel) => channel.id === channelId)) return current;
          return {
            ...current, messages: mergeMessages(current.messages, page.messages),
            thread_activities: mergeThreadActivities(current.thread_activities, page.thread_activities ?? [], baselineActivities),
          };
        });
      }
    } catch (err) {
      if (olderChannelRequestEpochRef.current.get(channelId) === requestEpoch) {
        setAppError(errorMessage(err, "Couldn’t load messages"));
        console.error(err);
      }
    } finally {
      if (olderChannelRequestEpochRef.current.get(channelId) === requestEpoch) {
        loadingOlderChannelIdsRef.current.delete(channelId);
        setLoadingOlderChannelIds((current) => {
          const next = new Set(current);
          next.delete(channelId);
          return next;
        });
      }
    }
  }

  async function loadOlderRootMessages(channelId: string) {
    const baselineActivities = new Map(data?.thread_activities.map(row => [row.thread_root_id, row]));
    const beforeSeq = olderChannelBeforeSeqRef.current.get(channelId);
    if (
      beforeSeq === undefined
      || loadingOlderChannelIdsRef.current.has(channelId)
      || exhaustedOlderChannelIds.has(channelId)
    ) {
      return false;
    }
    const requestEpoch = (olderChannelRequestEpochRef.current.get(channelId) ?? 0) + 1;
    olderChannelRequestEpochRef.current.set(channelId, requestEpoch);
    loadingOlderChannelIdsRef.current.add(channelId);
    setLoadingOlderChannelIds((current) => new Set(current).add(channelId));
    try {
      const page = await apiInvoke("load_older_channel_messages", {
        channelId,
        beforeSeq,
        limit: !isTauriRuntime() && isMobileViewport() ? 30 : OLDER_CHANNEL_MESSAGES_PAGE_SIZE,
        rootsOnly: !isTauriRuntime() && isMobileViewport(),
      });
      if (olderChannelRequestEpochRef.current.get(channelId) !== requestEpoch) return false;
      if (page.has_more && (page.next_before_seq === null || page.next_before_seq >= beforeSeq)) {
        throw new Error("Couldn’t load older messages");
      }
      if (page.has_more && page.next_before_seq !== null) {
        olderChannelBeforeSeqRef.current.set(channelId, page.next_before_seq);
      } else {
        olderChannelBeforeSeqRef.current.delete(channelId);
        setExhaustedOlderChannelIds((current) => new Set(current).add(channelId));
      }
      paginatedChannelIdsRef.current.add(channelId);
      for (const message of page.messages) {
        acknowledgeOptimisticMessage(message);
        loadedHistoricalMessageIdsRef.current.add(message.id);
        hydratedMessageIdsRef.current.add(message.id);
        hydratedMessageBodiesRef.current.set(message.id, message.body);
        knownMessageIdsRef.current?.add(message.id);
      }
      if (page.messages.length > 0) {
        setData((current) => {
          if (!current || !current.channels.some((channel) => channel.id === channelId)) return current;
          return {
            ...current, messages: mergeMessages(current.messages, page.messages),
            thread_activities: mergeThreadActivities(current.thread_activities, page.thread_activities ?? [], baselineActivities),
          };
        });
      }
      return page.messages.length > 0 || !page.has_more;
    } catch (err) {
      if (olderChannelRequestEpochRef.current.get(channelId) === requestEpoch) {
        setAppError(errorMessage(err, "Couldn’t load older messages"));
        console.error(err);
      }
      return false;
    } finally {
      if (olderChannelRequestEpochRef.current.get(channelId) === requestEpoch) {
        loadingOlderChannelIdsRef.current.delete(channelId);
        setLoadingOlderChannelIds((current) => {
          const next = new Set(current);
          next.delete(channelId);
          return next;
        });
      }
    }
  }

  function clearChannelMessageHistory(channelId: string) {
    olderChannelRequestEpochRef.current.set(
      channelId,
      (olderChannelRequestEpochRef.current.get(channelId) ?? 0) + 1,
    );
    olderChannelBeforeSeqRef.current.delete(channelId);
    paginatedChannelIdsRef.current.delete(channelId);
    initializedOlderChannelIdsRef.current.delete(channelId);
    pendingChannelRestoreRef.current.delete(channelId);
    loadingOlderChannelIdsRef.current.delete(channelId);
    setLoadingOlderChannelIds((current) => {
      if (!current.has(channelId)) return current;
      const next = new Set(current);
      next.delete(channelId);
      return next;
    });
    setExhaustedOlderChannelIds((current) => {
      if (!current.has(channelId)) return current;
      const next = new Set(current);
      next.delete(channelId);
      return next;
    });
  }

  function applyMessageUpsert(message: Message, preserveBufferedDeltas = false) {
    acknowledgeOptimisticMessage(message);
    const perf = shouldEnablePerfTelemetry() ? createPerfDraft("message-upsert") : null;
    if (!preserveBufferedDeltas) {
      messageDeltaBufferRef.current.delete(message.id);
      messageHydrationAttemptsRef.current.delete(message.id);
      messageHydrationEpochRef.current.set(
        message.id,
        (messageHydrationEpochRef.current.get(message.id) ?? 0) + 1,
      );
    }
    hydratedMessageIdsRef.current.add(message.id);
    hydratedMessageBodiesRef.current.set(message.id, message.body);
    invalidatePendingRefreshResult();
    const applyStartedAt = performance.now();
    applyBackendStateEvent(
      { type: "message_upsert", message },
      `Failed to refresh ${APP_DISPLAY_NAME} state after message update`,
    );
    const applyEndedAt = performance.now();
    if (perf) {
      perf.counts.updatedMessages = 1;
      perf.phases.applyMs = applyEndedAt - applyStartedAt;
      waitForPerfCommit(perf, applyEndedAt);
    }
  }

  function applyBackendStateEvent(
    event: UiBackendEvent,
    refreshFallback: string,
  ) {
    const update = (current: Bootstrap | null) => {
      const result = applyBackendEvent(current, event);
      for (const messageId of result.deletedMessageIds) {
        loadedHistoricalMessageIdsRef.current.delete(messageId);
        activityFeedMessageIdsRef.current.delete(messageId);
        knownMessageIdsRef.current?.delete(messageId);
      }
      if (result.needsRefresh) {
        if (event.type === "agent_subscription_status_upsert") requestUiState(["agents"]);
        else requestRefresh(refreshFallback);
      }
      return result.data;
    };
    setData(update);
  }

  function scheduleMessageDeltaFlush(delayMs = 50) {
    if (messageDeltaFlushTimerRef.current !== null) return;
    messageDeltaFlushTimerRef.current = window.setTimeout(() => {
      flushMessageDeltas();
    }, delayMs);
  }

  async function hydrateMessageForDelta(messageId: string) {
    if (pendingMessageHydrationIdsRef.current.has(messageId)) return;
    pendingMessageHydrationIdsRef.current.add(messageId);
    const attempt = (messageHydrationAttemptsRef.current.get(messageId) ?? 0) + 1;
    messageHydrationAttemptsRef.current.set(messageId, attempt);
    const hydrationEpoch = (messageHydrationEpochRef.current.get(messageId) ?? 0) + 1;
    messageHydrationEpochRef.current.set(messageId, hydrationEpoch);
    let shouldRetry = false;

    try {
      let message = await apiInvoke("load_message", { messageId });
      if (messageHydrationEpochRef.current.get(messageId) === hydrationEpoch) {
        const buffered = messageDeltaBufferRef.current.get(messageId);
        let preserveBufferedDeltas = false;

        if (buffered) {
          const reconciliation = reconcileHydratedMessageDelta(message.body, buffered);
          if (reconciliation === "covered") {
            if (buffered.deliveryState !== "streaming") message = { ...message, delivery_state: buffered.deliveryState };
            messageDeltaBufferRef.current.delete(messageId);
            messageHydrationAttemptsRef.current.delete(messageId);
          } else if (reconciliation === "append") {
            preserveBufferedDeltas = true;
            messageHydrationAttemptsRef.current.delete(messageId);
          } else if (attempt < 3) {
            preserveBufferedDeltas = true;
            shouldRetry = true;
          } else {
            messageDeltaBufferRef.current.delete(messageId);
            messageHydrationAttemptsRef.current.delete(messageId);
            console.error("Failed to reconcile message delta with hydrated baseline", {
              messageId,
              baselineLength: Array.from(message.body).length,
              targetLength: buffered.bodyLength,
              appendLength: Array.from(buffered.append).length,
            });
          }
        } else {
          messageHydrationAttemptsRef.current.delete(messageId);
        }

        applyMessageUpsert(message, preserveBufferedDeltas);
      }
    } catch (err) {
      if (messageHydrationEpochRef.current.get(messageId) === hydrationEpoch) {
        messageDeltaBufferRef.current.delete(messageId);
        messageHydrationAttemptsRef.current.delete(messageId);
        requestRefresh("Couldn’t load reply");
        console.error(err);
      }
    } finally {
      pendingMessageHydrationIdsRef.current.delete(messageId);
    }

    if (shouldRetry) {
      window.setTimeout(() => {
        void hydrateMessageForDelta(messageId);
      }, 50);
    } else if (messageDeltaBufferRef.current.has(messageId)) {
      scheduleMessageDeltaFlush(0);
    }
  }

  function flushMessageDeltas() {
    if (messageDeltaFlushTimerRef.current !== null) {
      window.clearTimeout(messageDeltaFlushTimerRef.current);
      messageDeltaFlushTimerRef.current = null;
    }
    if (messageDeltaBufferRef.current.size === 0) return;
    const ready = new Map<string, MessageDelta>();
    const waiting = new Map<string, MessageDelta>();
    for (const [messageId, delta] of messageDeltaBufferRef.current) {
      const hydratedBody = hydratedMessageBodiesRef.current.get(messageId);
      const baselineBody = hydratedBody === undefined ? undefined : streamingMessages.body(messageId, hydratedBody);
      const canApply =
        hydratedMessageIdsRef.current.has(messageId)
        && baselineBody !== undefined
        && !pendingMessageHydrationIdsRef.current.has(messageId)
        && !messageHydrationAttemptsRef.current.has(messageId);
      if (canApply && delta.bodyLength === undefined) {
        ready.set(messageId, delta);
        hydratedMessageBodiesRef.current.set(messageId, `${baselineBody}${delta.append}`);
      } else if (canApply) {
        const reconciliation = reconcileHydratedMessageDelta(baselineBody, delta);
        if (reconciliation === "covered") {
          if (delta.deliveryState !== "streaming") {
            ready.set(messageId, delta);
            hydratedMessageBodiesRef.current.set(messageId, baselineBody);
          }
          continue;
        }
        if (reconciliation === "append") {
          ready.set(messageId, delta);
          hydratedMessageBodiesRef.current.set(messageId, `${baselineBody}${delta.append}`);
          continue;
        }
        waiting.set(messageId, delta);
        void hydrateMessageForDelta(messageId);
      } else {
        waiting.set(messageId, delta);
        void hydrateMessageForDelta(messageId);
      }
    }
    messageDeltaBufferRef.current = waiting;
    if (ready.size === 0) return;

    invalidatePendingRefreshResult();
    const completed = new Map<string, StreamingMessageSnapshot>();
    for (const [messageId, delta] of ready) {
      const body = hydratedMessageBodiesRef.current.get(messageId)!;
      const snapshot = { body, delivery_state: delta.deliveryState };
      streamingMessages.publish(messageId, snapshot);
      if (delta.deliveryState !== "streaming") completed.set(messageId, snapshot);
    }
    // Some transports end with a terminal delta instead of a full upsert. Merge
    // the accumulated body once, never map Bootstrap.messages for each token.
    if (completed.size) {
      setData((current) => current ? {
        ...current,
        messages: current.messages.map((message) => {
          const snapshot = completed.get(message.id);
          return snapshot ? { ...message, ...snapshot } : message;
        }),
      } : current);
    }
  }

  function queueMessageDelta(
    messageId: string,
    append: string,
    deliveryState: Message["delivery_state"],
    bodyLength?: number,
  ) {
    const existing = messageDeltaBufferRef.current.get(messageId);
    messageDeltaBufferRef.current.set(messageId, {
      append: `${existing?.append ?? ""}${append}`,
      bodyLength: Number.isSafeInteger(bodyLength) && (bodyLength ?? -1) >= 0
        ? bodyLength
        : undefined,
      deliveryState,
    });
    scheduleMessageDeltaFlush();
  }

  function applyMessageDelete(messageId: string) {
    messageDeltaBufferRef.current.delete(messageId);
    hydratedMessageIdsRef.current.delete(messageId);
    hydratedMessageBodiesRef.current.delete(messageId);
    messageHydrationAttemptsRef.current.delete(messageId);
    messageHydrationEpochRef.current.set(
      messageId,
      (messageHydrationEpochRef.current.get(messageId) ?? 0) + 1,
    );
    invalidatePendingRefreshResult();
    applyBackendStateEvent(
      { type: "message_delete", message_id: messageId },
      `Failed to refresh ${APP_DISPLAY_NAME} state after message deletion`,
    );
  }

  function cancelEphemeralFlushTimers() {
    if (ephemeralFlushRafRef.current !== null) {
      cancelAnimationFrame(ephemeralFlushRafRef.current);
      ephemeralFlushRafRef.current = null;
    }
    if (ephemeralFlushTimerRef.current !== null) {
      window.clearTimeout(ephemeralFlushTimerRef.current);
      ephemeralFlushTimerRef.current = null;
    }
    ephemeralFlushScheduledRef.current = false;
  }

  function flushEphemeralBuffer() {
    cancelEphemeralFlushTimers();
    const activityBuffer = ephemeralActivityBufferRef.current;
    const runBuffer = ephemeralRunBufferRef.current;
    if (activityBuffer.size === 0 && runBuffer.size === 0) return;
    const perf = shouldEnablePerfTelemetry() ? createPerfDraft("activity-flush") : null;
    const activities = Array.from(activityBuffer.values());
    const runs = Array.from(runBuffer.values());
    ephemeralActivityBufferRef.current = new Map();
    ephemeralRunBufferRef.current = new Map();
    const applyStartedAt = performance.now();
    setEphemeralData((current) => {
      const events: UiBackendEvent[] = [
        ...activities.map((activity) => ({
          type: "activity_upsert" as const,
          activity,
        })),
        ...runs.map((run) => ({
          type: "agent_run_upsert" as const,
          run,
        })),
      ];
      const result = applyBackendEvents(current, events);
      if (result.needsRefresh) {
        requestRefresh(`Failed to refresh ${APP_DISPLAY_NAME} state after buffered updates`);
      }
      return result.data;
    });
    const applyEndedAt = performance.now();
    if (perf) {
      perf.counts.updatedActivities = activities.length;
      perf.counts.updatedRuns = runs.length;
      perf.phases.applyMs = applyEndedAt - applyStartedAt;
      waitForPerfCommit(perf, applyEndedAt);
    }
  }

  function scheduleEphemeralFlush() {
    if (ephemeralFlushScheduledRef.current) return;
    ephemeralFlushScheduledRef.current = true;
    ephemeralFlushRafRef.current = window.requestAnimationFrame(() => {
      ephemeralFlushRafRef.current = null;
      flushEphemeralBuffer();
    });
    // EPHEMERAL_FLUSH_FALLBACK_MS is the upper bound from issue #82 — also
    // covers background tabs where rAF is throttled / paused.
    ephemeralFlushTimerRef.current = window.setTimeout(() => {
      flushEphemeralBuffer();
    }, EPHEMERAL_FLUSH_FALLBACK_MS);
  }

  function bufferActivityEphemeral(activity: AgentActivity) {
    ephemeralActivityBufferRef.current.set(activity.id, activity);
    scheduleEphemeralFlush();
  }

  function bufferRunEphemeral(patch: Omit<AgentRun, "log"> & { log?: string }) {
    ephemeralRunBufferRef.current.set(patch.id, patch);
    scheduleEphemeralFlush();
  }

  function dropPendingRunEphemeral(runId: string) {
    ephemeralRunBufferRef.current.delete(runId);
  }

  function openArtifact(artifact: Artifact) {
    setArtifactViewer(artifact);
  }

  function closeArtifactViewer() {
    setArtifactViewer(null);
  }

  function handleBackendEvent(payload: unknown) {
    try {
      for (const event of parseBackendEventPayload(payload)) {
        // A collection read begun before a live entity update cannot overwrite
        // that update. Re-read only collections already in flight.
        const changedScopes: Partial<Record<UiBackendEvent["type"], UiStateScope>> = {
          activity_upsert: "agent_activities",
          agent_run_upsert: "agent_runs",
          agent_subscription_status_upsert: "agents",
          work_item_upsert: "agent_work_items",
          artifact_upsert: "artifacts",
          channel_member_upsert: "channel_members",
          channel_member_remove: "channel_members",
        };
        const changedScope = changedScopes[event.type];
        if (changedScope && uiStateLoadingScopesRef.current.has(changedScope)) queueUiState([changedScope]);
        if (event.type === "refresh") {
          if (event.reason === "github_inbox_details_updated") {
            notifyGithubInboxDetailsUpdated();
          }
          if (
            event.reason === "thread_topic_updated"
            || event.reason === "github_review_task_created"
            || event.reason === "github_issue_task_created"
            || event.reason === "github_inbox_updated"
          ) {
            void refreshActiveTopics(topicsIncludeArchivedRef.current, true);
          }
          const scopes = scopesForRefresh(event.reason);
          if (scopes) {
            if (scopes.length > 0) {
              requestUiState(
                scopes,
                event.reason === "agent_updated" ? { invalidateAgentDetails: true } : undefined,
              );
            }
          }
          else requestRefresh(`Failed to recover ${APP_DISPLAY_NAME} state (${event.reason ?? "unknown event"})`);
          continue;
        }
        if (event.type === "message_upsert") {
          // Semantic message events (final body, owner/system messages, errors)
          // bypass the ephemeral buffer; they are decisive and inexpensive.
          // Streaming placeholder rewrites are batched on the backend through
          // the existing message_delta path, not here, so re-batching them
          // would race with deltas on the same message id.
          applyMessageUpsert(event.message);
          if (event.message.delivery_state !== "streaming") {
            const scopes: UiStateScope[] = ["channels"];
            if (event.message.thread_root_id) scopes.push("thread_activities");
            if (event.message.is_task) scopes.push("tasks");
            requestUiState(
              scopes,
              event.message.thread_root_id
                ? { threadActivitiesChannelId: event.message.channel_id }
                : undefined,
            );
          }
          continue;
        }
        if (event.type === "message_delta") {
          // Already coalesced by the dedicated message-delta buffer (50 ms).
          queueMessageDelta(
            event.message_id,
            event.append,
            event.delivery_state,
            event.body_length,
          );
          continue;
        }
        if (event.type === "message_delete") {
          applyMessageDelete(event.message_id);
          requestUiState(["channels", "thread_activities", "tasks", "saved_messages", "artifacts", "decisions"]);
          continue;
        }
        if (event.type === "activity_upsert") {
          // Activities are inherently transient progress signals. Coalesce
          // by activity.id (latest wins) and flush once per animation frame.
          bufferActivityEphemeral(event.activity);
          continue;
        }
        if (event.type === "agent_run_upsert") {
          // Run patches do not contain the agent's current status. Re-read it
          // for lifecycle changes, including completion and failure. A newer
          // run may already be queued, so never infer idle from an old run.
          // Usage-only updates stay on the inexpensive buffered path.
          if (event.reason !== "run_usage") requestUiState(["agents"]);
          // Run terminal transitions MUST land immediately so the UI shows
          // completion / failure without waiting for the buffer. Drop any
          // stale pending ephemeral for the same run id first to avoid the
          // buffered partial overwriting the terminal state.
          if (RUN_TERMINAL_STATUSES.has(event.run.status)) {
            dropPendingRunEphemeral(event.run.id);
            applyBackendStateEvent(
              event,
              `Failed to refresh ${APP_DISPLAY_NAME} state after run update`,
            );
          } else {
            bufferRunEphemeral(event.run);
          }
          continue;
        }

        let fallback = `Failed to refresh ${APP_DISPLAY_NAME} state after backend update`;
        if (event.type === "work_item_upsert") {
          fallback = `Failed to refresh ${APP_DISPLAY_NAME} state after agent request update`;
        } else if (event.type === "artifact_upsert") {
          fallback = `Failed to refresh ${APP_DISPLAY_NAME} state after artifact update`;
        } else if (
          event.type === "channel_member_upsert" ||
          event.type === "channel_member_remove"
        ) {
          fallback = `Failed to refresh ${APP_DISPLAY_NAME} state after membership update`;
        }
        applyBackendStateEvent(event, fallback);
      }
    } catch (err) {
      setAppError(errorMessage(err, `Failed to apply ${APP_DISPLAY_NAME} backend update`));
      console.error(`Failed to apply ${APP_DISPLAY_NAME} backend update`, err, payload);
      requestRefresh(`Failed to refresh ${APP_DISPLAY_NAME} state after backend update`);
    }
  }

  async function mutate<C extends ApiCommand>(
    command: C,
    ...args: ApiArgsTuple<C>
  ): Promise<ApiResult<C>> {
    try {
      const result = await apiInvoke(command, ...args);
      // Committed mutations publish entity events or scoped invalidations.
      // Replay/foreground reconciliation also uses those same durable events.
      return result;
    } catch (err) {
      const message = errorMessage(err, `${command} failed`);
      setAppError(message);
      console.error(err);
      throw err;
    }
  }

  async function saveUiPreferences(preferences: { fontPreset?: FontPreset; channelSort?: ChannelSortMode }) {
    const saved = await mutate("update_ui_preferences", preferences);
    setData((current) => current && {
      ...current,
      owner_profile: { ...current.owner_profile, ...saved },
    });
  }

  async function saveVoiceInputKey(apiKey: string | null) {
    const saved = await apiInvoke("update_voice_input_key", { apiKey });
    setData((current) => current && {
      ...current,
      owner_profile: { ...current.owner_profile, ...saved },
    });
  }

  // On a phone, draw the workspace it showed last while the bootstrap is on its
  // way, and if that was moments ago, reopen the same channel, thread and place.
  useEffect(() => {
    const version = appShellVersion();
    if (!version || isTauriRuntime() || !isMobileViewport() || !isHomeScreenApp()) return;
    let cancelled = false;
    loadResumeSnapshot(version).then((loaded) => {
      if (cancelled || !loaded || bootstrappedRef.current || isWebSessionExpired()) return;
      const { snapshot, reopenView } = loaded;
      resumeRecentRef.current = {
        channelIds: rememberRecent(snapshot.recent.channelIds, activeChannelIdRef.current),
        threadIds: snapshot.recent.threadIds,
      };
      resumeCopyMessageIdsRef.current = new Set(snapshot.data.messages.map((message) => message.id));
      seedGithubInboxDetails(snapshot.githubDetails, { fromResumeCopy: true });
      seedGithubInboxDetails(snapshot.data.github_inbox?.details, { fromResumeCopy: true });
      restoreGithubOverviews(snapshot.githubOverviews);
      setData((current) => current ?? snapshot.data);
      setShowingResumeCopy(true);
      if (!reopenView || !snapshot.view.activeChannelId) return;
      restoreChannelPositions(snapshot.positions);
      dispatchNavigation({
        type: "restore",
        activeChannelId: snapshot.view.activeChannelId,
        activeThreadId: snapshot.view.threadOpen ? snapshot.view.activeThreadId : null,
        activeTab: "chat",
        selectedAgentId: null,
        threadRequested: snapshot.view.threadOpen,
        showMobileSidebar: snapshot.view.homeOpen,
        activeModal: null,
      }, "none");
    }).catch(() => {});
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    refresh().catch((err) => {
      setAppError(errorMessage(err, `Failed to load ${APP_DISPLAY_NAME} state`));
      console.error(err);
    });
    refreshRuntimeChecks().catch((err) => {
      setAppError(errorMessage(err, "Couldn’t check Codex or Claude"));
      console.error(err);
    });
  }, []);

  const loaded = Boolean(data);
  // A resume copy on screen still counts as not loaded: keep retrying the
  // bootstrap until a real one replaces it.
  const bootFailed = (!loaded || showingResumeCopy) && Boolean(appError);
  useEffect(() => {
    if (!bootFailed || isTauriRuntime()) return;
    // The first load failed (offline, or the Mac is asleep) and there is no
    // event stream yet. Keep retrying with backoff, and right away when the
    // app returns to the foreground or the network or the Mac comes back.
    const fallback = `Failed to load ${APP_DISPLAY_NAME} state`;
    let attempt = 0;
    let timer: number | undefined;
    let disposed = false;
    const retry = () => {
      window.clearTimeout(timer);
      if (disposed || isWebSessionExpired()) return;
      refreshExclusive(fallback).then(() => {
        if (!disposed) setAppError(null);
      }, (err) => {
        if (disposed) return;
        setAppError(errorMessage(err, fallback));
        window.clearTimeout(timer);
        timer = window.setTimeout(retry, eventRetryDelay(attempt++));
      });
    };
    const retryNow = () => {
      if (document.visibilityState !== "visible") return;
      attempt = 0;
      retry();
    };
    const onReachability = () => { if (!isServerUnreachable()) retryNow(); };
    timer = window.setTimeout(retry, eventRetryDelay(attempt++));
    const unsubscribeReachability = subscribeServerReachability(onReachability);
    window.addEventListener("online", retryNow);
    window.addEventListener("pageshow", retryNow);
    window.addEventListener("focus", retryNow);
    document.addEventListener("visibilitychange", retryNow);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      unsubscribeReachability();
      window.removeEventListener("online", retryNow);
      window.removeEventListener("pageshow", retryNow);
      window.removeEventListener("focus", retryNow);
      document.removeEventListener("visibilitychange", retryNow);
    };
  }, [bootFailed]);

  useEffect(() => {
    if (isTauriRuntime()) return;
    return subscribeWebSession(() => {
      if (!isWebSessionExpired()) {
        void refreshWithError(`Failed to recover ${APP_DISPLAY_NAME} state after sign-in`);
      }
    });
  }, []);

  useEffect(() => {
    if ((!data && !appError) || bootReady) return;
    setBootReady(true);
  }, [appError, bootReady, data]);

  useEffect(() => {
    if (!bootReady || (!data && !appError) || startupSplashCompletedRef.current) return;
    startupSplashCompletedRef.current = true;
    completeStartupSplash().catch((err) => {
      console.error("Failed to complete startup splash", err);
    });
  }, [appError, bootReady, data]);

  useLayoutEffect(() => {
    streamingMessages.reconcile(data?.messages ?? []);
    hydratedMessageIdsRef.current = new Set(
      data?.messages.map((message) => message.id) ?? [],
    );
    hydratedMessageBodiesRef.current = new Map(
      data?.messages.map((message) => [message.id, streamingMessages.body(message.id, message.body)]) ?? [],
    );
  }, [data?.messages]);

  useEffect(() => {
    if (!bootReady || !data || channelPreviewHydrationStartedRef.current) return;
    // Mobile Home renders channel metadata, not full message/thread previews.
    // Channel and thread detail are hydrated only after navigation.
    if (!isTauriRuntime() && isMobileViewport()) return;
    const bootstrapData = data;
    channelPreviewHydrationStartedRef.current = true;
    let disposed = false;
    let retryTimer: number | null = null;

    async function hydrateChannelPreviews(attempt: number) {
      try {
        const previewMessages = await apiInvoke("load_channel_previews");
        if (disposed) return;

        const known = knownMessageIdsRef.current ?? new Set(
          bootstrapData.messages
            .filter((message) => !isProgressOnlyMessage(message))
            .map((message) => message.id),
        );
        for (const message of previewMessages) {
          if (!isProgressOnlyMessage(message)) known.add(message.id);
        }
        knownMessageIdsRef.current = known;

        setData((current) => {
          if (!current) return current;
          const channelIds = new Set(current.channels.map((channel) => channel.id));
          for (const channelId of channelIds) {
            previewHydratedChannelIdsRef.current.add(channelId);
          }
          const availablePreviewMessages = previewMessages.filter((message) =>
            channelIds.has(message.channel_id)
          );
          // Preview rows are historical context. Let any live/local message
          // already in state win when the same id changed during the request.
          return {
            ...current,
            messages: mergeMessages(availablePreviewMessages, current.messages),
          };
        });
      } catch (err) {
        if (disposed) return;
        if (attempt < 3) {
          retryTimer = window.setTimeout(() => {
            void hydrateChannelPreviews(attempt + 1);
          }, attempt * 250);
          return;
        }
        console.error("Failed to hydrate channel previews", err);
      }
    }

    const timer = window.setTimeout(() => {
      void hydrateChannelPreviews(1);
    }, CHANNEL_PREVIEW_HYDRATION_DELAY_MS);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
  }, [bootReady, data?.channels]);

  // Reload `#123` reference data whenever a channel's GitHub queue syncs.
  const githubSyncStamp = useMemo(
    () => data?.channels.map((channel) => `${channel.id}:${channel.github_review_synced_at ?? ""}`).join("|") ?? "",
    [data?.channels],
  );
  useEffect(() => {
    if (!bootReady) return;
    void loadGithubReferences();
  }, [bootReady, githubSyncStamp]);

  useEffect(() => {
    const requestId = messageSearchRequestRef.current + 1;
    messageSearchRequestRef.current = requestId;
    const query = searchQuery.trim();
    if (!showSearchModal || !query || !searchScopeAllows(searchScope, "messages")) {
      setMessageSearchResults([]);
      setMessageSearchLoading(false);
      return;
    }

    setMessageSearchLoading(true);
    const timer = window.setTimeout(() => {
      apiInvoke("search_messages", {
        query,
        after: searchTimeRangeStart(searchTimeRange),
        limit: 60,
      }).then((messages) => {
        if (messageSearchRequestRef.current !== requestId) return;
        setMessageSearchResults(messages);
        setMessageSearchLoading(false);
      }).catch((err) => {
        if (messageSearchRequestRef.current !== requestId) return;
        setMessageSearchResults([]);
        setMessageSearchLoading(false);
        setAppError(errorMessage(err, "Search failed"));
        console.error(err);
      });
    }, 180);

    return () => window.clearTimeout(timer);
  }, [searchQuery, searchScope, searchTimeRange, showSearchModal]);

  useEffect(() => {
    const requestId = wikiSearchRequestRef.current + 1;
    wikiSearchRequestRef.current = requestId;
    const query = searchQuery.trim();
    if (!showSearchModal || !query || !searchScopeAllows(searchScope, "wiki")) {
      setWikiSearchResults([]);
      return;
    }

    const timer = window.setTimeout(() => {
      apiInvoke("search_channel_wikis", { query, limit: 20 }).then((hits) => {
        if (wikiSearchRequestRef.current !== requestId) return;
        setWikiSearchResults(hits);
      }).catch((err) => {
        if (wikiSearchRequestRef.current !== requestId) return;
        setWikiSearchResults([]);
        console.error(err);
      });
    }, 180);

    return () => window.clearTimeout(timer);
  }, [searchQuery, searchScope, showSearchModal]);

  useEffect(() => {
    if (!data || showOwnerProfileModal) return;
    setOwnerProfileDraft(ownerProfileToForm(data.owner_profile));
  }, [data?.owner_profile, showOwnerProfileModal]);

  useEffect(() => {
    function isFileDrag(event: DragEvent) {
      return Array.from(event.dataTransfer?.types ?? []).includes("Files");
    }

    function preventFileNavigation(event: DragEvent) {
      if (!isFileDrag(event)) return;
      event.preventDefault();
    }

    window.addEventListener("dragover", preventFileNavigation);
    window.addEventListener("drop", preventFileNavigation);
    return () => {
      window.removeEventListener("dragover", preventFileNavigation);
      window.removeEventListener("drop", preventFileNavigation);
    };
  }, []);

  useEffect(() => {
    if (backendEventStartCursor === null) return;
    let disposed = false;
    let generation = 0;
    let connecting = false;
    let foregroundTimer: number | null = null;
    // Catch-up after returning from the background, shown as "Updating…".
    let hidden = document.visibilityState === "hidden";
    let resumePending = false;
    let resumeGeneration = 0;
    let resumeCapTimer: number | null = null;

    async function connect() {
      if (disposed || connecting || backendSubscriptionRef.current) return;
      connecting = true;
      const connectionGeneration = ++generation;
      try {
        const subscription = await subscribeBackendEvents(handleBackendEvent, {
          cursor: uiEventCursorRef.current ?? backendEventStartCursor,
          onCursor: (cursor) => { uiEventCursorRef.current = cursor; },
        });
        if (disposed || connectionGeneration !== generation) { subscription(); return; }
        backendSubscriptionRef.current = subscription;
      } catch (err) {
        if (!disposed) console.error("Live updates stopped", err);
      } finally {
        if (connectionGeneration === generation) connecting = false;
      }
    }

    function disconnect() {
      generation += 1;
      connecting = false;
      backendSubscriptionRef.current?.();
      backendSubscriptionRef.current = null;
    }

    async function reconcile() {
      if (disposed || document.visibilityState !== "visible") return;
      await connect();
      await backendSubscriptionRef.current?.reconcile();
      if (uiStateScopesRef.current.size > 0) await flushUiState();
    }

    // A replay gap schedules a full snapshot refresh; the catch-up includes it.
    async function waitForPendingRefresh() {
      for (let attempt = 0; attempt < 3 && !disposed; attempt += 1) {
        if (refreshTimerRef.current !== null) {
          await new Promise((resolve) => window.setTimeout(resolve, UI_REFRESH_DEBOUNCE_MS + 20));
        }
        const pending = refreshPromiseRef.current;
        if (pending) await pending.catch(() => undefined);
        else if (refreshTimerRef.current === null) return;
      }
    }

    function endResumeSync(resume: number) {
      if (disposed || resume !== resumeGeneration) return;
      if (resumeCapTimer !== null) window.clearTimeout(resumeCapTimer);
      resumeCapTimer = null;
      setResumeSyncing(false);
    }

    function onForeground() {
      if (document.visibilityState !== "visible") {
        hidden = true;
        return;
      }
      if (hidden) {
        hidden = false;
        resumePending = true;
        const resume = ++resumeGeneration;
        setResumeSyncing(true);
        if (resumeCapTimer !== null) window.clearTimeout(resumeCapTimer);
        resumeCapTimer = window.setTimeout(() => endResumeSync(resume), RESUME_SYNC_MAX_MS);
      }
      if (foregroundTimer !== null) return;
      foregroundTimer = window.setTimeout(() => {
        foregroundTimer = null;
        const resume = resumePending ? resumeGeneration : null;
        resumePending = false;
        void reconcile()
          .then(() => resume === null ? undefined : waitForPendingRefresh())
          .catch((err) => console.error("Couldn’t sync", err))
          .finally(() => { if (resume !== null) endResumeSync(resume); });
      }, 100);
    }

    void connect();
    window.addEventListener("pagehide", disconnect);
    window.addEventListener("pageshow", onForeground);
    window.addEventListener("focus", onForeground);
    window.addEventListener("online", onForeground);
    document.addEventListener("visibilitychange", onForeground);
    const timer = window.setInterval(() => {
      if (!isTextInput(document.activeElement)) onForeground();
    }, UI_RECONCILE_INTERVAL_MS);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      window.removeEventListener("pagehide", disconnect);
      window.removeEventListener("pageshow", onForeground);
      window.removeEventListener("focus", onForeground);
      window.removeEventListener("online", onForeground);
      document.removeEventListener("visibilitychange", onForeground);
      if (foregroundTimer !== null) window.clearTimeout(foregroundTimer);
      if (resumeCapTimer !== null) window.clearTimeout(resumeCapTimer);
      setResumeSyncing(false);
      if (uiStateTimerRef.current !== null) window.clearTimeout(uiStateTimerRef.current);
      if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
      if (messageDeltaFlushTimerRef.current !== null) window.clearTimeout(messageDeltaFlushTimerRef.current);
      cancelEphemeralFlushTimers();
      disconnect();
    };
  }, [backendEventStartCursor]);

  useEffect(() => {
    if (!data) return;
    if (!knownMessageIdsRef.current) {
      knownMessageIdsRef.current = new Set(data.messages.filter((message) => !isProgressOnlyMessage(message)).map((message) => message.id));
      return;
    }

    const known = knownMessageIdsRef.current;
    const newMessages = data.messages.filter((message) =>
      message.sender_role !== "owner" && !isProgressOnlyMessage(message) && !known.has(message.id)
    );
    if (newMessages.length === 0) return;
    newMessages.forEach((message) => known.add(message.id));

    setChannelAlertIds((current) => {
      let next: Set<string> | null = null;
      for (const message of newMessages) {
        if (message.channel_id === activeChannelId) continue;
        next ??= new Set(current);
        next.add(message.channel_id);
      }
      return next ?? current;
    });

    setThreadUnreadCounts((current) => {
      let next: Record<string, number> | null = null;
      for (const message of newMessages) {
        if (!message.thread_root_id || message.thread_root_id === activeThreadId) continue;
        next ??= { ...current };
        next[message.thread_root_id] = (next[message.thread_root_id] ?? 0) + 1;
      }
      return next ?? current;
    });
  }, [activeChannelId, activeThreadId, data, loadingOlderChannelIds]);

  useEffect(() => {
    // Before the first load, the boot screen keeps its error until a retry succeeds.
    if (!appError || !loaded) return;
    const timer = window.setTimeout(() => setAppError(null), 6500);
    return () => window.clearTimeout(timer);
  }, [appError, loaded]);

  useEffect(() => {
    if (!activeChannelId) return;
    setChannelAlertIds((current) => {
      if (!current.has(activeChannelId)) return current;
      const next = new Set(current);
      next.delete(activeChannelId);
      return next;
    });
  }, [activeChannelId]);

  useEffect(() => {
    if (!activeThreadId) return;
    setThreadUnreadCounts((current) => {
      if (!current[activeThreadId]) return current;
      const next = { ...current };
      delete next[activeThreadId];
      return next;
    });
  }, [activeThreadId]);

  useEffect(() => {
    window.localStorage.setItem(THREAD_PANEL_WIDTH_STORAGE_KEY, String(threadPanelWidth));
  }, [threadPanelWidth]);

  useEffect(() => {
    window.localStorage.setItem(THREAD_LAYOUT_MODE_STORAGE_KEY, threadExpanded ? "focus" : "split");
  }, [threadExpanded]);

  useEffect(() => {
    window.localStorage.setItem(AGENT_DRAWER_WIDTH_STORAGE_KEY, String(agentDrawerWidth));
  }, [agentDrawerWidth]);

  useEffect(() => {
    window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(sidebarWidth));
  }, [sidebarWidth]);

  useEffect(() => {
    if (activeChannelId) {
      window.localStorage.setItem(ACTIVE_CHANNEL_STORAGE_KEY, activeChannelId);
    }
  }, [activeChannelId]);

  useEffect(() => {
    window.localStorage.setItem(CHANNEL_THREAD_MEMORY_STORAGE_KEY, JSON.stringify(channelThreadMemory));
  }, [channelThreadMemory]);

  useEffect(() => {
    window.localStorage.setItem(THEME_PREFERENCE_STORAGE_KEY, themePreference);
    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const topSurface = !mobileViewport || (showMobileSidebar && !activeAppModal) ? "home" : "content";
    const applyTheme = () => {
      const resolvedTheme = themePreference === "auto"
        ? mediaQuery.matches ? "dark" : "light"
        : themePreference;
      document.documentElement.dataset.theme = resolvedTheme;
      document.documentElement.style.colorScheme = resolvedTheme;
      syncDocumentThemeColor(document, resolveThemeColor(resolvedTheme, topSurface));
    };
    applyTheme();
    if (themePreference !== "auto") return;
    mediaQuery.addEventListener("change", applyTheme);
    return () => mediaQuery.removeEventListener("change", applyTheme);
  }, [themePreference, mobileViewport, showMobileSidebar, activeAppModal]);

  useEffect(() => {
    window.localStorage.setItem(CHAT_TEXT_SIZE_STORAGE_KEY, chatTextSize);
    // Sync type tokens to :root so portaled DialogSurface modals (Saved, Activity, etc.) inherit chatTextSize.
    for (const [token, value] of Object.entries(UI_TYPE_SCALE[chatTextSize])) {
      document.documentElement.style.setProperty(token, value);
    }
  }, [chatTextSize]);

  useEffect(() => {
    document.documentElement.dataset.fontPreset = fontPreset;
  }, [fontPreset]);

  useEffect(() => {
    window.localStorage.setItem(SHOW_IMAGE_THUMBNAILS_STORAGE_KEY, String(showImageThumbnails));
  }, [showImageThumbnails]);

  useEffect(() => initTouchBridge(), []);

  useEffect(() => {
    const next = data?.dismissed_inbox_items ?? {};
    setDismissedActivityFeedItems((current) => reconcileShallowRecord(current, next));
  }, [data?.dismissed_inbox_items]);

  useEffect(() => {
    const next = data?.read_inbox_items ?? {};
    setReadActivityFeedItems((current) => reconcileShallowRecord(current, next));
  }, [data?.read_inbox_items]);

  useEffect(() => {
    const next = buildThreadUnreadCounts(data?.thread_activities ?? []);
    setThreadUnreadCounts((current) => reconcileShallowRecord(current, next));
  }, [data?.thread_activities]);

  function adjustChatTextSize(delta: number) {
    setChatTextSize((current) => {
      const index = CHAT_TEXT_SIZE_OPTIONS.indexOf(current);
      const nextIndex = Math.min(CHAT_TEXT_SIZE_OPTIONS.length - 1, Math.max(0, index + delta));
      return CHAT_TEXT_SIZE_OPTIONS[nextIndex] ?? "default";
    });
  }

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const modifier = event.metaKey || event.ctrlKey;

      if (modifier && (event.key === "=" || event.key === "+" || event.code === "Equal" || event.code === "NumpadAdd")) {
        event.preventDefault();
        adjustChatTextSize(1);
        return;
      }

      if (modifier && (event.key === "-" || event.key === "_" || event.code === "Minus" || event.code === "NumpadSubtract")) {
        event.preventDefault();
        adjustChatTextSize(-1);
        return;
      }

      if (modifier && event.key === "0") {
        event.preventDefault();
        setChatTextSize("default");
        return;
      }

      if (modifier && event.key.toLowerCase() === "k") {
        event.preventDefault();
        openSearchModal();
        return;
      }

      if (modifier && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "j") {
        event.preventDefault();
        if (showNeedsYouModal) closeAppModal("needs", () => dismissAppModal("needs"));
        else openNeedsYouModal();
        return;
      }

      // Cmd+F finds in the open thread; without one the browser keeps its own find.
      if (modifier && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f") {
        const surface = appSurfaceStateRef.current;
        if (!surface.showThread || surface.selectedAgentId || surface.activeModal || surface.blockingModalOpen || activeDialog()) return;
        event.preventDefault();
        setThreadFindRequest((current) => current + 1);
        return;
      }

      if (modifier && event.key === ",") {
        event.preventDefault();
        setShowSettingsModal(true);
        return;
      }

      if (modifier && event.shiftKey && !event.altKey && event.key.toLowerCase() === "p") {
        event.preventDefault();
        if (pinpointSession) setPinpointSession(null);
        else void openPinpointLiveRef.current();
        return;
      }

      if (modifier && event.key === "[") {
        event.preventDefault();
        navigateBack(() => {
          if (artifactViewer) closeArtifactViewer();
          else if (activeAppModal) dispatchNavigation({ type: "closePanel" });
          else if (selectedAgentId) dispatchNavigation({ type: "closeAgent" });
          else if (showThread) dispatchNavigation({ type: "hideThread" });
        });
        return;
      }

      if (modifier && event.key === "]") {
        event.preventDefault();
        navigateForward();
        return;
      }

      if (event.key === "Escape") {
        const surface = appSurfaceStateRef.current;
        if (!shouldDismissOnEscape(event) || activeDialog() || surface.blockingModalOpen) return;
        if (surface.activeModal) {
          const modal = surface.activeModal;
          event.preventDefault();
          closeAppModal(modal, () => dismissAppModal(modal));
          return;
        }
        if (isTextInput(event.target)) return;
        if (surface.selectedAgentId) {
          event.preventDefault();
          closeSelectedAgent();
        } else if (surface.showThread) {
          event.preventDefault();
          closeThreadPanel();
        }
      }
    }

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activeChannelId,
    artifactViewer,
    editingAgentId,
    selectedAgentId,
    showChannelAgentsModal,
    showChannelSettingsModal,
    showCreateAgentModal,
    showCreateChannelModal,
    showActivityFeedModal,
    showTopicsModal,
    showOwnerProfileModal,
    showSettingsModal,
    pinpointSession,
    showNeedsYouModal,
    showGithubInboxModal,
    showSearchModal,
    showThread,
  ]);

  const channel = useMemo(() => {
    return data?.channels.find((c) => c.id === activeChannelId) ?? data?.channels[0] ?? null;
  }, [activeChannelId, data?.channels]);

  useEffect(() => {
    const target = data ? parseOpenTargetHash(window.location.hash) : null;
    if (!target) return;
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.search}`);
    openPushTargetRef.current(target);
  }, [data]);

  useEffect(() => {
    if (isTauriRuntime() || !("serviceWorker" in navigator)) return;
    void syncPushSubscription().catch(() => {});
    const workers = navigator.serviceWorker;
    function onWorkerMessage(event: MessageEvent) {
      if (event.data?.type === OPEN_TARGET_MESSAGE && isPushTarget(event.data.target)) {
        openPushTargetRef.current(event.data.target);
      }
    }
    workers.addEventListener("message", onWorkerMessage);
    return () => workers.removeEventListener("message", onWorkerMessage);
  }, []);

  useEffect(() => {
    if (!data || !window.location.hash.startsWith("#/message/")) return;
    const messageId = decodeURIComponent(window.location.hash.replace("#/message/", ""));
    const message = data.messages.find((item) => item.id === messageId || item.id.startsWith(messageId));
    if (!message) return;
    selectChannel(message.channel_id);
    revealThread(message.thread_root_id ?? message.id, message.channel_id);
    setFocusedMessageId(message.id);
    dispatchNavigation({ type: "switchTab", tab: "chat" });
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.search}`);
  }, [data]);

  useEffect(() => {
    function onPopState(event: PopStateEvent) {
      appModalHistoryBackPendingRef.current = false;
      const currentSnapshot = appHistorySnapshotRef.current;
      const targetHistoryState = isAppHistoryState(event.state) ? event.state : null;
      const historyState = !isMobileViewport()
        ? resolveAppModalHistoryPop(currentSnapshot, targetHistoryState)
        : targetHistoryState;
      if (historyState && historyState !== targetHistoryState) {
        window.history.replaceState(historyState, "");
      }
      if (!historyState) return;
      if (isMobileViewport()) {
        window.history.replaceState(null, "");
        appHistoryReadyRef.current = false;
        setAppHistoryPosition(0, 0);
        lastAppHistoryKeyRef.current = null;
        return;
      }
      appHistoryReadyRef.current = true;
      setAppHistoryPosition(historyState.index);
      const activeChannelIdFromState = historyState.activeChannelId ?? null;
      const activeThreadIdFromState = historyState.activeThreadId ?? null;
      const activeTabFromState = historyState.activeTab ?? "chat";
      historyFocusedMessageIdRef.current = historyState.focusedMessageId ?? null;
      lastAppHistoryKeyRef.current = appHistoryKey({
        ...historyState,
        activeChannelId: activeChannelIdFromState,
        activeThreadId: activeThreadIdFromState,
        activeTab: activeTabFromState,
      });
      dispatchNavigation({
        type: "restore",
        activeChannelId: activeChannelIdFromState,
        activeThreadId: activeThreadIdFromState,
        activeTab: activeTabFromState,
        selectedAgentId: historyState.selectedAgentId,
        threadRequested: historyState.showThread,
        showMobileSidebar: historyState.showMobileSidebar,
        activeModal: historyState.activeModal,
      });
      setFocusedMessageId(historyState.focusedMessageId ?? null);
    }

    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  // A layout effect, so the entry for a view is written while React commits
  // it. As a passive effect it could still be pending when a Back arrived;
  // popstate then marked the restore, the pending run took that mark for
  // itself, and the restored view was pushed as a new entry.
  useLayoutEffect(() => {
    // Steps dispatched from here on open a new intent, whether or not this
    // run writes anything for the current one.
    const intent = navigation.history.id !== historyWrittenIdRef.current ? navigation.history.mode : null;
    historyWrittenIdRef.current = navigation.history.id;
    if (!data || !activeChannelId) return;
    if (isMobileViewport()) {
      if (isAppHistoryState(window.history.state)) {
        window.history.replaceState(null, "");
      }
      appHistoryReadyRef.current = false;
      lastAppHistoryKeyRef.current = null;
      setAppHistoryPosition(0, 0);
      return;
    }

    const currentState = buildAppHistoryState(appHistoryIndexRef.current);
    const currentKey = appHistoryKey(currentState);

    if (intent === "none") {
      lastAppHistoryKeyRef.current = currentKey;
      return;
    }

    if (!appHistoryReadyRef.current) {
      const existingState = window.history.state;
      if (isAppHistoryState(existingState)) {
        appHistoryReadyRef.current = true;
        setAppHistoryPosition(existingState.index);
        const nextState = buildAppHistoryState(existingState.index);
        window.history.replaceState(nextState, "");
        lastAppHistoryKeyRef.current = appHistoryKey(nextState);
        return;
      }

      const baseState: AppHistoryState = {
        ...currentState,
        index: 0,
      };
      const baseKey = appHistoryKey(baseState);
      window.history.replaceState(baseState, "");
      appHistoryReadyRef.current = true;
      setAppHistoryPosition(0, 0);
      lastAppHistoryKeyRef.current = baseKey;

      if (baseKey === currentKey) return;
      const firstState = { ...currentState, index: 1 };
      window.history.pushState(firstState, "");
      setAppHistoryPosition(1, 1);
      lastAppHistoryKeyRef.current = appHistoryKey(firstState);
      return;
    }

    if (lastAppHistoryKeyRef.current === currentKey) return;

    const historyState = isAppHistoryState(window.history.state)
      ? window.history.state
      : null;
    const shouldReplaceActiveModal = shouldReplaceActiveAppModalHistory({
      activeModal: activeAppModal,
      currentIndex: appHistoryIndexRef.current,
      historyState,
    });

    if (intent === "replace" || shouldReplaceActiveModal) {
      const nextState = { ...currentState, index: appHistoryIndexRef.current };
      window.history.replaceState(nextState, "");
      setAppHistoryPosition(nextState.index);
      lastAppHistoryKeyRef.current = appHistoryKey(nextState);
      return;
    }

    const nextState = { ...currentState, index: appHistoryIndexRef.current + 1 };
    window.history.pushState(nextState, "");
    setAppHistoryPosition(nextState.index, nextState.index);
    lastAppHistoryKeyRef.current = appHistoryKey(nextState);
  }, [
    data,
    activeChannelId,
    activeThreadId,
    activeTab,
    selectedAgentId,
    activeAppModal,
    showMobileSidebar,
    showThread,
    navigation.history.id,
    navigation.history.mode,
  ]);

  const hasOpenBackSwipeBlocker = showChannelAgentsModal ||
    showChannelSettingsModal ||
    showCreateAgentModal ||
    showCreateChannelModal ||
    showActivityFeedModal ||
    showTopicsModal ||
    Boolean(artifactViewer) ||
    showOwnerProfileModal ||
    showSettingsModal ||
    Boolean(pinpointSession) ||
    showNeedsYouModal ||
    showGithubInboxModal ||
    showSearchModal;
  // Read by the edge-swipe handlers, which stay bound for the app's lifetime
  // so a swipe survives renders that land while the finger is down.
  backSwipeRef.current = {
    enabled: !showMobileSidebar && !hasOpenBackSwipeBlocker,
    surface: showThread || selectedAgentId ? "panel" : "sidebar",
    complete: () => {
      if (selectedAgentId) closeSelectedAgent();
      else if (showThread) closeThreadPanel();
      else openMobileSidebarFromContent();
    },
  };

  useEffect(() => {
    return subscribeTouchGestures((event) => {
      if (event.gesture === "three_finger_swipe") {
        if (event.direction === "down" && !showNeedsYouModal && !hasOpenBackSwipeBlocker) {
          openNeedsYouModal();
        } else if (event.direction === "up" && showNeedsYouModal) {
          closeAppModal("needs", () => dismissAppModal("needs"));
        }
        return;
      }
      if (
        event.gesture === "two_finger_swipe"
        && (event.direction === "left" || event.direction === "right")
        && !hasOpenBackSwipeBlocker
        && channel?.kind === "channel"
      ) {
        const tabs: readonly ActiveTab[] = ["chat", "tasks", "github", "wiki"];
        const next = nextChannelTabForSwipe(activeTab, event.direction, tabs);
        if (next) switchTab(next);
      }
    });
  }, [activeTab, channel?.kind, hasOpenBackSwipeBlocker, showNeedsYouModal, switchTab]);

  // The swiped pages follow the finger through their own inline transforms,
  // written once per frame without rendering React. On release they finish or
  // snap back, and only a finished swipe then navigates, so the panel slides
  // out instead of vanishing where the finger left it.
  useEffect(() => {
    // The app element mounts after the startup screen; each swipe takes the
    // one on screen when it starts, and the pages it moves.
    let app: HTMLElement | null = null;
    let surface: BackSwipeSurface = "sidebar";
    let pages: { element: HTMLElement; page: BackSwipePage }[] = [];
    let gesture: {
      startX: number;
      startY: number;
      lastX: number;
      offset: number;
      samples: BackSwipeSample[];
    } | null = null;
    let frame = 0;
    let offset = 0;
    let settling = false;

    function swipePages(element: HTMLElement, swiped: BackSwipeSurface) {
      const found: { element: HTMLElement; page: BackSwipePage }[] = [];
      const channel = element.querySelector<HTMLElement>(".conversation");
      if (swiped === "sidebar") {
        const home = element.querySelector<HTMLElement>(".sidebar");
        if (home) found.push({ element: home, page: "home" });
        if (channel) found.push({ element: channel, page: "channel" });
        return found;
      }
      if (!element.classList.contains("right-panel-active")) return found;
      for (const panel of element.querySelectorAll<HTMLElement>(".thread, .agent-drawer")) found.push({ element: panel, page: "panel" });
      if (channel && !element.classList.contains("mobile-sidebar-open")) found.push({ element: channel, page: "channel" });
      return found;
    }

    function startSwipe(element: HTMLElement, swiped: BackSwipeSurface) {
      app = element;
      surface = swiped;
      offset = 0;
      pages = swipePages(element, swiped);
      element.dataset.mobileSwipe = swiped;
      // The swipe moves the pages itself, including when it settles.
      for (const { element: moving, page } of pages) {
        moving.style.transition = "none";
        if (page === "panel") moving.style.boxShadow = "var(--mobile-back-swipe-shadow)";
      }
    }

    function setOffset(next: number) {
      offset = next;
      const width = window.innerWidth;
      for (const { element, page } of pages) element.style.transform = backSwipeTransform(surface, page, next, width);
    }

    function clearSwipe() {
      window.cancelAnimationFrame(frame);
      frame = 0;
      settling = false;
      gesture = null;
      window.removeEventListener("touchmove", onTouchMove, { capture: true });
      for (const { element } of pages) {
        for (const property of ["transform", "transition", "box-shadow"]) element.style.removeProperty(property);
      }
      pages = [];
      if (app) delete app.dataset.mobileSwipe;
      app = null;
    }

    function settle(complete: boolean, duration = BACK_SWIPE_SETTLE_MS, navigate = () => backSwipeRef.current.complete()) {
      window.removeEventListener("touchmove", onTouchMove, { capture: true });
      window.cancelAnimationFrame(frame);
      gesture = null;
      settling = true;
      const ms = prefersReducedMotion() ? 0 : duration;
      const from = offset, to = complete ? window.innerWidth : 0;
      const start = performance.now();
      // Frame by frame, as under the finger. A CSS transition would make
      // WebKit prepare a layer for the whole panel first, which freezes the
      // first frame for as long as a long thread takes to paint.
      const step = (now: number) => {
        const t = ms ? Math.min(1, Math.max(0, (now - start) / ms)) : 1;
        setOffset(from + (to - from) * mobileNavEase(t));
        frame = window.requestAnimationFrame(t < 1 ? step : () => {
          frame = 0;
          // Navigate synchronously, so the closed state is on screen before
          // the swipe's own positions are dropped.
          if (complete) flushSync(navigate);
          clearSwipe();
        });
      };
      frame = window.requestAnimationFrame(step);
    }

    // A Back button slides the panel out the way a finished swipe does.
    slidePanelOutRef.current = (navigate) => {
      const element = appRef.current;
      if (!element || !isMobileViewport() || prefersReducedMotion() || gesture || settling) return false;
      startSwipe(element, "panel");
      settle(true, MOBILE_NAVIGATION_MS, navigate);
      return true;
    };

    function onTouchStart(event: TouchEvent) {
      if (settling) return;
      if (gesture) {
        // A second finger cancels the swipe.
        settle(false);
        return;
      }
      // Portalled dialogs (including image previews) own their gestures. An
      // edge pan inside one must not navigate away from its owning thread/DM.
      if (!isMobileViewport() || !backSwipeRef.current.enabled || activeDialog()
        || event.touches.length !== 1 || isTextInput(event.target) || isActionControl(event.target)) return;
      const touch = event.touches[0];
      const element = appRef.current;
      if (touch.clientX > BACK_SWIPE_EDGE_PX || !element) return;
      gesture = { startX: touch.clientX, startY: touch.clientY, lastX: touch.clientX, offset: BACK_SWIPE_PEEK_PX, samples: [] };
      addBackSwipeSample(gesture.samples, { x: touch.clientX, t: event.timeStamp });
      window.addEventListener("touchmove", onTouchMove, { passive: false, capture: true });
      startSwipe(element, backSwipeRef.current.surface);
      setOffset(BACK_SWIPE_PEEK_PX);
    }

    function onTouchMove(event: TouchEvent) {
      if (!gesture || event.touches.length !== 1) return;
      if (activeDialog()) {
        settle(false);
        return;
      }
      const touch = event.touches[0];
      const deltaX = touch.clientX - gesture.startX;
      const deltaY = Math.abs(touch.clientY - gesture.startY);
      if (deltaY > BACK_SWIPE_MAX_VERTICAL_PX && Math.abs(deltaX) < BACK_SWIPE_MIN_HORIZONTAL_PX) {
        settle(false);
        return;
      }
      if (Math.abs(deltaX) > 10 && event.cancelable) event.preventDefault();
      gesture.lastX = touch.clientX;
      gesture.offset = Math.max(BACK_SWIPE_PEEK_PX, Math.min(window.innerWidth, deltaX));
      addBackSwipeSample(gesture.samples, { x: touch.clientX, t: event.timeStamp });
      if (!frame) {
        frame = window.requestAnimationFrame(() => {
          frame = 0;
          if (gesture) setOffset(gesture.offset);
        });
      }
    }

    function onTouchEnd(event: TouchEvent) {
      if (!gesture) return;
      const distance = Math.max(0, gesture.lastX - gesture.startX);
      const velocity = backSwipeReleaseVelocity(gesture.samples, event.timeStamp);
      settle(!activeDialog() && completesBackSwipe(distance, window.innerWidth, velocity));
    }

    function onTouchCancel() {
      if (gesture) settle(false);
    }

    window.addEventListener("touchstart", onTouchStart, { passive: true, capture: true });
    window.addEventListener("touchend", onTouchEnd, { passive: true, capture: true });
    window.addEventListener("touchcancel", onTouchCancel, { passive: true, capture: true });
    return () => {
      window.removeEventListener("touchstart", onTouchStart, { capture: true });
      window.removeEventListener("touchend", onTouchEnd, { capture: true });
      window.removeEventListener("touchcancel", onTouchCancel, { capture: true });
      slidePanelOutRef.current = () => false;
      clearSwipe();
    };
  }, []);

  useEffect(() => {
    function onTouchStart(event: TouchEvent) {
      if (!isMobileViewport() || !isActionControl(event.target) || isTextInput(event.target)) return;
      if (event.target instanceof HTMLElement && event.target.closest(".composer, .reply-composer")) return;
      if (document.activeElement instanceof HTMLElement && isTextInput(document.activeElement)) {
        document.activeElement.blur();
      }
    }

    window.addEventListener("touchstart", onTouchStart, { passive: true, capture: true });
    return () => {
      window.removeEventListener("touchstart", onTouchStart, { capture: true });
    };
  }, []);

  // The iPhone keyboard pans the page instead of resizing it; the phone layout
  // sizes itself from the part the keyboard leaves visible instead.
  useEffect(() => (isTauriRuntime() ? undefined : followVisualViewport()), []);

  useEffect(() => {
    function updateComposerFocus() {
      const activeElement = document.activeElement;
      const isFocused = Boolean(
        isMobileViewport()
          && activeElement instanceof HTMLElement
          && isTextInput(activeElement)
          && activeElement.closest(".composer, .reply-composer, .decision-note"),
      );
      setMobileComposerFocused((current) => current === isFocused ? current : isFocused);
    }

    function onFocusOut() {
      window.requestAnimationFrame(updateComposerFocus);
    }

    window.addEventListener("focusin", updateComposerFocus);
    window.addEventListener("focusout", onFocusOut);
    window.addEventListener("resize", updateComposerFocus);
    updateComposerFocus();
    return () => {
      window.removeEventListener("focusin", updateComposerFocus);
      window.removeEventListener("focusout", onFocusOut);
      window.removeEventListener("resize", updateComposerFocus);
    };
  }, []);

  const visibleMessages = useMemo(() => {
    return (data?.messages ?? []).filter((message) => !isProgressOnlyMessage(message));
  }, [data?.messages]);

  // A streaming reply only gets a row once visible text has landed; the empty
  // placeholder reserved at run start stays out of the list (the progress dock
  // already shows that the agent is working).
  // A card its agent withdrew no longer matters, so it leaves the thread.
  // Root-level cards stay (collapsed) because they may anchor replies.
  // Read markers keep using visibleMessages, so hidden cards still count as read.
  const withdrawnDecisionReplyIds = useMemo(() => new Set((data?.decisions ?? [])
    .filter((decision) => decision.status === "withdrawn" && decision.thread_root_id)
    .map((decision) => decision.message_id)), [data?.decisions]);
  const conversationMessages = useMemo(() => (data?.messages ?? []).filter((message) =>
    !withdrawnDecisionReplyIds.has(message.id)
    && ((message.delivery_state === "streaming" && messageHasVisibleContent(message))
      || !isProgressOnlyMessage(message))), [data?.messages, withdrawnDecisionReplyIds]);
  const rootMessages = useMemo(() => {
    if (!channel) return [];
    return conversationMessages.filter((m) => m.channel_id === channel.id && !m.thread_root_id);
  }, [conversationMessages, channel]);
  const hasMoreRootMessages = Boolean(
    channel &&
    olderChannelBeforeSeqRef.current.has(channel.id) &&
    !exhaustedOlderChannelIds.has(channel.id),
  );
  const isLoadingOlderRootMessages = Boolean(channel && loadingOlderChannelIds.has(channel.id));

  useEffect(() => {
    if (
      !activeChannelId
      || !pendingChannelRestoreRef.current.has(activeChannelId)
    ) {
      return;
    }
    const hydration = threadHydrationForChannel(
      activeChannelId,
      initializedOlderChannelIdsRef.current.has(activeChannelId)
        && !loadingOlderChannelIdsRef.current.has(activeChannelId),
    );
    if (hydration.status === "pending") return;
    pendingChannelRestoreRef.current.delete(activeChannelId);
    if (isMobileViewport() || threadExpanded || compactDesktop) return;
    openThread(hydration.threadId, activeChannelId);
    dispatchNavigation({ type: "restoreThreadPanel", open: Boolean(hydration.threadId) });
  }, [activeChannelId, compactDesktop, data?.messages, loadingOlderChannelIds, threadExpanded]);

  const activeRoot = activeThreadId ? rootMessages.find((m) => m.id === activeThreadId) ?? null : null;

  useEffect(() => {
    if (!data || !activeChannelId || !activeThreadId) return;
    if (!initializedOlderChannelIdsRef.current.has(activeChannelId)) return;
    const rootExists = data.messages.some((message) => (
      message.id === activeThreadId
      && message.channel_id === activeChannelId
      && !message.thread_root_id
    ));
    if (rootExists || loadingThreadIdsRef.current.has(activeThreadId)) return;
    dispatchNavigation({ type: "selectThread", threadId: null, channelId: activeChannelId });
  }, [activeChannelId, activeThreadId, data]);

  const activeThreadReplyStart = activeRoot ? threadReplyStarts[activeRoot.id] : undefined;
  const replies = useMemo(() => {
    if (!activeRoot) return [];
    const threadReplies = conversationMessages.filter((m) => m.thread_root_id === activeRoot.id);
    return repliesInLoadedRun(threadReplies, activeThreadReplyStart, focusedMessageId);
  }, [conversationMessages, activeRoot, activeThreadReplyStart, focusedMessageId]);

  const threadReplySummaries = useMemo(
    () => buildThreadReplySummaries(visibleMessages, data?.thread_activities ?? []),
    [visibleMessages, data?.thread_activities],
  );

  const threadReplyCounts = useMemo(() => {
    return Object.fromEntries(
      Object.entries(threadReplySummaries).map(([rootId, summary]) => [rootId, summary.count]),
    );
  }, [threadReplySummaries]);

  const messagesById = useMemo(() => {
    return new Map(visibleMessages.map((message) => [message.id, message]));
  }, [visibleMessages]);

  // A jump to a reply older than the loaded run loads every reply up to it.
  useEffect(() => {
    if (!showThread || !activeThreadId || !focusedMessageId) return;
    if (activeThreadReplyStart === undefined || activeThreadReplyStart === null) return;
    const target = messagesById.get(focusedMessageId);
    if (!target || target.thread_root_id !== activeThreadId || !(target.seq > 0) || target.seq >= activeThreadReplyStart) return;
    const threadId = activeThreadId;
    const request = `${threadId}:${target.id}`;
    if (threadJumpRequestRef.current === request) return;
    threadJumpRequestRef.current = request;
    const baseline = new Map(data?.messages.map((row) => [row.id, row]));
    void apiInvoke("load_thread_page", { threadRootId: threadId, sinceSeq: target.seq, limit: THREAD_PAGE_REPLIES })
      .then((page) => applyThreadPage(threadId, page, baseline))
      .catch((err) => setAppError(errorMessage(err, "Couldn’t load thread")))
      .finally(() => {
        if (threadJumpRequestRef.current === request) threadJumpRequestRef.current = null;
      });
  }, [showThread, activeThreadId, focusedMessageId, activeThreadReplyStart, messagesById]);

  const threadActivitiesByRoot = useMemo(() => {
    return new Map((data?.thread_activities ?? []).map((activity) => [activity.thread_root_id, activity]));
  }, [data?.thread_activities]);

  const ownerMentionHandles = useMemo(() => {
    return buildOwnerMentionHandles(data?.owner_profile?.display_name, data?.agents ?? []);
  }, [data?.owner_profile?.display_name, data?.agents]);

  const allActivityFeedItems = useMemo(() => data ? buildActivityFeedItems({
    channels: data.channels,
    agents: data.agents,
    messages: visibleMessages,
    threadActivities: data.thread_activities,
    unfollowedThreadIds: locallyUnfollowedThreadIds,
    ownerMentionHandles,
    readItems: readActivityFeedItems,
  }) : [], [
    data?.channels,
    data?.agents,
    data?.thread_activities,
    visibleMessages,
    locallyUnfollowedThreadIds,
    ownerMentionHandles,
    readActivityFeedItems,
  ]);

  const activityFeedItems = useMemo(() => {
    return allActivityFeedItems
      .filter((item) => {
        const dismissedAt = dismissedActivityFeedItems[item.dismissId];
        if (!dismissedAt) return true;
        return new Date(item.timestamp).getTime() > new Date(dismissedAt).getTime();
      })
      .map((item) => {
        const readAt = readActivityFeedItems[item.id];
        if (!readAt || new Date(item.timestamp).getTime() > new Date(readAt).getTime()) {
          return item;
        }
        return { ...item, unread: false };
      })
      .sort(compareActivityFeedItems)
      .slice(0, 120);
  }, [allActivityFeedItems, dismissedActivityFeedItems, readActivityFeedItems]);

  const activityFeedUnreadCount = useMemo(() => {
    if (!data) return 0;
    return countActivityFeedUnread({
      channels: data.channels,
      threadActivities: data.thread_activities,
      messages: visibleMessages,
      unfollowedThreadIds: locallyUnfollowedThreadIds,
      dismissedItems: dismissedActivityFeedItems,
      readItems: readActivityFeedItems,
    });
  }, [
    data?.channels,
    data?.thread_activities,
    visibleMessages,
    locallyUnfollowedThreadIds,
    dismissedActivityFeedItems,
    readActivityFeedItems,
  ]);

  async function refreshActiveTopics(includeArchived = topicsIncludeArchivedRef.current, silent = false) {
    if (includeArchived) topicsIncludeArchivedRef.current = true;
    const requestId = topicsRequestRef.current + 1;
    topicsRequestRef.current = requestId;
    if (!silent) setTopicsLoading(true);
    try {
      const list = await apiInvoke("load_active_topics", {
        channelId: null,
        includeArchived: topicsIncludeArchivedRef.current,
      });
      if (topicsRequestRef.current !== requestId) return;
      if (Array.isArray(list)) {
        setRawActiveTopics(list);
      }
    } catch (err) {
      if (topicsRequestRef.current !== requestId) return;
      if (!silent) console.error("Failed to load active topics", err);
    } finally {
      if (topicsRequestRef.current === requestId && !silent) setTopicsLoading(false);
    }
  }

  useEffect(() => {
    if (!bootReady || !data) return;
    const timer = window.setTimeout(() => {
      void refreshActiveTopics(topicsIncludeArchivedRef.current, true);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [bootReady]);

  useEffect(() => {
    if (!bootReady || !data) return;
    if (activeTab === "tasks" || showTopicsModal) {
      void refreshActiveTopics(topicsIncludeArchivedRef.current, rawActiveTopics !== null);
    }
  }, [activeTab, showTopicsModal, activeChannelId, bootReady]);

  const enrichedTopics = useMemo(() => {
    if (!data) return [];
    const baseTopics = rawActiveTopics ?? fallbackTopicsFromBootstrap({
      channels: data.channels,
      tasks: data.tasks,
      threadActivities: data.thread_activities,
      messages: visibleMessages,
    });
    return enrichActiveTopics({
      topics: baseTopics,
      agents: data.agents,
      workItems: data.agent_work_items,
      decisions: data.decisions ?? [],
      threadActivities: data.thread_activities,
      tasks: data.tasks,
    });
  }, [
    data?.channels,
    data?.tasks,
    data?.thread_activities,
    data?.agents,
    data?.agent_work_items,
    data?.decisions,
    visibleMessages,
    rawActiveTopics,
  ]);

  const activeTopicsCount = useMemo(
    () => enrichedTopics.filter((topic) => !topic.is_archived).length,
    [enrichedTopics],
  );

  const activeTopicByThreadId = useMemo(
    () => new Map(enrichedTopics.map((topic) => [topic.thread_root_id, topic])),
    [enrichedTopics],
  );

  async function updateThreadTopic(
    threadRootId: string,
    patch: { title?: string | null; pinned?: boolean | null; archived?: boolean | null },
  ) {
    setRawActiveTopics((current) => {
      if (!current) return current;
      const nowIso = new Date().toISOString();
      return current.map((topic) => {
        if (topic.thread_root_id !== threadRootId) return topic;
        const nextPinned = patch.pinned !== undefined && patch.pinned !== null ? patch.pinned : (patch.archived ? false : topic.pinned);
        const nextArchived = patch.archived !== undefined && patch.archived !== null
          ? patch.archived
          : (patch.pinned ? false : topic.is_archived);
        const hasTitlePatch = patch.title !== undefined && patch.title !== null;
        const trimmedTitle = hasTitlePatch ? patch.title!.trim() : "";
        const nextTitle = hasTitlePatch && trimmedTitle
          ? trimmedTitle
          : topic.title;
        return {
          ...topic,
          title: nextTitle,
          custom_title: hasTitlePatch ? Boolean(trimmedTitle) : topic.custom_title,
          title_source: hasTitlePatch ? (trimmedTitle ? "owner" : "") : topic.title_source,
          pinned: nextPinned,
          archived_at: nextArchived ? nowIso : null,
          is_archived: nextArchived,
        };
      });
    });
    try {
      await apiInvoke("update_thread_topic", {
        threadRootId,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
        ...(patch.archived !== undefined ? { archived: patch.archived } : {}),
      });
      await refreshActiveTopics(topicsIncludeArchivedRef.current, true);
    } catch (err) {
      setAppError(errorMessage(err, "Couldn’t update topic"));
      void refreshActiveTopics(topicsIncludeArchivedRef.current, true);
    }
  }

  async function openTopicItem(topic: EnrichedTopic) {
    if (showTopicsModal) dismissAppModal("topics");
    try {
      await revealMessageById(topic.thread_root_id, { focus: false });
    } catch (err) {
      setAppError(errorMessage(err, "Couldn’t open topic"));
      console.error(err);
    }
  }

  const savedMessageIds = useMemo(() => {
    return new Set(data?.saved_messages.map((item) => item.message_id) ?? []);
  }, [data?.saved_messages]);

  const githubInboxUnread = useMemo(() => githubInboxUnreadCount(data?.github_inbox), [data?.github_inbox]);

  const decisionStoreRef = useRef<DecisionStore | null>(null);
  if (!decisionStoreRef.current) decisionStoreRef.current = new DecisionStore();
  const decisionStore = decisionStoreRef.current;
  decisionStore.actions = {
    answer: async (decision, optionId, note) => {
      await apiInvoke("answer_decision", { decisionId: decision.id, optionId, note: note || null });
      await reloadUiState(["decisions"]);
    },
    dismiss: async (decision) => {
      await apiInvoke("dismiss_decision", { decisionId: decision.id });
      await reloadUiState(["decisions"]);
    },
  };
  useLayoutEffect(() => {
    decisionStore.set(data?.decisions);
  }, [data?.decisions, decisionStore]);

  const cliVersionStoreRef = useRef<CliVersionStore | null>(null);
  if (!cliVersionStoreRef.current) {
    cliVersionStoreRef.current = new CliVersionStore({
      load: (runtime) => apiInvoke("load_cli_version", { runtime }),
    });
  }
  const cliVersionStore = cliVersionStoreRef.current;
  cliVersionStore.askAgent = sendOwnerMessageToAgent;

  const agentContextStoreRef = useRef<AgentContextStore | null>(null);
  if (!agentContextStoreRef.current) agentContextStoreRef.current = new AgentContextStore();
  const agentContextStore = agentContextStoreRef.current;
  useEffect(() => {
    agentContextStore.set(latestContextTokens(data?.agents ?? [], data?.agent_runs ?? []));
  }, [data?.agents, data?.agent_runs, agentContextStore]);

  const needsYou = useMemo(
    () => deriveNeedsYou(data?.decisions, data?.tasks ?? [], data?.thread_activities ?? [], Date.now()),
    // Opening the view re-derives idle ages against the current clock.
    [data?.decisions, data?.tasks, data?.thread_activities, showNeedsYouModal],
  );
  const fleet = useMemo(
    () => deriveFleetSnapshot({
      agents: data?.agents ?? [],
      runs: data?.agent_runs ?? [],
      workItems: data?.agent_work_items ?? [],
      activities: data?.agent_activities ?? [],
      channels: data?.channels ?? [],
      needsYou,
    }),
    [data?.agents, data?.agent_runs, data?.agent_work_items, data?.agent_activities, data?.channels, needsYou],
  );
  const hasData = Boolean(data);
  useEffect(() => {
    // Mirror the Needs-you count on the Home Screen icon (installed web app).
    if (hasData) setAppBadge(needsYou.count);
  }, [hasData, needsYou.count]);

  const visibleTasks = useMemo(() => {
    if (!data || !channel) return [];
    if (channel.kind === "dm") return [];
    return data.tasks.filter((task) => task.channel_id === channel.id);
  }, [data, channel]);

  const channelMemberIds = useMemo(() => {
    if (!data || !channel) return new Set<string>();
    return new Set(data.channel_members.filter((member) => member.channel_id === channel.id).map((member) => member.agent_id));
  }, [data, channel]);

  const channelAgents = useMemo(() => {
    if (!data || !channel) return [];
    return data.agents.filter((agent) => channelMemberIds.has(agent.id));
  }, [data, channel, channelMemberIds]);

  const activeTask = useMemo(() => {
    if (!data || !activeRoot) return null;
    return data.tasks.find((task) => task.message_id === activeRoot.id) ?? null;
  }, [data, activeRoot]);

  const activeChannelReadThroughSeq = useMemo(() => visibleMessages.reduce((seq, message) =>
    message.channel_id === activeChannelId ? Math.max(seq, message.seq) : seq, 0), [visibleMessages, activeChannelId]);
  const [channelReadLocation, setChannelReadLocation] = useState<ChannelReadLocation | null>(null);
  const isChannelReady = Boolean(channel && initializedOlderChannelIdsRef.current.has(channel.id));
  useVisibleChannelRead({
    channelId: activeChannelId, latestRootId: rootMessages[rootMessages.length - 1]?.id ?? null,
    throughSeq: activeChannelReadThroughSeq, unreadCount: channel?.unread_count ?? 0,
    ready: isChannelReady, active: activeTab === "chat", location: channelReadLocation,
  });

  // Primitive derivations so effects can depend on stable values instead of the
  // `data.channels` array reference, which is recreated by every bootstrap
  // refresh even when nothing changed (previously this re-armed mark_channel_read
  // on each refresh and fed a self-sustaining full-refresh loop).
  const activeChannelExists = useMemo(() => {
    if (!activeChannelId) return false;
    return Boolean(data?.channels.some((item) => item.id === activeChannelId));
  }, [data?.channels, activeChannelId]);
  const activeGithubUnreadCount = useMemo(() => {
    if (!activeChannelId) return 0;
    const activeChannel = data?.channels.find((item) => item.id === activeChannelId);
    // Notification counts clear as threads are read, not when the tab opens.
    if (!activeChannel || activeChannel.github_unread_from_inbox) return 0;
    return activeChannel.github_unread_count;
  }, [data?.channels, activeChannelId]);

  const activeRunFor = useCallback((agentId: string) => {
    return data?.agent_runs.find((run) => run.agent_id === agentId && ACTIVE_RUN_STATUSES.has(run.status)) ?? null;
  }, [data?.agent_runs]);

  const selectedAgent = useMemo(() => {
    if (!data || !selectedAgentId) return null;
    return data.agents.find((agent) => agent.id === selectedAgentId) ?? null;
  }, [data, selectedAgentId]);

  const hasAntigravityAgent = Boolean(data?.agents.some((agent) => agent.runtime === "antigravity"));
  const wantsAntigravityCaps =
    hasAntigravityAgent ||
    showCreateAgentModal ||
    Boolean(editingAgentId) ||
    selectedAgent?.runtime === "antigravity";

  useEffect(() => {
    if (!wantsAntigravityCaps) return;
    if (antigravityCapsLoadedRef.current && !showCreateAgentModal && !editingAgentId && selectedAgent?.runtime !== "antigravity") {
      return;
    }
    void refreshAntigravityCapabilities(false);
  }, [wantsAntigravityCaps, showCreateAgentModal, editingAgentId, selectedAgent?.id, selectedAgent?.runtime]);

  const visibleThreadId = showThread && !selectedAgent ? activeThreadId : null;
  const visibleThreadActivity = visibleThreadId ? threadActivitiesByRoot.get(visibleThreadId) : undefined;
  useVisibleThreadRead({
    threadId: visibleThreadId, unreadCount: visibleThreadActivity?.unread_count ?? 0,
    latestActivityAt: visibleThreadActivity?.latest_activity_at ?? null,
  });

  const selectedAgentRun = useMemo(() => {
    if (!selectedAgent) return null;
    return activeRunFor(selectedAgent.id);
  }, [selectedAgent, activeRunFor]);

  const selectedAgentActivities = useMemo(() => {
    if (!data || !selectedAgent) return [];
    return data.agent_activities
      .filter((activity) => activity.agent_id === selectedAgent.id || activity.agent_handle === selectedAgent.handle)
      .slice(0, 80);
  }, [data, selectedAgent]);

  const selectedAgentRuns = useMemo(() => {
    if (!data || !selectedAgent) return [];
    return data.agent_runs.filter((run) => run.agent_id === selectedAgent.id);
  }, [data, selectedAgent]);

  const selectedAgentPerformance = useMemo(() => {
    return buildAgentPerformance(selectedAgentActivities, selectedAgentRuns);
  }, [selectedAgentActivities, selectedAgentRuns]);

  const selectedAgentLiveActivity = useMemo(() => {
    return selectedAgentActivities.find((activity) => activity.run_id === selectedAgentRun?.id)
      ?? selectedAgentActivities.find((activity) => activity.kind in ACTIVITY_PHASE_LABELS)
      ?? null;
  }, [selectedAgentActivities, selectedAgentRun]);

  const selectedAgentPhase = selectedAgent ? (selectedAgentRun
    ? {
        kind: selectedAgentLiveActivity?.phase ?? selectedAgentLiveActivity?.kind ?? "run",
        label: selectedAgentLiveActivity ? phaseForActivity(selectedAgentLiveActivity.phase || selectedAgentLiveActivity.kind) : "Running",
        detail: selectedAgentLiveActivity?.summary || selectedAgentLiveActivity?.detail || "Waiting for the agent…",
      }
    : {
        kind: selectedAgent.status,
        label: selectedAgent.status,
        detail: "Idle.",
      }) : null;

  const selectedAgentWorkItems = useMemo(() => {
    if (!data || !selectedAgent) return [];
    return data.agent_work_items
      .filter((item) => item.agent_id === selectedAgent.id && item.status !== "silent");
  }, [data, selectedAgent]);

  const searchResults = useMemo(() => {
    if (!data) return [];
    const query = searchQuery.trim().toLowerCase();
    if (!query) return [];
    const channelById = new Map(data.channels.map((item) => [item.id, item]));
    const agentById = new Map(data.agents.map((item) => [item.id, item]));
    const channelLabel = (channelId: string | null) => {
      if (!channelId) return "No channel";
      const target = channelById.get(channelId);
      if (!target) return "Unknown channel";
      if (target.kind === "dm") {
        const agent = target.dm_agent_id ? agentById.get(target.dm_agent_id) : null;
        return agent ? `DM with @${agent.handle}` : "Direct message";
      }
      return `#${target.name}`;
    };
    const includes = (value: string) => value.toLowerCase().includes(query);
    const results: SearchResult[] = [];

    if (searchScopeAllows(searchScope, "channels")) {
      results.push(...data.channels
        .filter((item) => {
        const dmAgent = item.kind === "dm" ? data.agents.find((agent) => agent.id === item.dm_agent_id) : null;
          return includes(`${item.name} ${visibleChannelDescription(item.description)} ${dmAgent?.handle ?? ""} ${dmAgent?.display_name ?? ""}`);
        })
        .map((item) => {
        const dmAgent = item.kind === "dm" ? data.agents.find((agent) => agent.id === item.dm_agent_id) : null;
        return {
          id: item.id,
          kind: item.kind === "dm" ? "dm" : "channel",
          title: item.kind === "dm" ? `@${dmAgent?.handle ?? "agent"}` : `#${item.name}`,
          detail: item.kind === "dm" ? dmAgent?.display_name ?? "direct message" : visibleChannelDescription(item.description) || "channel",
          excerpt: item.kind === "dm" ? dmAgent?.description ?? "" : visibleChannelDescription(item.description),
          createdAt: null,
          channelId: item.id,
          threadId: null,
          agentId: dmAgent?.id ?? null,
        };
        }).slice(0, 10));
    }

    if (searchScopeAllows(searchScope, "tasks")) {
      results.push(...data.tasks
        .filter((item) =>
          matchesSearchTime(item.updated_at, searchTimeRange) &&
          includes(`${item.title} ${item.status} ${item.channel_name} ${item.assignee_name ?? ""}`))
        .map((item) => ({
        id: item.id,
        kind: "task",
        title: `#${item.number} ${item.title}`,
        detail: `${isDmChannelName(item.channel_name) ? "DM" : item.channel_name} · ${item.status.replace("_", " ")}`,
        excerpt: item.assignee_name ? `Assigned to ${item.assignee_name}` : "Unassigned",
        createdAt: item.updated_at,
        channelId: item.channel_id,
        threadId: item.message_id,
        agentId: null,
      })).slice(0, 12));
    }

    if (searchScopeAllows(searchScope, "messages")) {
      results.push(...messageSearchResults
        .filter((item) => !isProgressOnlyMessage(item))
        .filter((item) =>
          matchesSearchTime(item.created_at, searchTimeRange) &&
          includes(`${item.sender_name} ${item.body} ${channelLabel(item.channel_id)}`))
        .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
        .map((item) => ({
        id: item.id,
        kind: item.thread_root_id ? "reply" : "message",
        title: item.sender_name,
        detail: `${channelLabel(item.channel_id)} · ${item.thread_root_id ? "thread reply" : "message"} · ${formatTime(item.created_at)}`,
        excerpt: firstLines(markdownPreviewText(item.body), 2),
        createdAt: item.created_at,
        channelId: item.channel_id,
        threadId: item.thread_root_id ?? item.id,
        agentId: item.sender_agent_id,
        senderRole: item.sender_role,
      })).slice(0, 40));
    }

    if (searchScopeAllows(searchScope, "artifacts")) {
      results.push(...data.artifacts
        .filter((item) =>
          matchesSearchTime(item.created_at, searchTimeRange) &&
          includes(`${item.title} ${item.summary} ${item.content} ${item.kind} ${channelLabel(item.channel_id)}`))
        .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
        .map((item) => ({
        id: item.id,
        kind: "artifact",
        title: item.title,
        detail: `${item.kind} · ${channelLabel(item.channel_id)} · ${formatTime(item.created_at)}`,
        excerpt: firstLines(markdownPreviewText(item.summary || item.content), 2),
        createdAt: item.created_at,
        channelId: item.channel_id,
        threadId: item.thread_root_id ?? item.message_id,
        agentId: item.creator_agent_id,
      })).slice(0, 20));
    }

    if (searchScopeAllows(searchScope, "agents")) {
      results.push(...data.agents
        .filter((item) => includes(`${item.handle} ${item.display_name} ${item.runtime} ${item.model} ${item.description}`))
        .map((item) => ({
        id: item.id,
        kind: "agent",
        title: `@${item.handle}`,
        detail: `${item.display_name} · ${item.runtime} · ${item.status}`,
        excerpt: item.description,
        createdAt: null,
        channelId: null,
        threadId: null,
        agentId: item.id,
      })).slice(0, 10));
    }

    if (searchScopeAllows(searchScope, "activity")) {
      results.push(...data.agent_activities
        .filter((item) =>
          matchesSearchTime(item.created_at, searchTimeRange) &&
          includes(`${item.agent_handle} ${item.kind} ${item.title} ${item.detail}`))
        .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
        .map((item) => ({
        id: item.id,
        kind: "activity",
        title: item.title,
        detail: `${item.agent_handle || "unknown"} · ${formatTime(item.created_at)}`,
        excerpt: item.detail,
        createdAt: item.created_at,
        channelId: null,
        threadId: null,
        agentId: item.agent_id,
      })).slice(0, 16));

      results.push(...data.agent_work_items
        .filter((item) =>
          item.status !== "silent" &&
          matchesSearchTime(item.updated_at, searchTimeRange) &&
          includes(`${item.agent_handle} ${item.status} ${item.title} ${item.context}`))
        .sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime())
        .map((item) => ({
        id: item.id,
        kind: "request",
        title: item.title,
        detail: `${agentRequestSourceLabel(item.source_kind, item.task_number)} · ${item.agent_handle} · ${item.status} · ${channelLabel(item.channel_id)}`,
        excerpt: firstLines(item.context, 2),
        createdAt: item.updated_at,
        channelId: item.channel_id,
        threadId: item.thread_root_id,
        agentId: item.agent_id,
      })).slice(0, 16));
    }

    if (searchScopeAllows(searchScope, "wiki")) {
      results.push(...wikiSearchResults
        .filter((item) => matchesSearchTime(item.updated_at, searchTimeRange))
        .map((item) => ({
          id: `wiki-${item.channel_id}`,
          kind: "wiki",
          title: item.channel_kind === "dm" ? "DM wiki" : `#${item.channel_name} wiki`,
          detail: `rev ${item.rev_short_id} · ${item.author} · ${formatTime(item.updated_at)}`,
          excerpt: markdownPreviewText(item.snippet),
          createdAt: item.updated_at,
          channelId: item.channel_id,
          threadId: null,
          agentId: null,
        })).slice(0, 10));
    }

    return results.slice(0, 80);
  }, [data, messageSearchResults, wikiSearchResults, searchQuery, searchScope, searchTimeRange]);

  function taskForMessage(messageId: string) {
    return data?.tasks.find((task) => task.message_id === messageId) ?? null;
  }

  function normalizedChannelNameInput(value: string) {
    return value.trim().replace(/^#+/, "").toLowerCase().replace(/ /g, "-");
  }

  function channelNameExists(normalizedName: string, excludeChannelId?: string) {
    return Boolean(data?.channels.some((item) => (
      item.id !== excludeChannelId &&
      item.name === normalizedName
    )));
  }

  function duplicateChannelNameMessage(normalizedName: string) {
    return `#${normalizedName} already exists`;
  }

  function isDuplicateChannelNameError(message: string) {
    return message.startsWith("channel #") && message.endsWith(" already exists");
  }

  const normalizedNewChannelName = normalizedChannelNameInput(newChannel);
  const newChannelDuplicateError = normalizedNewChannelName && channelNameExists(normalizedNewChannelName)
    ? duplicateChannelNameMessage(normalizedNewChannelName)
    : null;
  const newChannelNameError = newChannelDuplicateError || newChannelNameSubmitError;

  useEffect(() => {
    setChannelNameDraft(channel?.name ?? "");
    setChannelDescriptionDraft(channel ? visibleChannelDescription(channel.description) : "");
  }, [channel?.id, channel?.name, channel?.description]);

  useEffect(() => {
    if (channel?.kind !== "dm") return;
    dispatchNavigation({ type: "switchTab", tab: "chat" });
    setShowChannelSettingsModal(false);
    setShowChannelAgentsModal(false);
  }, [channel?.id, channel?.kind]);

  useEffect(() => {
    if (
      !activeChannelId
      || initializedOlderChannelIdsRef.current.has(activeChannelId)
      || !activeChannelExists
    ) {
      return;
    }
    void loadChannelMessages(activeChannelId);
  }, [activeChannelId, activeChannelExists]);

  useEffect(() => {
    if (
      activeTab !== "github"
      || !activeChannelId
      || !activeChannelExists
      || activeGithubUnreadCount <= 0
    ) {
      return;
    }
    apiInvoke("mark_github_review_attention_read", { channelId: activeChannelId })
      .catch((err) => console.error(err));
  }, [activeChannelId, activeChannelExists, activeGithubUnreadCount, activeTab]);

  async function createChannel() {
    if (createChannelSubmittingRef.current) return;
    const name = normalizedChannelNameInput(newChannel);
    if (!name) return;
    if (channelNameExists(name)) {
      setNewChannelNameSubmitError(duplicateChannelNameMessage(name));
      return;
    }
    const agentIds = Array.from(newChannelAgentIds);
    let result: { channelId?: string };
    const shouldReturnToMobileHome = createChannelOpenedFromMobileHomeRef.current;
    createChannelSubmittingRef.current = true;
    setCreateChannelSubmitting(true);
    try {
      result = await apiInvoke("create_channel", {
        name,
        agentIds: agentIds.length > 0 ? agentIds : undefined,
      });
    } catch (err) {
      const message = errorMessage(err, "create_channel failed");
      if (isDuplicateChannelNameError(message)) {
        setNewChannelNameSubmitError(duplicateChannelNameMessage(name));
        setAppError(null);
      } else {
        setAppError(message);
        console.error(err);
      }
      return;
    } finally {
      createChannelSubmittingRef.current = false;
      setCreateChannelSubmitting(false);
    }
    setNewChannel("");
    setNewChannelNameSubmitError(null);
    setNewChannelAgentIds(new Set());
    setShowCreateChannelModal(false);
    createChannelOpenedFromMobileHomeRef.current = false;
    // Optimistically insert the new channel so navigation is instant instead of
    // waiting on a full `bootstrap` reload. The backend already emits a
    // `channel_created` refresh event, and we also kick a background refresh
    // below to reconcile ordering / membership.
    if (result.channelId) {
      const channelId = result.channelId;
      const optimisticChannel: Channel = {
        id: channelId,
        name,
        description: "",
        kind: "channel",
        dm_agent_id: null,
        unread_count: 0,
        github_unread_count: 0,
        github_unread_from_inbox: false,
        github_review_synced_at: null,
        github_issue_synced_at: null,
      };
      // Track it so any in-flight/subsequent `refresh()` re-merges the channel
      // instead of clobbering it back to the old list (and fallback-navigating
      // away). It self-evicts once an authoritative bootstrap includes it.
      optimisticChannelsRef.current.set(channelId, optimisticChannel);
      // A `bootstrap` dispatched before create committed must not overwrite the
      // optimistic insert with a stale channel list when it lands.
      invalidatePendingRefreshResult();
      setData((current) =>
        applyOptimisticMutation(current, {
          type: "channel_add",
          channel: optimisticChannel,
        }),
      );
    }
    if (shouldReturnToMobileHome) {
      returnToMobileHome();
    } else if (result.channelId) {
      dispatchNavigation({ type: "goToChannel", channelId: result.channelId });
      dispatchNavigation({ type: "hideHome" });
      openThread(null, result.channelId);
    }
    requestUiState(["channels", "channel_members"]);
  }

  async function saveChannel() {
    if (!channel) return;
    const name = normalizedChannelNameInput(channelNameDraft);
    if (!name) return;
    if (channel.kind === "dm") {
      setAppError("Edit the agent to change this chat");
      setShowChannelSettingsModal(false);
      return;
    }
    if (channelNameExists(name, channel.id)) {
      setAppError(`#${name} already exists`);
      return;
    }
    await mutate("update_channel", {
      channelId: channel.id,
      name,
      description: channelDescriptionDraft,
    });
    setShowChannelSettingsModal(false);
  }

  async function saveOwnerProfile() {
    if (!ownerProfileDraft.displayName.trim()) return;
    await mutate("update_owner_profile", {
      displayName: ownerProfileDraft.displayName,
      avatar: ownerProfileDraft.avatar,
      description: ownerProfileDraft.description,
    });
    setShowOwnerProfileModal(false);
  }

  async function deleteChannel() {
    if (!channel) return;
    const channelToDelete = channel;
    const fallbackChannelId = data?.channels.find((item) => item.id !== channelToDelete.id)?.id ?? "";
    setConfirmRequest({
      title: `Delete #${channelToDelete.name}?`,
      body: "Deletes all messages, tasks and files here. Agents are kept.",
      confirmLabel: "Delete channel",
      onConfirm: async () => {
        // Delete on the backend first, then update the UI optimistically instead
        // of blocking on a full `bootstrap` reload (the old `mutate` path awaited
        // `refresh()`, which caused the multi-second stall). Track a tombstone so
        // an in-flight stale bootstrap can't resurrect the channel; reconcile via
        // a background refresh, and roll back if the delete failed.
        try {
          await apiInvoke("delete_channel", { channelId: channelToDelete.id });
        } catch (err) {
          const message = errorMessage(err, "delete_channel failed");
          setAppError(message);
          console.error(err);
          throw err;
        }
        optimisticChannelsRef.current.delete(channelToDelete.id);
        optimisticRemovedChannelsRef.current.add(channelToDelete.id);
        clearChannelMessageHistory(channelToDelete.id);
        invalidatePendingRefreshResult();
        setData((current) => {
          if (!current) return current;
          for (const message of current.messages) {
            if (message.channel_id !== channelToDelete.id) continue;
            loadedHistoricalMessageIdsRef.current.delete(message.id);
            activityFeedMessageIdsRef.current.delete(message.id);
            knownMessageIdsRef.current?.delete(message.id);
          }
          return applyOptimisticMutation(current, {
            type: "channel_remove",
            channelIds: optimisticRemovedChannelsRef.current,
          });
        });
        setShowChannelSettingsModal(false);
        forgetChannelThread(channelToDelete.id);
        if (activeChannelId === channelToDelete.id) {
          dispatchNavigation({ type: "goToChannel", channelId: fallbackChannelId });
          openThread(rememberedThreadForChannel(fallbackChannelId), fallbackChannelId);
          if (isMobileViewport()) {
            returnToMobileHome();
          }
        }
        requestUiState(["channels"]);
      },
    });
  }

  function updateRootComposerDraft(channelId: string | null | undefined, updater: (draft: ComposerDraftState) => ComposerDraftState) {
    setRootComposerDrafts((current) => updateComposerDraftRecord(current, channelId, updater));
  }

  function updateReplyComposerDraft(threadId: string | null | undefined, updater: (draft: ComposerDraftState) => ComposerDraftState) {
    setReplyComposerDrafts((current) => updateComposerDraftRecord(current, threadId, updater));
  }

  function setDraft(value: string) {
    updateRootComposerDraft(activeChannelId, (current) => ({ ...current, text: value }));
  }

  function setReplyDraft(value: string) {
    updateReplyComposerDraft(activeThreadId, (current) => ({ ...current, text: value }));
  }

  function threadHydrationForChannel(channelId: string, hydrated = true) {
    return reconcileThreadHydration({
      messages: visibleMessages,
      channelId,
      hydrated,
      hasRememberedThread: Object.prototype.hasOwnProperty.call(
        channelThreadMemory,
        channelId,
      ),
      rememberedThreadId: channelThreadMemory[channelId] ?? null,
    });
  }

  function rememberedThreadForChannel(channelId: string) {
    const hydration = threadHydrationForChannel(channelId);
    return hydration.status === "ready" ? hydration.threadId : null;
  }

  function latestThreadActivity(threadId: string): ThreadActivity | null {
    return threadActivitiesByRoot.get(threadId) ?? null;
  }

  function threadReadCutoff(threadId: string) {
    const activity = latestThreadActivity(threadId);
    const latestMessage = activity ? messagesById.get(activity.latest_message_id) : null;
    const latestReply = visibleMessages
      .filter((message) => message.thread_root_id === threadId)
      .reduce<Message | null>((latest, message) => {
        if (!latest || new Date(message.created_at) > new Date(latest.created_at)) return message;
        return latest;
      }, null);
    const latestAt = activity?.latest_activity_at ?? latestMessage?.created_at ?? latestReply?.created_at;
    const latestTime = latestAt ? new Date(latestAt).getTime() : 0;
    const cutoffTime = Math.max(Date.now(), Number.isFinite(latestTime) ? latestTime : 0);
    return new Date(cutoffTime).toISOString();
  }

  async function persistThreadReadMarkers(markers: { threadId: string; dismissedUntil: string }[]) {
    const cutoffByThreadId = new Map<string, string>();
    for (const marker of markers) {
      const existing = cutoffByThreadId.get(marker.threadId);
      if (!existing || new Date(marker.dismissedUntil).getTime() > new Date(existing).getTime()) {
        cutoffByThreadId.set(marker.threadId, marker.dismissedUntil);
      }
    }
    const items = Array.from(cutoffByThreadId, ([threadId, dismissedUntil]) => ({
      itemId: `thread:${threadId}`,
      dismissedUntil,
    }));
    if (items.length === 0) return;
    await apiInvoke("mark_inbox_items_read", { items });
  }

  function markThreadRead(threadId: string) {
    void persistThreadReadMarkers([
      { threadId, dismissedUntil: threadReadCutoff(threadId) },
    ]).catch((err) => console.error(err));
  }

  function forgetChannelThread(channelId: string | null | undefined) {
    if (!channelId) return;
    dispatchNavigation({ type: "forgetChannelThread", channelId });
  }

  function restoreRememberedThreadForChannel(channelId: string) {
    if (isMobileViewport() || threadExpanded || compactDesktop) {
      dispatchNavigation({ type: "clearThread" });
      dispatchNavigation({ type: "hideThread" });
      return;
    }
    const nextThreadId = rememberedThreadForChannel(channelId);
    openThread(nextThreadId, channelId);
    dispatchNavigation({ type: "restoreThreadPanel", open: Boolean(nextThreadId) });
  }

  function selectChannel(channelId: string) {
    const nextChannel = data?.channels.find((item) => item.id === channelId) ?? null;
    const needsMessageLoad = !initializedOlderChannelIdsRef.current.has(channelId);
    historyFocusedMessageIdRef.current = null;
    dispatchNavigation({ type: "showChannel" });
    dispatchNavigation({ type: "goToChannel", channelId, tab: nextChannel?.kind === "dm" ? "chat" : undefined });
    if (isMobileViewport() || threadExpanded || compactDesktop) {
      pendingChannelRestoreRef.current.delete(channelId);
      dispatchNavigation({ type: "clearThread" });
      dispatchNavigation({ type: "hideThread" });
      setFocusedMessageId(null);
      return;
    }
    if (needsMessageLoad) {
      pendingChannelRestoreRef.current.add(channelId);
      dispatchNavigation({ type: "clearThread" });
      setFocusedMessageId(null);
    } else {
      restoreRememberedThreadForChannel(channelId);
    }
  }

  function openThread(threadId: string | null, channelId = activeChannelId) {
    historyFocusedMessageIdRef.current = null;
    dispatchNavigation({ type: "selectThread", threadId, channelId });
    setFocusedMessageId(null);
    if (!threadId) return;
    setThreadUnreadCounts((current) => {
      if (!current[threadId]) return current;
      const next = { ...current };
      delete next[threadId];
      return next;
    });
    markThreadRead(threadId);
  }

  function revealThread(threadId: string | null, channelId = activeChannelId) {
    openThread(threadId, channelId);
    if (threadId) {
      dispatchNavigation({ type: "revealThread" });
    }
  }

  function revealThreadRootInChannel(message: Message) {
    dispatchNavigation({ type: "closeAgent" });
    // An expanded thread hides the channel column, so locating must bring it back.
    setThreadExpanded(false);
    dispatchNavigation({ type: "goToChannel", channelId: message.channel_id, tab: "chat" });
    if (isMobileViewport()) {
      dispatchNavigation({ type: "hideThread" });
    }
    setFocusedMessageId(null);
    window.requestAnimationFrame(() => {
      setFocusedMessageId(message.id);
    });
  }

  function canNavigateBack() {
    if (isMobileViewport()) return false;
    return appHistoryReadyRef.current && appHistoryIndexRef.current > 0;
  }

  function canNavigateForward() {
    if (isMobileViewport()) return false;
    return appHistoryReadyRef.current && appHistoryIndexRef.current < appHistoryMaxIndexRef.current;
  }

  function navigateBack(fallback: () => void) {
    if (isMobileViewport()) {
      fallback();
      return;
    }
    if (canNavigateBack()) {
      window.history.back();
      return;
    }
    fallback();
  }

  function navigateForward() {
    if (isMobileViewport()) return;
    if (canNavigateForward()) {
      window.history.forward();
    }
  }

  function pushReferenceMessageHistory(
    originMessageId: string,
    target: ReturnType<typeof messageReferenceLocation>,
  ) {
    if (isMobileViewport() || !appHistoryReadyRef.current) return;
    const existingState = window.history.state;
    if (!isAppHistoryState(existingState)) return;
    const originState = {
      ...buildAppHistoryState(existingState.index),
      focusedMessageId: originMessageId,
    };
    window.history.replaceState(originState, "");
    const targetState = {
      ...buildAppHistoryState(existingState.index + 1),
      activeChannelId: target.channelId,
      activeThreadId: target.threadId,
      activeTab: "chat" as const,
      showThread: target.showThread,
      showMobileSidebar: false,
      selectedAgentId: null,
      activeModal: null,
      focusedMessageId: target.focusedMessageId,
    };
    window.history.pushState(targetState, "");
    historyFocusedMessageIdRef.current = target.focusedMessageId;
    setAppHistoryPosition(targetState.index, targetState.index);
    lastAppHistoryKeyRef.current = appHistoryKey(targetState);
  }

  async function loadReferencedMessage(messageId: string) {
    const loadedMessages: Message[] = [];
    let target = messagesById.get(messageId) ?? null;
    if (!target) {
      target = await apiInvoke("load_message", { messageId });
      loadedMessages.push(target);
    }
    if (target.thread_root_id && !messagesById.has(target.thread_root_id)) {
      const root = await apiInvoke("load_message", { messageId: target.thread_root_id });
      loadedMessages.push(root);
    }
    if (loadedMessages.length > 0) {
      for (const message of loadedMessages) {
        loadedHistoricalMessageIdsRef.current.add(message.id);
        hydratedMessageIdsRef.current.add(message.id);
        hydratedMessageBodiesRef.current.set(message.id, message.body);
        knownMessageIdsRef.current?.add(message.id);
      }
      setData((current) => current
        ? { ...current, messages: mergeMessages(current.messages, loadedMessages) }
        : current);
    }
    return target;
  }

  async function revealMessageById(messageId: string, options?: { focus?: boolean }) {
    const focus = options?.focus ?? true;
    const target = await loadReferencedMessage(messageId);
    const channelId = target.channel_id;
    const threadId = target.thread_root_id ?? target.id;
    pendingChannelRestoreRef.current.delete(channelId);
    historyFocusedMessageIdRef.current = focus ? target.id : null;
    dispatchNavigation({ type: "showChannel" });
    dispatchNavigation({ type: "goToChannel", channelId, tab: "chat" });
    openThread(threadId, channelId);
    dispatchNavigation({ type: "revealThread" });
    setFocusedMessageId(null);
    if (focus) {
      window.requestAnimationFrame(() => setFocusedMessageId(target.id));
    }
    return { target, threadId };
  }

  async function navigateToReference(
    originMessageId: string,
    targetMessageId: string,
    kind: MessageReferenceKind,
  ) {
    const requestId = referenceNavigationRequestRef.current + 1;
    referenceNavigationRequestRef.current = requestId;
    try {
      const targetMessage = await loadReferencedMessage(targetMessageId);
      if (referenceNavigationRequestRef.current !== requestId) return;
      const target = messageReferenceLocation(kind, targetMessage);
      pendingChannelRestoreRef.current.delete(target.channelId);
      dispatchNavigation({ type: "showChannel" });
      dispatchNavigation({ type: "goToChannel", channelId: target.channelId, tab: "chat" });
      openThread(target.threadId, target.channelId);
      dispatchNavigation({ type: target.showThread ? "revealThread" : "hideThread" });
      // After openThread, which clears the history focus this entry records.
      pushReferenceMessageHistory(originMessageId, target);
      setFocusedMessageId(null);
      window.requestAnimationFrame(() => {
        if (referenceNavigationRequestRef.current === requestId) {
          setFocusedMessageId(target.focusedMessageId);
        }
      });
    } catch (err) {
      if (referenceNavigationRequestRef.current !== requestId) return;
      setAppError(errorMessage(err, `Failed to open referenced ${kind}`));
      console.error(err);
    }
  }

  function navigateToReferencedMessage(originMessageId: string, targetMessageId: string) {
    void navigateToReference(originMessageId, targetMessageId, "message");
  }

  function navigateToReferencedThread(originMessageId: string, threadId: string) {
    void navigateToReference(originMessageId, threadId, "thread");
  }

  const openAgentDetail = useCallback((agent: Agent) => {
    dispatchNavigation({ type: "openAgent", agentId: agent.id });
  }, []);
  const navigateToReferencedMessageRef = useRef(navigateToReferencedMessage);
  const navigateToReferencedThreadRef = useRef(navigateToReferencedThread);
  useLayoutEffect(() => {
    navigateToReferencedMessageRef.current = navigateToReferencedMessage;
    navigateToReferencedThreadRef.current = navigateToReferencedThread;
  });
  const openReferencedMessage = useCallback((originMessageId: string, targetMessageId: string) => {
    navigateToReferencedMessageRef.current(originMessageId, targetMessageId);
  }, []);
  const openReferencedThread = useCallback((originMessageId: string, threadId: string) => {
    navigateToReferencedThreadRef.current(originMessageId, threadId);
  }, []);
  const hydrateAgentDetailRef = useRef(hydrateAgentDetail);
  useLayoutEffect(() => {
    hydrateAgentDetailRef.current = hydrateAgentDetail;
  });
  const loadAgentActivityHistory = useCallback((agentIds: string[]) =>
    Promise.all(agentIds.map((agentId) => hydrateAgentDetailRef.current(agentId))), []);

  function openMobileSidebarFromContent() {
    setMobileSidebarFocus("home");
    if (isMobileViewport()) {
      dispatchNavigation({ type: "showHome" });
      return;
    }
    dispatchNavigation({ type: "showSidebar" });
  }

  function openMobileHome() {
    returnToMobileHome();
  }

  function isMobileHomeOpen() {
    return isMobileViewport() && showMobileSidebar && mobileSidebarFocus === "home";
  }

  function returnToMobileHome() {
    dispatchNavigation({ type: "returnHome" });
    setMobileSidebarFocus("home");
  }

  function openSearchModal() {
    setMobileSidebarFocus("home");
    dispatchNavigation({ type: "openPanel", modal: "search" });
    void reloadUiState(["agent_work_items", "agent_activities", "thread_activities", "read_inbox_items", "dismissed_inbox_items"])
      .catch((err) => setAppError(errorMessage(err, "Couldn’t open this")));
  }

  function openActivityFeedModal() {
    setMobileSidebarFocus("home");
    dispatchNavigation({ type: "openPanel", modal: "activity" });
    void Promise.all([
      hydrateActivityFeedMessages(),
      reloadUiState(["thread_activities", "read_inbox_items", "dismissed_inbox_items"]),
    ]).catch((err) => setAppError(errorMessage(err, "Couldn’t open this")));
  }

  function openTopicsModal() {
    setMobileSidebarFocus("home");
    dispatchNavigation({ type: "openPanel", modal: "topics" });
    void refreshActiveTopics(topicsIncludeArchivedRef.current, false);
  }

  function openGithubInboxModal() {
    setMobileSidebarFocus("home");
    dispatchNavigation({ type: "openPanel", modal: "github" });
  }

  function applyGithubInbox(inbox: GithubInbox) {
    setData((current) => current ? { ...current, github_inbox: inbox } : current);
  }

  async function refreshGithubInbox() {
    applyGithubInbox(await apiInvoke("refresh_github_inbox"));
  }

  async function markGithubInboxRead(threadId: string) {
    applyGithubInbox(await apiInvoke("mark_github_inbox_read", { threadId }));
  }

  async function markGithubInboxDone(threadId: string) {
    applyGithubInbox(await apiInvoke("mark_github_inbox_done", { threadId }));
  }

  async function markGithubInboxRepositoryRead(repository: string) {
    applyGithubInbox(await apiInvoke("mark_github_inbox_repository_read", { repository }));
  }

  async function updateGithubInboxPreferences(preferences: GithubInboxRepositoryPreferences) {
    applyGithubInbox(await apiInvoke("update_github_inbox_preferences", preferences));
  }

  /** Agents that can take a task in a channel: its members, else everyone. */
  function channelTaskAgents(channelId: string) {
    if (!data) return [];
    const memberIds = new Set(data.channel_members
      .filter((member) => member.channel_id === channelId)
      .map((member) => member.agent_id));
    const members = data.agents.filter((agent) => memberIds.has(agent.id));
    return members.length > 0 ? members : data.agents;
  }

  /** Shows a GitHub inbox thread in its channel's GitHub tab. */
  function openGithubInboxChannel(item: GithubInboxItem) {
    if (!item.channel_id) return;
    dismissAppModal("github");
    selectChannel(item.channel_id);
    dispatchNavigation({ type: "switchTab", tab: "github" });
    githubPanelFocusNonceRef.current += 1;
    setGithubPanelFocus({
      channelId: item.channel_id,
      threadId: item.thread_id,
      nonce: githubPanelFocusNonceRef.current,
    });
  }

  /** Shows a pull request or issue, opened from its Lantor thread, in its channel's GitHub tab. */
  function openGithubResourceInChannel(channelId: string, resource: GithubResourceTarget) {
    selectChannel(channelId);
    dispatchNavigation({ type: "switchTab", tab: "github" });
    githubPanelFocusNonceRef.current += 1;
    setGithubPanelFocus({ channelId, resource, nonce: githubPanelFocusNonceRef.current });
  }

  async function createGithubInboxReviewTask(
    channelId: string,
    pullNumber: number,
    agentId: string,
    focus?: string,
  ) {
    const trimmedFocus = focus?.trim();
    const result = await mutate("create_github_review_task", {
      channelId,
      pullNumber,
      agentId,
      ...(trimmedFocus ? { focus: trimmedFocus } : {}),
    });
    invalidateCachedGithubOverview(channelId);
    dismissAppModal("github");
    dispatchNavigation({ type: "goToChannel", channelId, tab: "chat" });
    revealThread(result.thread_root_id, channelId);
    return result;
  }

  async function rereviewGithubInboxPullRequest(
    channelId: string,
    pullNumber: number,
    repository: string,
  ) {
    const result = await mutate("rereview_github_pull_request", {
      channelId,
      pullNumber,
    });
    updateGithubInboxDetailHeadSha(repository, pullNumber, result.head_sha);
    invalidateCachedGithubOverview(channelId);
    dismissAppModal("github");
    dispatchNavigation({ type: "goToChannel", channelId, tab: "chat" });
    revealThread(result.thread_root_id, channelId);
    return result;
  }

  function openGithubUrl(url: string) {
    void openExternalUrl(url).catch((err) => setAppError(errorMessage(err, "Couldn’t open GitHub")));
  }

  function openGithubInboxThread(threadRootId: string) {
    dismissAppModal("github");
    void revealMessageById(threadRootId, { focus: false })
      .catch((err) => setAppError(errorMessage(err, "Couldn’t open this thread")));
  }

  function openNeedsYouModal() {
    setMobileSidebarFocus("home");
    dispatchNavigation({ type: "openPanel", modal: "needs" });
    void reloadUiState(["decisions", "tasks", "thread_activities"])
      .catch((err) => setAppError(errorMessage(err, "Couldn’t load Needs you")));
  }

  function openDecision(decision: Decision) {
    selectChannel(decision.channel_id);
    revealThread(decision.thread_root_id ?? decision.message_id, decision.channel_id);
    setFocusedMessageId(decision.message_id);
    dispatchNavigation({ type: "switchTab", tab: "chat" });
    dismissAppModal("needs");
  }

  /** A notification tap: land in the conversation, whatever was open. */
  function openPushTarget(target: PushTarget) {
    if (!data?.channels.some((item) => item.id === target.channel_id)) return;
    dispatchNavigation({ type: "hideHome" });
    dispatchNavigation({ type: "closePanel" });
    selectChannel(target.channel_id);
    revealThread(target.thread_root_id ?? target.message_id, target.channel_id);
    setFocusedMessageId(target.message_id);
    dispatchNavigation({ type: "switchTab", tab: "chat" });
  }
  openPushTargetRef.current = openPushTarget;

  function openNeedsYouTask(task: Task) {
    dismissAppModal("needs");
    openTask(task);
  }

  function closeAppModal(expectedModal: AppModal, fallback: () => void) {
    if (isMobileViewport()) {
      fallback();
      return;
    }
    if (appModalHistoryBackPendingRef.current) return;
    const historyState = isAppHistoryState(window.history.state)
      ? window.history.state
      : null;
    if (shouldPopAppModalHistory({
      activeModal: appSurfaceStateRef.current.activeModal,
      expectedModal,
      canNavigateBack: canNavigateBack(),
      currentIndex: appHistoryIndexRef.current,
      historyState,
    })) {
      appModalHistoryBackPendingRef.current = true;
      appHistorySnapshotRef.current = buildAppHistoryState(appHistoryIndexRef.current);
      window.history.back();
      return;
    }
    withHistoryMode(appHistoryReadyRef.current && historyState ? "replace" : undefined, fallback);
  }

  function closeSelectedAgent() {
    if (isMobileViewport() && navigation.agentOrigin === "home") {
      returnToMobileHome();
      return;
    }
    if (selectedAgentId && searchResultAgentIdRef.current === selectedAgentId) {
      searchResultAgentIdRef.current = null;
      dispatchNavigation({ type: "closeAgent" }, "replace");
      return;
    }
    navigateBack(() => dispatchNavigation({ type: "closeAgent" }));
  }

  // On a phone, the panel slides off before it closes; elsewhere it just closes.
  function slidePanelOut(close: () => void) {
    if (!slidePanelOutRef.current(close)) close();
  }

  function closeThreadPanel(focusRootId?: string | null) {
    if (activeThreadId && searchResultThreadIdRef.current === activeThreadId) {
      searchResultThreadIdRef.current = null;
    }
    withHistoryMode("replace", () => {
      openThread(null);
      dispatchNavigation({ type: "hideThread" });
    });
    if (focusRootId) {
      setFocusedMessageId(null);
      window.requestAnimationFrame(() => {
        setFocusedMessageId(focusRootId);
      });
    }
  }

  function optimisticMessageAttachments(messageId: string, attachments: DraftAttachment[]): MessageAttachment[] {
    const messageAttachments = attachments.map((attachment) => {
      const localUrl = URL.createObjectURL(attachment.file);
      return {
        id: `local-${attachment.id}`,
        message_id: messageId,
        original_name: attachment.original_name,
        mime_type: attachment.mime_type,
        size_bytes: attachment.size_bytes,
        storage_path: "",
        local_url: localUrl,
        created_at: new Date().toISOString(),
      };
    });
    if (messageAttachments.length > 0) {
      optimisticAttachmentsRef.current.set(messageId, messageAttachments);
    }
    return messageAttachments;
  }

  // On a settled send, sent images keep their local copy on screen until the
  // server image loads; on a failed send, every local URL is revoked.
  function releaseOptimisticAttachmentUrls(messageId: string, persistedMessage?: Message) {
    const attachments = optimisticAttachmentsRef.current.get(messageId) ?? [];
    optimisticAttachmentsRef.current.delete(messageId);
    handOffSentImagePreviews(attachments, persistedMessage?.attachments ?? []);
  }

  function addOptimisticOwnerMessage(
    channelId: string,
    threadRootId: string | null,
    body: string,
    asTask: boolean,
    attachments: DraftAttachment[] = [],
  ) {
    // Use the same identity for the optimistic row, committed event and HTTP
    // response. Either transport can acknowledge the send first.
    const id = clientId();
    const createdAt = new Date().toISOString();
    const optimisticMessage: Message = {
      id,
      seq: 0,
      channel_id: channelId,
      thread_root_id: threadRootId,
      sender_agent_id: null,
      sender_name: data?.owner_profile.display_name || DEFAULT_OWNER_DISPLAY_NAME,
      sender_role: "owner",
      body,
      is_task: asTask,
      thread_followed: true,
      delivery_state: attachments.length > 0 ? "sending" : "complete",
      stream_key: "",
      task_number: null,
      task_status: null,
      attachments: optimisticMessageAttachments(id, attachments),
      artifacts: [],
      created_at: createdAt,
      updated_at: createdAt,
    };
    optimisticMessagesRef.current.set(id, optimisticMessage);
    knownMessageIdsRef.current?.add(id);
    invalidatePendingRefreshResult();
    setData((current) =>
      applyOptimisticMutation(current, {
        type: "message_add",
        message: optimisticMessage,
      }),
    );
    return id;
  }

  function acknowledgeOptimisticMessage(message: Message) {
    if (message.seq > 0 && optimisticMessagesRef.current.delete(message.id)) {
      releaseOptimisticAttachmentUrls(message.id, message);
    }
  }

  function removeOptimisticMessage(messageId: string) {
    // A committed event (or snapshot) may have acknowledged this send even if
    // the HTTP response failed. Keep the message and the user's newer draft.
    if (!optimisticMessagesRef.current.delete(messageId)) return false;
    releaseOptimisticAttachmentUrls(messageId);
    knownMessageIdsRef.current?.delete(messageId);
    invalidatePendingRefreshResult();
    setData((current) =>
      applyOptimisticMutation(current, {
        type: "message_remove",
        messageId,
      }),
    );
    return true;
  }

  function settleOptimisticMessage(messageId: string, persistedMessage: Message) {
    optimisticMessagesRef.current.delete(messageId);
    releaseOptimisticAttachmentUrls(messageId, persistedMessage);
    knownMessageIdsRef.current?.delete(messageId);
    knownMessageIdsRef.current?.add(persistedMessage.id);
    invalidatePendingRefreshResult();
    setData((current) =>
      applyOptimisticMutation(current, {
        type: "message_replace",
        optimisticMessageId: messageId,
        persistedMessage,
      }),
    );
  }

  function appendDraftAttachments(files: FileList | File[], target: "root" | "reply") {
    const nextAttachments = Array.from(files)
      .filter((file) => {
        if (file.size <= MAX_ATTACHMENT_BYTES) return true;
        setAppError(`${file.name} is larger than ${MAX_ATTACHMENT_MIB}MB`);
        return false;
      })
      .map(draftAttachmentFromFile);
    if (nextAttachments.length === 0) return;
    if (target === "root") {
      updateRootComposerDraft(activeChannelId, (current) => ({
        ...current,
        attachments: [...current.attachments, ...nextAttachments],
      }));
    } else {
      updateReplyComposerDraft(activeThreadId, (current) => ({
        ...current,
        attachments: [...current.attachments, ...nextAttachments],
      }));
    }
  }

  async function setChannelMember(agentId: string, member: boolean) {
    if (!channel) return;
    if (channel.kind === "dm") {
      setAppError("Direct messages can’t add agents");
      return;
    }
    const channelId = channel.id;
    const agent = data?.agents.find((entry) => entry.id === agentId);
    // Optimistic update so ChannelAgentsModal's controlled checkbox flips
    // immediately on tap, matching the snappy feel of CreateChannelModal's
    // local Set-based picker. Without this, the controlled checkbox stays
    // pinned to the old `isMember` value until the backend round-trip and
    // refresh complete, and on mobile that lag reads as "tap didn't hit".
    setData((current) => {
      if (!member) {
        return applyOptimisticMutation(current, {
          type: "channel_member_set",
          channelId,
          agentId,
        });
      }
      if (!agent) return current;
      const optimistic: ChannelMember = {
        channel_id: channelId,
        agent_id: agentId,
        agent_handle: agent.handle,
        agent_display_name: agent.display_name,
        created_at: new Date().toISOString(),
      };
      return applyOptimisticMutation(current, {
        type: "channel_member_set",
        channelId,
        agentId,
        member: optimistic,
      });
    });
    try {
      // Membership events confirm this optimistic update by entity id.
      await apiInvoke("set_channel_agent_membership", {
        channelId,
        agentId,
        member,
      });
    } catch (err) {
      setAppError(errorMessage(err, "set_channel_agent_membership failed"));
      console.error(err);
      // Refresh in the background to revert the optimistic flip back to
      // whatever the backend actually persisted; we deliberately do not
      // await it so the error toast renders immediately.
      void reloadUiState(["channel_members"]).catch(() => undefined);
    }
  }

  async function createAgent() {
    const preferredHandle = agentDraft.handle.trim() || agentDraft.displayName.trim();
    if (!preferredHandle) return;
    const shouldReturnToCreateChannel = returnToCreateChannelAfterAgent;
    const shouldReturnToMobileHome = createAgentOpenedFromMobileHomeRef.current && !shouldReturnToCreateChannel;
    const handle = availableAgentHandle(preferredHandle, data?.agents ?? []);
    const displayName = agentDraft.displayName.trim() || handle;
    const nextForm = {
      ...agentDraft,
      handle,
      displayName,
      workingDirectory: agentDraft.workingDirectory.trim() || defaultAgentWorkspace(handle),
    };
    await apiInvoke("create_agent", {
      handle,
      displayName: nextForm.displayName,
      role: nextForm.role,
      runtime: nextForm.runtime,
      model: nextForm.model,
      reasoningEffort: nextForm.reasoningEffort,
      serviceTier: nextForm.serviceTier,
      executionMode: nextForm.executionMode,
      avatar: nextForm.avatar,
      description: nextForm.description,
      launchCommand: nextForm.launchCommand,
      environmentVariables: nextForm.environmentVariables,
      workingDirectory: nextForm.workingDirectory,
      dailyBudgetMicros: budgetMicrosFromForm(nextForm.dailyBudgetUsd),
      contextLimitTokens: parseContextLimitTokens(nextForm.contextLimitTokens) ?? 0,
    });
    await reloadUiState(["agents", "channel_members"]);
    setAgentDraft(newAgentDraft());
    setShowCreateAgentModal(false);
    setReturnToCreateChannelAfterAgent(false);
    createAgentOpenedFromMobileHomeRef.current = false;
    if (shouldReturnToCreateChannel) {
      setShowCreateChannelModal(true);
      return;
    }
    if (shouldReturnToMobileHome) {
      returnToMobileHome();
    }
  }

  function updateDraftRuntime(runtime: string) {
    const preset = RUNTIME_PRESETS[runtime];
    const currentPreset = RUNTIME_PRESETS[agentDraft.runtime];
    const shouldReplaceModel =
      !agentDraft.model.trim() ||
      !preset?.models.includes(agentDraft.model) ||
      (currentPreset && agentDraft.model === currentPreset.defaultModel);
    const model = preset && shouldReplaceModel ? preset.defaultModel : agentDraft.model;
    setAgentDraft({
      ...agentDraft,
      runtime,
      model,
      reasoningEffort: runtime === "codex"
        ? normalizeCodexReasoningEffortForModel(model, agentDraft.reasoningEffort || "medium")
        : runtime === "antigravity"
          ? normalizeAntigravityReasoningEffortForModel(
              model,
              agentDraft.reasoningEffort || "medium",
              antigravityCapabilities,
            )
          : "",
      serviceTier: runtime === "codex" ? agentDraft.serviceTier : "",
      executionMode: runtime === "antigravity" ? agentDraft.executionMode : "",
    });
  }

  function updateEditRuntime(runtime: string) {
    const preset = RUNTIME_PRESETS[runtime];
    const currentPreset = RUNTIME_PRESETS[agentEdit.runtime];
    const shouldReplaceModel =
      !agentEdit.model.trim() ||
      !preset?.models.includes(agentEdit.model) ||
      (currentPreset && agentEdit.model === currentPreset.defaultModel);
    const model = preset && shouldReplaceModel ? preset.defaultModel : agentEdit.model;
    setAgentEdit({
      ...agentEdit,
      runtime,
      model,
      reasoningEffort: runtime === "codex"
        ? normalizeCodexReasoningEffortForModel(model, agentEdit.reasoningEffort || "medium")
        : runtime === "antigravity"
          ? normalizeAntigravityReasoningEffortForModel(
              model,
              agentEdit.reasoningEffort || "medium",
              antigravityCapabilities,
            )
          : "",
      serviceTier: runtime === "codex" ? agentEdit.serviceTier : "",
      executionMode: runtime === "antigravity" ? agentEdit.executionMode : "",
    });
  }

  async function startEditAgent(agent: Agent) {
    if (agent.details_loaded === false) {
      try { agent = (await hydrateAgentDetail(agent.id)).agent; }
      catch (err) { setAppError(errorMessage(err, "Couldn’t load agent")); return; }
    }
    const legacyAntigravity = agent.runtime === "antigravity"
      ? splitAntigravityLegacyModel(agent.model)
      : null;
    const model = legacyAntigravity ? legacyAntigravity.model : agent.model;
    setEditingAgentId(agent.id);
    setAgentEdit({
      handle: agent.handle,
      displayName: agent.display_name,
      role: agent.role || "agent",
      avatar: agent.avatar || "",
      runtime: agent.runtime,
      model,
      reasoningEffort: agent.runtime === "codex"
        ? normalizeCodexReasoningEffortForModel(model, agent.reasoning_effort || "medium")
        : agent.runtime === "antigravity"
          ? normalizeAntigravityReasoningEffortForModel(
              model,
              agent.reasoning_effort || legacyAntigravity?.effort || "",
              antigravityCapabilities,
            )
          : agent.reasoning_effort || "",
      serviceTier: agent.service_tier || "",
      executionMode: agent.runtime === "antigravity" ? (agent.execution_mode || "") : "",
      description: agent.description,
      launchCommand: agent.launch_command,
      environmentVariables: agent.environment_variables,
      workingDirectory: agent.working_directory,
      dailyBudgetUsd: budgetUsdFromMicros(agent.daily_budget_micros),
      contextLimitTokens: formatContextLimitInput(agent.context_limit_tokens),
    });
  }

  async function saveAgent() {
    if (!editingAgentId || !(agentEdit.handle.trim() || agentEdit.displayName.trim())) return;
    const handle = availableAgentHandle(
      agentEdit.handle.trim() || agentEdit.displayName.trim(),
      data?.agents ?? [],
      editingAgentId,
    );
    const displayName = agentEdit.displayName.trim() || handle;
    const nextForm = {
      ...agentEdit,
      handle,
      displayName,
      workingDirectory: agentEdit.workingDirectory.trim(),
    };
    await mutate("update_agent", {
      agentId: editingAgentId,
      handle: nextForm.handle,
      displayName: nextForm.displayName || nextForm.handle,
      role: nextForm.role,
      runtime: nextForm.runtime,
      model: nextForm.model,
      reasoningEffort: nextForm.reasoningEffort,
      serviceTier: nextForm.serviceTier,
      executionMode: nextForm.executionMode,
      avatar: nextForm.avatar,
      description: nextForm.description,
      launchCommand: nextForm.launchCommand,
      environmentVariables: nextForm.environmentVariables,
      workingDirectory: nextForm.workingDirectory,
      dailyBudgetMicros: budgetMicrosFromForm(nextForm.dailyBudgetUsd),
      contextLimitTokens: parseContextLimitTokens(nextForm.contextLimitTokens) ?? 0,
    });
    setEditingAgentId(null);
    setAgentEdit(EMPTY_AGENT_FORM);
  }

  function cancelEditAgent() {
    setEditingAgentId(null);
    setAgentEdit(EMPTY_AGENT_FORM);
  }

  async function deleteAgent(agent: Agent) {
    const agentDm = data?.channels.find((item) => item.kind === "dm" && item.dm_agent_id === agent.id) ?? null;
    const fallbackChannelId = data?.channels.find((item) => item.id !== agentDm?.id)?.id ?? null;
    setConfirmRequest({
      title: `Delete @${agent.handle}?`,
      body: "This removes the agent profile, DM, runtime sessions, runs, and pending requests, and cancels its reminders and loops. Existing channel messages keep their sender name.",
      confirmLabel: "Delete agent",
      onConfirm: async () => {
        await mutate("delete_agent", { agentId: agent.id });
        if (editingAgentId === agent.id) setEditingAgentId(null);
        dispatchNavigation({ type: "closeAgent", agentId: agent.id });
        if (agentDm) forgetChannelThread(agentDm.id);
        if (agentDm && activeChannelId === agentDm.id) {
          dispatchNavigation({ type: "goToChannel", channelId: fallbackChannelId ?? "" });
          openThread(rememberedThreadForChannel(fallbackChannelId ?? ""), fallbackChannelId ?? "");
        }
      },
    });
  }

  async function restartAgent(agent: Agent) {
    await mutate("start_agent", { agentId: agent.id });
  }

  function resetAgentSession(agent: Agent) {
    setConfirmRequest({
      title: `Start a new session for @${agent.handle}?`,
      body: "This clears the agent's saved provider conversation context and restarts its warm process on the next turn. MEMORY.md, workspace files, and chat history stay intact.",
      confirmLabel: "New session",
      onConfirm: async () => {
        await mutate("reset_agent_session", { agentId: agent.id });
      },
    });
  }

  function stopReminder(reminder: Reminder) {
    const loop = Boolean(reminder.check_command?.trim());
    setConfirmRequest({
      title: loop ? `Stop loop "${reminder.title}"?` : `Cancel reminder "${reminder.title}"?`,
      body: loop
        ? "The check command stops running and nothing more is posted. Ask the agent to create a new loop if you need it again."
        : "The reminder will not fire. Ask the agent to schedule a new one if you need it again.",
      confirmLabel: loop ? "Stop loop" : "Cancel reminder",
      onConfirm: async () => {
        await mutate("cancel_reminder", { reminderId: reminder.id });
      },
    });
  }

  async function sendRootMessage(asTask = false, bodyOverride?: string, attachmentsOverride?: DraftAttachment[]) {
    const rawBody = bodyOverride ?? draft;
    const attachments = attachmentsOverride ?? draftAttachments;
    if (!channel || (!rawBody.trim() && attachments.length === 0)) return;
    const body = rawBody.trim();
    const sendAsTask = channel.kind === "dm" ? false : asTask;
    const optimisticId = addOptimisticOwnerMessage(channel.id, null, body, sendAsTask, attachments);
    updateRootComposerDraft(channel.id, () => EMPTY_COMPOSER_DRAFT);
    try {
      const persistedMessage = await sendMessage(
        {
          messageId: optimisticId,
          channelId: channel.id,
          threadRootId: null,
          body,
          asTask: sendAsTask,
        },
        attachments.map((attachment) => attachment.file),
      );
      settleOptimisticMessage(optimisticId, persistedMessage);
    } catch (err) {
      if (!removeOptimisticMessage(optimisticId)) return;
      updateRootComposerDraft(channel.id, () => ({ text: body, attachments }));
      const message = errorMessage(err, "Message not sent");
      setAppError(message);
      console.error(err);
    }
  }

  async function openDmWithAgent(agent: Agent) {
    try {
      const channelId = await apiInvoke("open_dm_with_agent", { agentId: agent.id });
      await reloadUiState(["channels", "channel_members"]);
      dispatchNavigation({ type: "closeAgent" });
      dispatchNavigation({ type: "goToChannel", channelId, tab: "chat" });
      restoreRememberedThreadForChannel(channelId);
    } catch (err) {
      const message = errorMessage(err, "Couldn’t open chat");
      setAppError(message);
      console.error(err);
    }
  }

  /** Sends a memory distillation prompt to the agent's DM while keeping AgentDetailDrawer open. */
  async function distillAgentMemory(agent: Agent, body: string) {
    let channelId: string;
    try {
      channelId = await apiInvoke("open_dm_with_agent", { agentId: agent.id });
      await reloadUiState(["channels", "channel_members"]);
    } catch (err) {
      const message = errorMessage(err, "Couldn’t open agent DM");
      setAppError(message);
      throw err;
    }
    const optimisticId = addOptimisticOwnerMessage(channelId, null, body, false);
    try {
      const persistedMessage = await sendMessage(
        { messageId: optimisticId, channelId, threadRootId: null, body, asTask: false },
        [],
      );
      settleOptimisticMessage(optimisticId, persistedMessage);
    } catch (err) {
      removeOptimisticMessage(optimisticId);
      const message = errorMessage(err, "Distillation request not sent");
      setAppError(message);
      throw err;
    }
  }

  /** Opens the agent's DM and sends the owner's request there. */
  async function sendOwnerMessageToAgent(agentId: string, body: string) {
    let channelId: string;
    try {
      channelId = await apiInvoke("open_dm_with_agent", { agentId });
      await reloadUiState(["channels", "channel_members"]);
    } catch (err) {
      setAppError(errorMessage(err, "Couldn’t open chat"));
      console.error(err);
      return;
    }
    const optimisticId = addOptimisticOwnerMessage(channelId, null, body, false);
    dispatchNavigation({ type: "closeAgent" });
    dispatchNavigation({ type: "goToChannel", channelId, tab: "chat" });
    try {
      const persistedMessage = await sendMessage(
        { messageId: optimisticId, channelId, threadRootId: null, body, asTask: false },
        [],
      );
      settleOptimisticMessage(optimisticId, persistedMessage);
    } catch (err) {
      if (!removeOptimisticMessage(optimisticId)) return;
      updateRootComposerDraft(channelId, () => ({ text: body, attachments: [] }));
      setAppError(errorMessage(err, "Message not sent"));
      console.error(err);
    }
  }

  async function sendReply(bodyOverride?: string, attachmentsOverride?: DraftAttachment[]) {
    const rawBody = bodyOverride ?? replyDraft;
    const attachments = attachmentsOverride ?? replyAttachments;
    if (!channel || !activeRoot || (!rawBody.trim() && attachments.length === 0)) return;
    const body = rawBody.trim();
    const optimisticId = addOptimisticOwnerMessage(channel.id, activeRoot.id, body, false, attachments);
    updateReplyComposerDraft(activeRoot.id, () => EMPTY_COMPOSER_DRAFT);
    try {
      const persistedMessage = await sendMessage(
        {
          messageId: optimisticId,
          channelId: channel.id,
          threadRootId: activeRoot.id,
          body,
          asTask: false,
        },
        attachments.map((attachment) => attachment.file),
      );
      settleOptimisticMessage(optimisticId, persistedMessage);
    } catch (err) {
      if (!removeOptimisticMessage(optimisticId)) return;
      updateReplyComposerDraft(activeRoot.id, () => ({ text: body, attachments }));
      const message = errorMessage(err, "Reply not sent");
      setAppError(message);
      console.error(err);
    }
  }

  function buildPinpointContext(mode: "live-ui" | "image", snapshotKind: "native" | "schematic" | "image", imageName?: string): PinpointContextSnapshot {
    const dmAgent = channel?.kind === "dm" && channel.dm_agent_id
      ? data?.agents.find((agent) => agent.id === channel.dm_agent_id) ?? null
      : null;
    const channelLabel = !channel
      ? undefined
      : channel.kind === "dm"
        ? (dmAgent ? `DM · ${dmAgent.display_name} (@${dmAgent.handle})` : "DM")
        : `#${channel.name}`;
    return {
      mode,
      channelName: channel?.name,
      channelLabel,
      channelId: channel?.id ?? null,
      threadRootId: showThread && activeRoot ? activeRoot.id : null,
      activeTab,
      theme: document.documentElement.dataset.theme === "dark" ? "dark" : "light",
      inputMode: document.documentElement.dataset.inputMode || "pointer",
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        dpr: window.devicePixelRatio || 1,
      },
      imageName,
      snapshotKind,
    };
  }

  async function openPinpointLive() {
    if (pinpointCaptureInFlightRef.current) return;
    pinpointCaptureInFlightRef.current = true;
    try {
      // Wait a frame so any trigger popover (e.g. mobile menu) closes before capturing.
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
      const snapshotDataUrl = await captureWebviewSnapshot();
      const context = buildPinpointContext("live-ui", snapshotDataUrl ? "native" : "schematic");
      setPinpointSession({
        mode: "live-ui",
        snapshotDataUrl,
        context,
      });
    } finally {
      pinpointCaptureInFlightRef.current = false;
    }
  }

  openPinpointLiveRef.current = openPinpointLive;

  function openPinpointImage(imageSrc: string, imageAlt: string) {
    const context = buildPinpointContext("image", "image", imageAlt);
    setPinpointSession({
      mode: "image",
      imageSrc,
      imageAlt,
      context,
    });
  }

  async function handlePinpointSubmit(payload: PinpointSubmitPayload) {
    const draftAttachment = draftAttachmentFromFile(payload.file);
    if (payload.action === "draft") {
      if (payload.threadRootId) {
        updateReplyComposerDraft(payload.threadRootId, (current) => ({
          text: current.text.trim() ? `${current.text.trim()}\n\n${payload.body}` : payload.body,
          attachments: [...current.attachments, draftAttachment],
        }));
        if (activeAppModal) dispatchNavigation({ type: "closePanel" });
        dispatchNavigation({ type: "hideHome" });
        if (payload.channelId !== channel?.id) {
          dispatchNavigation({ type: "goToChannel", channelId: payload.channelId, tab: "chat" });
        }
        revealThread(payload.threadRootId, payload.channelId);
      } else {
        updateRootComposerDraft(payload.channelId, (current) => ({
          text: current.text.trim() ? `${current.text.trim()}\n\n${payload.body}` : payload.body,
          attachments: [...current.attachments, draftAttachment],
        }));
        if (activeAppModal) dispatchNavigation({ type: "closePanel" });
        dispatchNavigation({ type: "hideHome" });
        dispatchNavigation({ type: "goToChannel", channelId: payload.channelId, tab: "chat" });
      }
      return;
    }

    const optimisticId = addOptimisticOwnerMessage(
      payload.channelId,
      payload.threadRootId,
      payload.body,
      false,
      [draftAttachment],
    );
    try {
      const persistedMessage = await sendMessage(
        {
          messageId: optimisticId,
          channelId: payload.channelId,
          threadRootId: payload.threadRootId,
          body: payload.body,
          asTask: false,
        },
        [payload.file],
      );
      settleOptimisticMessage(optimisticId, persistedMessage);
      if (activeAppModal) dispatchNavigation({ type: "closePanel" });
      dispatchNavigation({ type: "hideHome" });
      if (payload.channelId !== channel?.id || activeTab !== "chat") {
        dispatchNavigation({ type: "goToChannel", channelId: payload.channelId, tab: "chat" });
      }
      if (payload.threadRootId) {
        revealThread(payload.threadRootId, payload.channelId);
      }
    } catch (err) {
      removeOptimisticMessage(optimisticId);
      const message = errorMessage(err, "Pinpoint snapshot not sent");
      setAppError(message);
      throw err;
    }
  }

  async function updateTaskStatus(task: Task, status: string) {
    await mutate("update_task_status", { taskId: task.id, status });
    // Read back now rather than after the event round trip and sync throttle.
    await reloadUiState(["tasks"]);
  }

  async function saveTaskTitle(task: Task) {
    const title = (taskTitleDrafts[task.id] ?? task.title).trim();
    if (!title || title === task.title) return;
    await mutate("update_task_title", { taskId: task.id, title });
    setTaskTitleDrafts((current) => {
      const next = { ...current };
      delete next[task.id];
      return next;
    });
  }

  function setTaskTitleDraft(task: Task, title: string) {
    setTaskTitleDrafts((current) => ({ ...current, [task.id]: title }));
  }

  async function claimTask(task: Task, agentId: string) {
    if (task.status === "done") return;
    await mutate("claim_task", { taskId: task.id, agentId: agentId || null });
  }

  function openTask(task: Task) {
    dispatchNavigation({ type: "goToChannel", channelId: task.channel_id, tab: "chat" });
    revealThread(task.message_id, task.channel_id);
    setFocusedMessageId(null);
  }

  async function createGithubReviewTask(pullNumber: number, agentId: string, focus?: string) {
    if (!channel) throw new Error("Open a channel first");
    const trimmedFocus = focus?.trim();
    const result = await mutate("create_github_review_task", {
      channelId: channel.id,
      pullNumber,
      agentId,
      ...(trimmedFocus ? { focus: trimmedFocus } : {}),
    });
    invalidateCachedGithubOverview(channel.id);
    dispatchNavigation({ type: "goToChannel", channelId: channel.id, tab: "chat" });
    revealThread(result.thread_root_id, channel.id);
    return result;
  }

  async function createGithubIssueTask(issueNumber: number, agentId: string) {
    if (!channel) throw new Error("Open a channel first");
    const result = await mutate("create_github_issue_task", {
      channelId: channel.id,
      issueNumber,
      agentId,
    });
    invalidateCachedGithubOverview(channel.id);
    dispatchNavigation({ type: "goToChannel", channelId: channel.id, tab: "chat" });
    revealThread(result.thread_root_id, channel.id);
    return result;
  }

  function openFleetEntry(entry: FleetEntry) {
    if (entry.channelId) {
      dispatchNavigation({ type: "hideHome" });
      selectChannel(entry.channelId);
      dispatchNavigation({ type: "switchTab", tab: "chat" });
      if (entry.threadRootId) {
        revealThread(entry.threadRootId, entry.channelId);
        return;
      }
      if (entry.workItem?.source_message_id) {
        void loadReferencedMessage(entry.workItem.source_message_id)
          .then(() => setFocusedMessageId(entry.workItem?.source_message_id ?? null))
          .catch(() => {});
      }
      return;
    }
    const fromHome = isMobileHomeOpen();
    dispatchNavigation({ type: "hideHome" });
    dispatchNavigation({ type: "openAgent", agentId: entry.agent.id, fromHome });
  }

  async function openWorkItem(item: AgentWorkItem, focusedMessageIdOverride?: string | null) {
    if (item.channel_id) dispatchNavigation({ type: "goToChannel", channelId: item.channel_id });
    if (item.thread_root_id) {
      revealThread(item.thread_root_id, item.channel_id ?? activeChannelId);
      dispatchNavigation({ type: "switchTab", tab: "chat" });
    }
    const agent = data?.agents.find((candidate) => candidate.id === item.agent_id);
    if (agent) dispatchNavigation({ type: "openAgent", agentId: agent.id });
    const focusId = focusedMessageIdOverride === undefined
      ? item.source_message_id
      : focusedMessageIdOverride;
    if (focusId) {
      try {
        await loadReferencedMessage(focusId);
        setFocusedMessageId(focusId);
      } catch (err) {
        setAppError(errorMessage(err, "Couldn’t open this"));
      }
    }
  }

  async function openSearchResult(result: SearchResult) {
    const openedFromSearch = showSearchModal;
    // A result opened from the Search panel takes over the panel's entry.
    const historyMode = openedFromSearch ? "replace" : undefined;
    if (result.kind === "wiki") {
      withHistoryMode(historyMode, () => {
        dismissAppModal("search");
        if (result.channelId) {
          selectChannel(result.channelId);
          dispatchNavigation({ type: "switchTab", tab: "wiki" });
        }
      });
      if (openedFromSearch) {
        searchResultThreadIdRef.current = null;
        searchResultAgentIdRef.current = null;
      }
      return;
    }
    if (result.kind === "artifact") {
      const artifact = data?.artifacts.find((item) => item.id === result.id);
      dismissAppModal("search");
      if (artifact) {
        openArtifact(artifact);
      } else {
        setAppError("This report was deleted");
      }
      return;
    }
    if (result.kind === "message" || result.kind === "reply") {
      if (openedFromSearch) {
        searchResultThreadIdRef.current = result.threadId;
        searchResultAgentIdRef.current = null;
      }
      withHistoryMode(historyMode, () => dismissAppModal("search"));
      try {
        const { threadId } = await revealMessageById(result.id);
        if (openedFromSearch) {
          searchResultThreadIdRef.current = threadId;
        }
      } catch (err) {
        setAppError(errorMessage(err, "Couldn’t open this"));
        console.error(err);
      }
      return;
    }
    let openedAgentId: string | null = null;
    withHistoryMode(historyMode, () => {
      if (result.agentId) {
        const agent = data?.agents.find((item) => item.id === result.agentId);
        if (agent) {
          openedAgentId = agent.id;
          dispatchNavigation({ type: "openAgent", agentId: agent.id });
        }
      }
      if (result.channelId) selectChannel(result.channelId);
      if (result.threadId) {
        revealThread(result.threadId, result.channelId ?? activeChannelId);
        dispatchNavigation({ type: "switchTab", tab: "chat" });
      }
      dismissAppModal("search");
    });
    if (openedFromSearch) {
      searchResultThreadIdRef.current = result.threadId ?? null;
      searchResultAgentIdRef.current = result.threadId ? null : openedAgentId;
    }
  }

  function openSavedMessage(item: SavedMessage) {
    selectChannel(item.channel_id);
    revealThread(item.thread_root_id ?? item.message_id, item.channel_id);
    setFocusedMessageId(item.message_id);
    dispatchNavigation({ type: "switchTab", tab: "chat" });
    dismissAppModal("topics");
  }

  async function persistReadActivityFeedItems(items: ActivityFeedItem[], readUntil?: string | ((item: ActivityFeedItem) => string)) {
    const reads = items.map((item) => ({
      itemId: item.id,
      dismissedUntil: typeof readUntil === "function" ? readUntil(item) : (readUntil ?? activityFeedItemCutoff(item)),
    }));
    if (reads.length === 0) return;
    await apiInvoke("mark_inbox_items_read", { items: reads });
  }

  async function persistDismissedActivityFeedItems(
    items: ActivityFeedItem[],
    dismissedUntil?: string | ((item: ActivityFeedItem) => string),
  ) {
    const dismissals = items.map((item) => ({
      itemId: item.dismissId,
      dismissedUntil: typeof dismissedUntil === "function" ? dismissedUntil(item) : (dismissedUntil ?? activityFeedItemCutoff(item)),
    }));
    if (dismissals.length === 0) return;
    await apiInvoke("dismiss_inbox_items", { items: dismissals });
  }

  function activityFeedItemCutoff(item: ActivityFeedItem) {
    const itemTime = new Date(item.timestamp).getTime();
    const cutoffTime = Math.max(Date.now(), Number.isFinite(itemTime) ? itemTime : 0);
    return new Date(cutoffTime).toISOString();
  }

  async function openActivityFeedItem(item: ActivityFeedItem) {
    if (item.unread) {
      void markActivityFeedItemRead(item);
    }
    const targetThreadId = item.threadId ?? item.messageId;
    if (item.messageId || targetThreadId) {
      try {
        await revealMessageById(item.messageId ?? targetThreadId!);
        dismissAppModal("activity");
      } catch (err) {
        setAppError(errorMessage(err, "Couldn’t open this"));
        console.error(err);
      }
      return;
    }
    if (item.channelId) selectChannel(item.channelId);
    dispatchNavigation({ type: "closeAgent" });
    dispatchNavigation({ type: "switchTab", tab: "chat" });
    openThread(null, item.channelId ?? activeChannelId);
    dispatchNavigation({ type: "hideThread" });
    dismissAppModal("activity");
  }

  async function markActivityFeedItemRead(item: ActivityFeedItem) {
    if (!item.unread) return;
    const dismissedUntil = activityFeedItemCutoff(item);
    const isThreadScoped = Boolean(item.threadId);
    setReadActivityFeedItems((current) => ({
      ...current,
      [item.id]: dismissedUntil,
      ...(isThreadScoped && item.threadId ? { [`thread:${item.threadId}`]: dismissedUntil } : {}),
    }));
    const operations: Promise<unknown>[] = [persistReadActivityFeedItems([item], dismissedUntil)];
    if (isThreadScoped && item.threadId) {
      setThreadUnreadCounts((current) => {
        if (!current[item.threadId!]) return current;
        const next = { ...current };
        delete next[item.threadId!];
        return next;
      });
      if (item.id !== `thread:${item.threadId}`) {
        operations.push(persistThreadReadMarkers([{ threadId: item.threadId, dismissedUntil }]));
      }
    } else if (item.channelId) {
      setChannelAlertIds((current) => {
        if (!current.has(item.channelId!)) return current;
        const next = new Set(current);
        next.delete(item.channelId!);
        return next;
      });
      operations.push(apiInvoke("mark_channel_read", { channelId: item.channelId }));
    }
    await Promise.all(operations);
    await reloadUiState(["read_inbox_items", "dismissed_inbox_items", "channels", "thread_activities"]);
  }

  async function dismissActivityFeedItem(item: ActivityFeedItem) {
    const dismissedUntil = activityFeedItemCutoff(item);
    setDismissedActivityFeedItems((current) => ({ ...current, [item.dismissId]: dismissedUntil }));
    await persistDismissedActivityFeedItems([item], dismissedUntil);
    await reloadUiState(["read_inbox_items", "dismissed_inbox_items", "channels", "thread_activities"]);
  }

  async function dismissActivityFeedItems(items: ActivityFeedItem[]) {
    if (items.length === 0) return;
    const cutoffByDismissId = new Map<string, string>();
    for (const item of items) {
      const cutoff = activityFeedItemCutoff(item);
      const existing = cutoffByDismissId.get(item.dismissId);
      if (!existing || new Date(cutoff).getTime() > new Date(existing).getTime()) {
        cutoffByDismissId.set(item.dismissId, cutoff);
      }
    }
    setDismissedActivityFeedItems((current) => {
      const next = { ...current };
      for (const [dismissId, dismissedUntil] of cutoffByDismissId) {
        next[dismissId] = dismissedUntil;
      }
      return next;
    });
    await persistDismissedActivityFeedItems(items, (item) => cutoffByDismissId.get(item.dismissId) ?? item.timestamp);
    await reloadUiState(["read_inbox_items", "dismissed_inbox_items", "channels", "thread_activities"]);
  }

  async function markAllActivityFeedRead(items: ActivityFeedItem[]) {
    const markReadItems = items.filter((item) => item.unread);
    if (markReadItems.length === 0) return;
    const cutoffByItemId = new Map(markReadItems.map((item) => [item.id, activityFeedItemCutoff(item)]));
    setReadActivityFeedItems((current) => {
      const next = { ...current };
      for (const item of markReadItems) {
        const cutoff = cutoffByItemId.get(item.id) ?? item.timestamp;
        next[item.id] = cutoff;
        if (item.threadId) next[`thread:${item.threadId}`] = cutoff;
      }
      return next;
    });
    const channelScopeIds = Array.from(
      new Set(
        markReadItems
          .filter((item) => !item.threadId && Boolean(item.channelId))
          .map((item) => item.channelId!),
      ),
    );
    setChannelAlertIds((current) => {
      if (channelScopeIds.length === 0) return current;
      const next = new Set(current);
      for (const channelId of channelScopeIds) {
        next.delete(channelId);
      }
      return next;
    });
    setThreadUnreadCounts((current) => {
      const threadIds = new Set(markReadItems.map((item) => item.threadId).filter((id): id is string => Boolean(id)));
      if (threadIds.size === 0) return current;
      const next = { ...current };
      for (const threadId of threadIds) {
        delete next[threadId];
      }
      return next;
    });
    await Promise.all([
      persistReadActivityFeedItems(markReadItems, (item) => cutoffByItemId.get(item.id) ?? item.timestamp),
      persistThreadReadMarkers(
        markReadItems
          .filter(
            (item): item is ActivityFeedItem & { threadId: string } =>
              Boolean(item.threadId) && item.id !== `thread:${item.threadId}`,
          )
          .map((item) => ({
            threadId: item.threadId,
            dismissedUntil: cutoffByItemId.get(item.id) ?? item.timestamp,
          })),
      ),
      ...channelScopeIds.map((channelId) => apiInvoke("mark_channel_read", { channelId })),
    ]);
    await reloadUiState(["read_inbox_items", "dismissed_inbox_items", "channels", "thread_activities"]);
  }

  function startSidebarResize(event: ReactPointerEvent<HTMLButtonElement>) {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = sidebarWidth;

    function onPointerMove(moveEvent: PointerEvent) {
      const delta = moveEvent.clientX - startX;
      const rightPanelMinWidth = selectedAgent
        ? MIN_AGENT_DRAWER_WIDTH
        : showThread
          ? MIN_THREAD_PANEL_WIDTH
          : 0;
      const reservedWidth = isCompactDesktopViewport()
        ? MIN_COMPACT_CONTENT_WIDTH
        : MIN_CONVERSATION_WIDTH + rightPanelMinWidth;
      const maxWidth = Math.min(
        MAX_SIDEBAR_WIDTH,
        Math.max(MIN_SIDEBAR_WIDTH, window.innerWidth - reservedWidth),
      );
      const next = Math.min(maxWidth, Math.max(MIN_SIDEBAR_WIDTH, startWidth + delta));
      setSidebarWidth(next);
    }

    function onPointerUp() {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      document.body.classList.remove("resizing-column");
    }

    document.body.classList.add("resizing-column");
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
  }

  function startThreadResize(event: ReactPointerEvent<HTMLButtonElement>) {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = threadPanelWidth;

    function onPointerMove(moveEvent: PointerEvent) {
      const delta = startX - moveEvent.clientX;
      const maxWidth = maxThreadPanelWidth(sidebarWidth);
      const next = Math.min(maxWidth, Math.max(MIN_THREAD_PANEL_WIDTH, startWidth + delta));
      setThreadPanelWidth(next);
    }

    function onPointerUp() {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      document.body.classList.remove("resizing-column");
    }

    document.body.classList.add("resizing-column");
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
  }

  function startAgentDrawerResize(event: ReactPointerEvent<HTMLButtonElement>) {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = agentDrawerWidth;

    function onPointerMove(moveEvent: PointerEvent) {
      const delta = startX - moveEvent.clientX;
      const maxWidth = maxAgentDrawerWidth(sidebarWidth);
      const next = Math.min(maxWidth, Math.max(MIN_AGENT_DRAWER_WIDTH, startWidth + delta));
      setAgentDrawerWidth(next);
    }

    function onPointerUp() {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      document.body.classList.remove("resizing-column");
    }

    document.body.classList.add("resizing-column");
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
  }

  // Optimistically toggle saved state so the bookmark button responds instantly,
  // instead of waiting for the backend command + a full bootstrap refresh. The
  // backend still emits `saved_message_updated`, which triggers a later refresh
  // that reconciles the optimistic entry with the authoritative row.
  function toggleMessageSaved(messageId: string, saved: boolean, optimisticEntry?: SavedMessage) {
    // Mark this as the latest intent for this message. A request that fails
    // after a newer toggle landed must NOT roll back, or rapid save→unsave
    // would be clobbered back to the stale state.
    const seq = (savedToggleSeqRef.current.get(messageId) ?? 0) + 1;
    savedToggleSeqRef.current.set(messageId, seq);

    // Optimistically patch only this message's entry. Capture its prior entry
    // (if any) so a failure can restore exactly this one message rather than
    // overwriting the whole list (which could drop other in-flight toggles).
    let priorEntry: SavedMessage | undefined;
    setData((current) => {
      if (!current) return current;
      priorEntry = current.saved_messages.find((item) => item.message_id === messageId);
      return applyOptimisticMutation(current, {
        type: "saved_message_toggle",
        messageId,
        saved,
        entry: optimisticEntry ?? priorEntry,
      });
    });
    pendingSavedToggleOverridesRef.current.set(messageId, {
      saved,
      entry: saved ? optimisticEntry ?? priorEntry : undefined,
      seq,
    });

    const previousRequest = savedToggleRequestChainsRef.current.get(messageId) ?? Promise.resolve();
    const request = previousRequest
      .catch(() => undefined)
      .then(async () => {
        try {
          await apiInvoke("set_message_saved", { messageId, saved });
        } catch (err) {
          // Only roll back if no newer toggle for this message superseded us.
          if (savedToggleSeqRef.current.get(messageId) === seq) {
            setData((current) => current
              ? applyOptimisticMutation(current, {
                  type: "saved_message_toggle",
                  messageId,
                  saved: Boolean(priorEntry),
                  entry: priorEntry,
                })
              : current);
            setAppError(errorMessage(err, "set_message_saved failed"));
          }
          console.error(err);
        } finally {
          if (pendingSavedToggleOverridesRef.current.get(messageId)?.seq === seq) {
            pendingSavedToggleOverridesRef.current.delete(messageId);
          }
        }
      })
      .finally(() => {
        if (savedToggleRequestChainsRef.current.get(messageId) === request) {
          savedToggleRequestChainsRef.current.delete(messageId);
        }
      });
    savedToggleRequestChainsRef.current.set(messageId, request);
  }

  async function setMessageSaved(message: Message, saved: boolean) {
    const optimisticEntry: SavedMessage | undefined = saved
      ? {
          id: `optimistic-saved:${message.id}`,
          message_id: message.id,
          channel_id: message.channel_id,
          channel_name: data?.channels.find((channel) => channel.id === message.channel_id)?.name ?? "",
          thread_root_id: message.thread_root_id,
          sender_name: message.sender_name,
          sender_role: message.sender_role,
          body: message.body,
          message_created_at: message.created_at,
          created_at: new Date().toISOString(),
        }
      : undefined;
    await toggleMessageSaved(message.id, saved, optimisticEntry);
  }

  async function unsaveSavedMessage(item: SavedMessage) {
    await toggleMessageSaved(item.message_id, false);
  }

  async function installSupervisorService() {
    await mutate("install_supervisor_service");
  }

  async function uninstallSupervisorService() {
    await mutate("uninstall_supervisor_service");
  }

  if (!data || !bootReady) {
    return (
      <BootSplash
        // The status bar says the Mac is out of reach; the splash keeps
        // showing that Lantor is still trying to open.
        appError={appError === serverUnreachableMessage ? null : appError}
        onRetry={() => refreshWithError(`Failed to load ${APP_DISPLAY_NAME} state`)}
      />
    );
  }

  const fleetSuppressPopover = Boolean(
    activeAppModal
    || showCreateChannelModal
    || showCreateAgentModal
    || showChannelSettingsModal
    || showChannelAgentsModal
    || showOwnerProfileModal
    || showSettingsModal
    || Boolean(pinpointSession)
    || artifactViewer
    || editingAgentId
    || mobileComposerFocused,
  );
  const fleetPlacement: FleetPlacement | null = !fleet.visible
    ? null
    : !mobileViewport
      ? "topbar"
      : showMobileSidebar
        ? "mobile-home"
        : showThread && !selectedAgent
          ? "mobile-thread"
          : !selectedAgent
            ? "mobile-topbar"
            : null;
  const desktopThreadFocus = !mobileViewport && showThread && !selectedAgent && (threadExpanded || compactDesktop);
  const activeFleetNode = fleetPlacement ? (
    <FleetIsland
      fleet={fleet}
      placement={fleetPlacement}
      currentChannelId={channel?.id ?? null}
      currentThreadRootId={showThread && !selectedAgent ? activeThreadId : null}
      onlyOffSurface={mobileViewport && fleetPlacement !== "mobile-home"}
      suppressPopover={fleetSuppressPopover}
      onOpenEntry={openFleetEntry}
      onOpenAgent={(agent) => {
        const fromHome = isMobileHomeOpen();
        dispatchNavigation({ type: "hideHome" });
        dispatchNavigation({ type: "openAgent", agentId: agent.id, fromHome });
      }}
    />
  ) : null;

  // Full-screen mobile panels make the app root inert. Keep navigation inside
  // the active dialog so its buttons remain available while the panel is open.
  const mobileBottomNavigation = (
    <MobileBottomNav
      items={[
        {
          key: "home",
          label: "Home",
          icon: <Home size={20} />,
          active: showMobileSidebar && mobileSidebarFocus === "home",
          onSelect: openMobileHome,
        },
        {
          key: "activity",
          label: "Activity",
          icon: <Inbox size={20} />,
          active: showActivityFeedModal,
          unreadCount: activityFeedUnreadCount,
          onSelect: openActivityFeedModal,
        },
        {
          key: "needs-you",
          label: "Needs you",
          icon: <Hand size={20} />,
          active: showNeedsYouModal,
          unreadCount: needsYou.count,
          onSelect: openNeedsYouModal,
        },
        {
          key: "github",
          label: "GitHub",
          icon: <Github size={20} />,
          active: showGithubInboxModal,
          unreadCount: githubInboxUnread,
          onSelect: openGithubInboxModal,
        },
        {
          key: "search",
          label: "Search",
          icon: <Search size={20} />,
          active: showSearchModal,
          onSelect: openSearchModal,
        },
      ]}
    />
  );

  const currentDmAgent = channel?.kind === "dm" && channel.dm_agent_id
    ? data.agents.find((agent) => agent.id === channel.dm_agent_id) ?? null
    : null;
  const workspaceBackText = channel
    ? (channel.kind === "dm" ? `@${currentDmAgent?.handle || "agent"}` : channel.name)
    : "Back";
  const workspaceBackIsChannel = Boolean(channel && channel.kind !== "dm");
  const workspaceBackLabel = channel
    ? (channel.kind === "dm" ? `Back to @${currentDmAgent?.handle || "agent"}` : `Back to #${channel.name}`)
    : "Back to conversation";
  const renderWorkspaceBack = (onClose: () => void) => (
    <button
      type="button"
      className="workspace-back-button"
      aria-label={workspaceBackLabel}
      title={`${workspaceBackLabel} (Esc)`}
      onClick={onClose}
    >
      <ArrowLeft size={14} aria-hidden="true" />
      <span className="workspace-back-target">
        {workspaceBackIsChannel && <Hash size={12} aria-hidden="true" />}
        <span className="workspace-back-label">{workspaceBackText}</span>
      </span>
    </button>
  );
  const workspaceCounts = {
    needs: needsYou.count,
    activity: activityFeedUnreadCount,
    topics: activeTopicsCount,
    github: githubInboxUnread,
  };
  const openWorkspaceView = (view: WorkspaceViewId) => {
    if (view === "needs") openNeedsYouModal();
    else if (view === "activity") openActivityFeedModal();
    else if (view === "topics") openTopicsModal();
    else openGithubInboxModal();
  };
  const renderWorkspaceNavigation = (active: WorkspaceViewId) => (
    <WorkspaceSwitcher
      active={active}
      counts={workspaceCounts}
      onSelect={openWorkspaceView}
      onOpenSearch={openSearchModal}
    />
  );

  openPinpointImageRef.current = openPinpointImage;

  return (
    <DecisionStoreContext.Provider value={decisionStore}>
    <CliVersionStoreContext.Provider value={cliVersionStore}>
    <AgentContextStoreContext.Provider value={agentContextStore}>
    <PinpointContext.Provider value={pinpointTriggerValue}>
    <main
      ref={appRef}
      className={`app theme-liquid ${selectedAgent || showThread ? "" : "thread-hidden"} ${selectedAgent || activeThreadId ? "right-panel-active" : ""} ${threadExpanded && showThread && !selectedAgent ? "thread-expanded" : ""} ${showMobileSidebar ? "mobile-sidebar-open" : ""} ${mobileComposerFocused ? "mobile-composer-focused" : ""}`}
      style={{
        "--sidebar-width": `${sidebarWidth}px`,
        "--thread-width": `${selectedAgent ? agentDrawerWidth : threadPanelWidth}px`,
        ...UI_TYPE_SCALE[chatTextSize],
      } as CSSProperties}
    >
      <Sidebar
        data={data}
        channel={channel}
        activityFeedUnreadCount={activityFeedUnreadCount}
        activeTopicsCount={activeTopicsCount}
        githubUnreadCount={githubInboxUnread}
        needsYouCount={needsYou.count}
        channelSort={channelSort}
        onChannelSortChange={setChannelSort}
        openSearch={openSearchModal}
        openActivityFeed={openActivityFeedModal}
        openTopics={openTopicsModal}
        openGithub={openGithubInboxModal}
        openNeedsYou={openNeedsYouModal}
        openPinpoint={() => { void openPinpointLive(); }}
        mobileFocus={mobileSidebarFocus}
        openCreateChannelModal={() => {
          const openedFromMobileHome = isMobileHomeOpen();
          createChannelOpenedFromMobileHomeRef.current = openedFromMobileHome;
          if (!openedFromMobileHome) {
            dispatchNavigation({ type: "hideHome" });
          }
          setReturnToCreateChannelAfterAgent(false);
          setShowCreateChannelModal(true);
        }}
        selectChannel={(channelId) => {
          dispatchNavigation({ type: "hideHome" });
          setMobileSidebarFocus("home");
          selectChannel(channelId);
        }}
        openCreateAgentModal={() => {
          const openedFromMobileHome = isMobileHomeOpen();
          setAgentDraft(newAgentDraft());
          setReturnToCreateChannelAfterAgent(false);
          createAgentOpenedFromMobileHomeRef.current = openedFromMobileHome;
          if (!openedFromMobileHome) {
            dispatchNavigation({ type: "hideHome" });
          }
          setShowCreateAgentModal(true);
        }}
        openDmWithAgent={(agent) => {
          dispatchNavigation({ type: "hideHome" });
          openDmWithAgent(agent);
        }}
        openAgentDetail={(agent) => {
          const fromHome = isMobileHomeOpen();
          dispatchNavigation({ type: "hideHome" });
          dispatchNavigation({ type: "openAgent", agentId: agent.id, fromHome });
        }}
        openOwnerProfileModal={() => {
          setOwnerProfileDraft(ownerProfileToForm(data.owner_profile));
          if (!isMobileHomeOpen()) {
            dispatchNavigation({ type: "hideHome" });
          }
          setShowOwnerProfileModal(true);
        }}
        openSettingsModal={() => {
          if (!isMobileHomeOpen()) {
            dispatchNavigation({ type: "hideHome" });
          }
          setShowSettingsModal(true);
        }}
        onResizeStart={startSidebarResize}
        mobileHeaderSlot={fleetPlacement === "mobile-home" ? activeFleetNode : null}
      />
      {showSearchModal && (
        <Suspense fallback={null}>
          <SearchModal
            open={showSearchModal}
            mobileNavigation={mobileBottomNavigation}
            loading={messageSearchLoading}
            query={searchQuery}
            scope={searchScope}
            timeRange={searchTimeRange}
            results={searchResults}
            agents={data.agents}
            ownerProfile={data.owner_profile}
            onQueryChange={setSearchQuery}
            onScopeChange={setSearchScope}
            onTimeRangeChange={setSearchTimeRange}
            onOpenResult={openSearchResult}
            onClear={() => setSearchQuery("")}
            onClose={() => closeAppModal("search", () => dismissAppModal("search"))}
          />
        </Suspense>
      )}

      {showActivityFeedModal && (
        <Suspense fallback={null}>
          <ActivityFeedModal
            open={showActivityFeedModal}
            desktopBack={renderWorkspaceBack(() => closeAppModal("activity", () => dismissAppModal("activity")))}
            desktopNavigation={renderWorkspaceNavigation("activity")}
            mobileNavigation={mobileBottomNavigation}
            items={activityFeedItems}
            snapshotVersion={activityFeedSnapshotVersion}
            agents={data.agents}
            ownerProfile={data.owner_profile}
            onOpenItem={openActivityFeedItem}
            onMarkItemRead={markActivityFeedItemRead}
            onDismissItem={dismissActivityFeedItem}
            onDismissItems={dismissActivityFeedItems}
            onMarkAllRead={markAllActivityFeedRead}
            onClose={() => closeAppModal("activity", () => dismissAppModal("activity"))}
          />
        </Suspense>
      )}

      {showTopicsModal && (
        <Suspense fallback={null}>
          <TopicsModal
            open={showTopicsModal}
            desktopBack={renderWorkspaceBack(() => closeAppModal("topics", () => dismissAppModal("topics")))}
            desktopNavigation={renderWorkspaceNavigation("topics")}
            mobileNavigation={mobileBottomNavigation}
            topics={enrichedTopics}
            channels={data.channels}
            agents={data.agents}
            loading={topicsLoading}
            onOpenTopic={(topic) => { void openTopicItem(topic); }}
            onOpenGithubResource={(targetChannelId, resource) => {
              dismissAppModal("topics");
              openGithubResourceInChannel(targetChannelId, resource);
            }}
            onTogglePin={(topic) => { void updateThreadTopic(topic.thread_root_id, { pinned: !topic.pinned }); }}
            onToggleArchive={(topic) => { void updateThreadTopic(topic.thread_root_id, { archived: !topic.is_archived }); }}
            onRenameTopic={(topic, title) => { void updateThreadTopic(topic.thread_root_id, { title }); }}
            onRequestArchiveLoaded={() => { void refreshActiveTopics(true, false); }}
            onUpdateTaskStatus={updateTaskStatus}
            onAssignTask={claimTask}
            savedMessages={data.saved_messages}
            ownerProfile={data.owner_profile}
            onOpenSavedMessage={openSavedMessage}
            onUnsaveMessage={unsaveSavedMessage}
            onClose={() => closeAppModal("topics", () => dismissAppModal("topics"))}
          />
        </Suspense>
      )}

      {showGithubInboxModal && (
        <Suspense fallback={null}>
          <GithubInboxModal
            open={showGithubInboxModal}
            desktopBack={renderWorkspaceBack(() => closeAppModal("github", () => dismissAppModal("github")))}
            desktopNavigation={renderWorkspaceNavigation("github")}
            mobileNavigation={mobileBottomNavigation}
            inbox={data.github_inbox}
            channels={data.channels}
            reviewAgents={channelTaskAgents}
            onRefresh={refreshGithubInbox}
            onMarkRead={markGithubInboxRead}
            onMarkDone={markGithubInboxDone}
            onMarkRepositoryRead={markGithubInboxRepositoryRead}
            onUpdatePreferences={updateGithubInboxPreferences}
            onOpenUrl={openGithubUrl}
            onOpenThread={openGithubInboxThread}
            onOpenChannel={openGithubInboxChannel}
            onCreateReviewTask={createGithubInboxReviewTask}
            onRereviewPullRequest={rereviewGithubInboxPullRequest}
            onClose={() => closeAppModal("github", () => dismissAppModal("github"))}
          />
        </Suspense>
      )}

      {showNeedsYouModal && (
        <NeedsYouModal
          open={showNeedsYouModal}
          desktopBack={renderWorkspaceBack(() => closeAppModal("needs", () => dismissAppModal("needs")))}
          desktopNavigation={renderWorkspaceNavigation("needs")}
          mobileNavigation={mobileBottomNavigation}
          needsYou={needsYou}
          agents={data.agents}
          messages={data.messages}
          threadActivities={data.thread_activities}
          artifacts={data.artifacts}
          fleet={fleet}
          onOpenDecision={openDecision}
          onOpenTask={openNeedsYouTask}
          onMarkTaskDone={(task) => updateTaskStatus(task, "done")}
          onReopenTask={(task) => updateTaskStatus(task, "in_progress")}
          onRestoreTaskStatus={(task, status) => updateTaskStatus(task, status)}
          onOpenFleetEntry={openFleetEntry}
          onClose={() => closeAppModal("needs", () => dismissAppModal("needs"))}
        />
      )}

      {artifactViewer && (
        <Suspense fallback={null}>
          <ArtifactReader artifact={artifactViewer} onClose={closeArtifactViewer} />
        </Suspense>
      )}

      <OwnerProfileModal
        open={showOwnerProfileModal}
        form={ownerProfileDraft}
        onChange={setOwnerProfileDraft}
        onCancel={() => {
          setOwnerProfileDraft(ownerProfileToForm(data.owner_profile));
          setShowOwnerProfileModal(false);
        }}
        onSubmit={saveOwnerProfile}
      />

      <SettingsModal
        open={showSettingsModal}
        themePreference={themePreference}
        chatTextSize={chatTextSize}
        fontPreset={fontPreset}
        showImageThumbnails={showImageThumbnails}
        channels={data.channels}
        agents={data.agents}
        supervisor={data.supervisor}
        webAccess={!isTauriRuntime() ? (data.web_access ?? null) : null}
        voiceInputKeyHint={data.owner_profile.voice_input_key_hint}
        onSaveVoiceInputKey={saveVoiceInputKey}
        onSignOutWebAccess={
          !isTauriRuntime() && data.web_access
            ? () => signOutWebAccess(data.web_access?.logout_url, {
              disablePush,
              clearResumeCache: () => {
                clearGithubInboxDetails();
                clearGithubOverviewCache();
                return clearResumeSnapshot();
              },
              clearDrafts: () => clearAllComposerDrafts({ suspendFutureWrites: true }),
            })
            : undefined
        }
        onThemePreferenceChange={setThemePreference}
        onChatTextSizeChange={setChatTextSize}
        onFontPresetChange={setFontPreset}
        onShowImageThumbnailsChange={setShowImageThumbnails}
        onClose={() => setShowSettingsModal(false)}
      />

      <Conversation
        channel={channel}
        channels={data.channels}
        agents={data.agents}
        ownerProfile={data.owner_profile}
        agentActivities={data.agent_activities}
        agentRuns={data.agent_runs}
        agentWorkItems={data.agent_work_items}
        channelAgents={channelAgents}
        activeTab={activeTab}
        activeRoot={activeRoot}
        rootMessages={rootMessages}
        messages={data.messages}
        threadReplyCounts={threadReplyCounts}
        threadUnreadCounts={threadUnreadCounts}
        threadReplySummaries={threadReplySummaries}
        visibleTasks={visibleTasks}
        channelTopics={enrichedTopics}
        topicsLoading={topicsLoading}
        onOpenTopic={(topic) => { void openTopicItem(topic); }}
        onOpenGithubResource={openGithubResourceInChannel}
        onTogglePinTopic={(topic) => { void updateThreadTopic(topic.thread_root_id, { pinned: !topic.pinned }); }}
        onToggleArchiveTopic={(topic) => { void updateThreadTopic(topic.thread_root_id, { archived: !topic.is_archived }); }}
        onRenameTopic={(topic, title) => { void updateThreadTopic(topic.thread_root_id, { title }); }}
        onRequestArchiveTopics={() => { void refreshActiveTopics(true, false); }}
        savedMessages={data.saved_messages}
        onOpenSavedMessage={openSavedMessage}
        onUnsaveMessage={unsaveSavedMessage}
        draft={draft}
        draftAttachments={draftAttachments}
        taskTitleDrafts={taskTitleDrafts}
        setActiveTab={switchTab}
        setActiveThreadId={revealThread}
        openMobileSidebar={openMobileSidebarFromContent}
        canNavigateBack={appHistoryIndex > 0}
        canNavigateForward={appHistoryIndex < appHistoryMaxIndex}
        navigateBack={() => navigateBack(() => {})}
        navigateForward={navigateForward}
        openChannelSettingsModal={() => setShowChannelSettingsModal(true)}
        deleteChannel={deleteChannel}
        openChannelAgentsModal={() => setShowChannelAgentsModal(true)}
        taskForMessage={taskForMessage}
        setTaskTitleDraft={setTaskTitleDraft}
        saveTaskTitle={saveTaskTitle}
        claimTask={claimTask}
        updateTaskStatus={updateTaskStatus}
        openTask={openTask}
        createGithubReviewTask={createGithubReviewTask}
        createGithubIssueTask={createGithubIssueTask}
        githubInbox={{
          inbox: data.github_inbox,
          focusThread: githubPanelFocus && "threadId" in githubPanelFocus
            && githubPanelFocus.channelId === channel?.id
            ? { threadId: githubPanelFocus.threadId, nonce: githubPanelFocus.nonce }
            : null,
          focusResource: githubPanelFocus && "resource" in githubPanelFocus
            && githubPanelFocus.channelId === channel?.id
            ? { ...githubPanelFocus.resource, nonce: githubPanelFocus.nonce }
            : null,
          onFocusThreadShown: () => setGithubPanelFocus(null),
          onRefreshInbox: refreshGithubInbox,
          onMarkInboxRead: markGithubInboxRead,
          onMarkInboxDone: markGithubInboxDone,
          onMarkRepositoryRead: markGithubInboxRepositoryRead,
          reviewAgentsForChannel: channelTaskAgents,
          onCreateReviewTaskInChannel: createGithubInboxReviewTask,
          onOpenAnyThread: openGithubInboxThread,
        }}
        setDraft={setDraft}
        appendDictation={(channelId, text) => updateRootComposerDraft(channelId, (current) => ({
          ...current,
          text: insertTranscript(current.text, text).value,
        }))}
        addDraftAttachments={(files) => appendDraftAttachments(files, "root")}
        removeDraftAttachment={(id) => updateRootComposerDraft(activeChannelId, (current) => ({
          ...current,
          attachments: current.attachments.filter((item) => item.id !== id),
        }))}
        sendRootMessage={sendRootMessage}
        openAgentDetail={openAgentDetail}
        openArtifact={openArtifact}
        openWorkItem={openWorkItem}
        loadActivityHistory={loadAgentActivityHistory}
        onReferenceMessageJump={openReferencedMessage}
        onReferenceThreadJump={openReferencedThread}
        savedMessageIds={savedMessageIds}
        focusedMessageId={focusedMessageId}
        showImageThumbnails={showImageThumbnails}
        isChannelReady={isChannelReady}
        syncing={resumeSyncing}
        onReadLocation={setChannelReadLocation}
        hasMoreRootMessages={hasMoreRootMessages}
        historyBeforeSeq={channel ? olderChannelBeforeSeqRef.current.get(channel.id) : undefined}
        isLoadingOlderRootMessages={isLoadingOlderRootMessages}
        onLoadOlderRootMessages={() => channel ? loadOlderRootMessages(channel.id) : Promise.resolve()}
        onToggleMessageSaved={setMessageSaved}
        antigravitySlashCommands={antigravityCapabilities?.commands ?? []}
        topbarFleetSlot={fleetPlacement === "mobile-topbar" || (fleetPlacement === "topbar" && !desktopThreadFocus) ? activeFleetNode : null}
      />

      {selectedAgent ? (
        <Suspense fallback={null}>
          <AgentDetailDrawer
            agent={selectedAgent}
            activeRun={selectedAgentRun}
            phase={selectedAgentPhase}
            activities={selectedAgentActivities}
            runs={data.agent_runs}
            performance={selectedAgentPerformance}
            workItems={selectedAgentWorkItems}
            reminders={data.reminders}
            antigravityCapabilities={antigravityCapabilities}
            onClose={() => slidePanelOut(closeSelectedAgent)}
            onDelete={deleteAgent}
            onEdit={(agent) => {
              startEditAgent(agent);
            }}
            onRestart={restartAgent}
            onResetSession={resetAgentSession}
            onDistillMemory={distillAgentMemory}
            watchedApps={data.owner_profile.watched_apps ?? DEFAULT_WATCHED_APPS}
            onSaveWatchedApps={async (apps) => {
              await mutate("update_watched_apps", { apps });
            }}
            onStopReminder={stopReminder}
            channels={data.channels}
            messages={data.messages}
            onOpenWorkItem={(item, focusedMessageIdOverride) => {
              openWorkItem(item, focusedMessageIdOverride);
              dispatchNavigation({ type: "closeAgent" });
            }}
            onResizeStart={startAgentDrawerResize}
          />
        </Suspense>
      ) : showThread && (
        <ThreadPanel
          channel={channel}
          channels={data.channels}
          agents={data.agents}
          channelAgents={channelAgents}
          ownerProfile={data.owner_profile}
          agentActivities={data.agent_activities}
          agentRuns={data.agent_runs}
          agentWorkItems={data.agent_work_items}
          activeRoot={activeRoot}
          activeTask={activeTask}
          activeTopic={activeRoot ? activeTopicByThreadId.get(activeRoot.id) ?? null : null}
          onTogglePinTopic={(threadRootId, pinned) => { void updateThreadTopic(threadRootId, { pinned }); }}
          onToggleArchiveTopic={(threadRootId, archived) => { void updateThreadTopic(threadRootId, { archived }); }}
          replies={replies}
          replyCount={typeof activeThreadReplyStart === "number" && activeThreadId
            ? Math.max(threadActivitiesByRoot.get(activeThreadId)?.reply_count ?? 0, replies.length)
            : replies.length}
          hasEarlierReplies={typeof activeThreadReplyStart === "number"}
          loadingEarlierReplies={Boolean(activeThreadId) && loadingEarlierRepliesThreadId === activeThreadId}
          onLoadEarlierReplies={() => { if (activeThreadId) void loadEarlierThreadReplies(activeThreadId); }}
          loadedReplyStart={activeThreadReplyStart}
          onFindUnloadedReplies={(threadRootId, query, beforeSeq) => apiInvoke("find_in_thread", { threadRootId, query, beforeSeq })}
          onLoadRepliesSince={loadThreadRepliesSince}
          findRequest={threadFindRequest}
          unreadCount={activeThreadId ? threadUnreadCounts[activeThreadId] ?? 0 : 0}
          taskTitleDrafts={taskTitleDrafts}
          replyDraft={replyDraft}
          replyAttachments={replyAttachments}
          onClose={() => slidePanelOut(() => closeThreadPanel())}
          onReturnToChannel={(rootId) => slidePanelOut(() => closeThreadPanel(rootId))}
          canNavigateBack={appHistoryIndex > 0}
          canNavigateForward={appHistoryIndex < appHistoryMaxIndex}
          navigateBack={() => navigateBack(() => {})}
          navigateForward={navigateForward}
          focusHeader={desktopThreadFocus}
          desktopHeaderSlot={fleetPlacement === "topbar" && desktopThreadFocus ? activeFleetNode : null}
          setTaskTitleDraft={setTaskTitleDraft}
          saveTaskTitle={saveTaskTitle}
          claimTask={claimTask}
          updateTaskStatus={updateTaskStatus}
          onOpenGithubResource={openGithubResourceInChannel}
          setReplyDraft={setReplyDraft}
          appendDictation={(threadRootId, text) => updateReplyComposerDraft(threadRootId, (current) => ({
            ...current,
            text: insertTranscript(current.text, text).value,
          }))}
          addReplyAttachments={(files) => appendDraftAttachments(files, "reply")}
          removeReplyAttachment={(id) => updateReplyComposerDraft(activeThreadId, (current) => ({
            ...current,
            attachments: current.attachments.filter((item) => item.id !== id),
          }))}
          sendReply={sendReply}
          openAgentDetail={openAgentDetail}
          openArtifact={openArtifact}
          openWorkItem={openWorkItem}
          loadActivityHistory={loadAgentActivityHistory}
          onReferenceMessageJump={openReferencedMessage}
          onReferenceThreadJump={openReferencedThread}
          messages={data.messages}
          onLocateRoot={revealThreadRootInChannel}
          expanded={threadExpanded}
          onToggleExpanded={() => setThreadExpanded((current) => !current)}
          savedMessageIds={savedMessageIds}
          focusedMessageId={focusedMessageId}
          onClearFocusedMessage={() => setFocusedMessageId(null)}
          showImageThumbnails={showImageThumbnails}
          onToggleMessageSaved={setMessageSaved}
          onResizeStart={startThreadResize}
          antigravitySlashCommands={antigravityCapabilities?.commands ?? []}
          mobileHeaderSlot={fleetPlacement === "mobile-thread" ? activeFleetNode : null}
        />
      )}

      {!activeAppModal && mobileBottomNavigation}

      {appError && <AppToast message={appError} onDismiss={() => setAppError(null)} />}

      <AttachmentSheetHost />

      <CreateChannelModal
        open={showCreateChannelModal}
        channelName={newChannel}
        nameError={newChannelNameError}
        agents={data.agents}
        selectedAgentIds={newChannelAgentIds}
        submitting={createChannelSubmitting}
        onChange={(value) => {
          setNewChannel(value);
          setNewChannelNameSubmitError(null);
        }}
        onToggleAgent={(agentId, member) => {
          setNewChannelAgentIds((current) => {
            const next = new Set(current);
            if (member) next.add(agentId);
            else next.delete(agentId);
            return next;
          });
        }}
        onCreateAgent={() => {
          setAgentDraft(newAgentDraft());
          setReturnToCreateChannelAfterAgent(true);
          createAgentOpenedFromMobileHomeRef.current = false;
          setNewChannelNameSubmitError(null);
          setShowCreateChannelModal(false);
          setShowCreateAgentModal(true);
        }}
        onCancel={() => {
          setShowCreateChannelModal(false);
          createChannelOpenedFromMobileHomeRef.current = false;
          setReturnToCreateChannelAfterAgent(false);
          setNewChannelNameSubmitError(null);
          setNewChannelAgentIds(new Set());
        }}
        onSubmit={createChannel}
      />

      <ChannelSettingsModal
        open={showChannelSettingsModal}
        channel={channel}
        nameDraft={channelNameDraft}
        descriptionDraft={channelDescriptionDraft}
        onNameChange={setChannelNameDraft}
        onDescriptionChange={setChannelDescriptionDraft}
        onCancel={() => setShowChannelSettingsModal(false)}
        onSave={saveChannel}
      />

      <ConfirmModal
        open={Boolean(confirmRequest)}
        title={confirmRequest?.title ?? ""}
        body={confirmRequest?.body ?? ""}
        confirmLabel={confirmRequest?.confirmLabel ?? "Confirm"}
        onCancel={() => setConfirmRequest(null)}
        onConfirm={confirmRequest?.onConfirm ?? (() => {})}
      />

      <ChannelAgentsModal
        open={showChannelAgentsModal}
        channel={channel}
        agents={data.agents}
        channelMemberIds={channelMemberIds}
        onSetMember={setChannelMember}
        onCreateAgent={() => {
          setAgentDraft(newAgentDraft());
          setReturnToCreateChannelAfterAgent(false);
          createAgentOpenedFromMobileHomeRef.current = false;
          setShowChannelAgentsModal(false);
          setShowCreateAgentModal(true);
        }}
        onClose={() => setShowChannelAgentsModal(false)}
      />

      {showCreateAgentModal && (
        <AgentFormModal
          open={showCreateAgentModal}
          title="New agent"
          form={agentDraft}
          runtimeChecks={runtimeChecks}
          antigravityCapabilities={antigravityCapabilities}
          submitLabel="Add agent"
          createMode
          onChange={setAgentDraft}
          onRuntimeChange={updateDraftRuntime}
          onCancel={() => {
            const shouldReturnToCreateChannel = returnToCreateChannelAfterAgent;
            setAgentDraft(newAgentDraft());
            setShowCreateAgentModal(false);
            setReturnToCreateChannelAfterAgent(false);
            createAgentOpenedFromMobileHomeRef.current = false;
            if (shouldReturnToCreateChannel) {
              setShowCreateChannelModal(true);
            }
          }}
          onSubmit={createAgent}
        />
      )}

      {Boolean(editingAgentId) && (
        <AgentFormModal
          open={Boolean(editingAgentId)}
          title="Edit agent"
          form={agentEdit}
          runtimeChecks={runtimeChecks}
          antigravityCapabilities={antigravityCapabilities}
          submitLabel="Save"
          showNotes
          onChange={setAgentEdit}
          onRuntimeChange={updateEditRuntime}
          onCancel={cancelEditAgent}
          onSubmit={saveAgent}
        />
      )}

      {pinpointSession && (
        <PinpointOverlay
          session={pinpointSession}
          channels={data.channels}
          agents={data.agents}
          channelMembers={data.channel_members}
          activeChannel={channel}
          activeThreadRootId={showThread && activeRoot ? activeRoot.id : null}
          onClose={() => setPinpointSession(null)}
          onSubmit={handlePinpointSubmit}
        />
      )}

    </main>
    </PinpointContext.Provider>
    </AgentContextStoreContext.Provider>
    </CliVersionStoreContext.Provider>
    </DecisionStoreContext.Provider>
  );
}

const app = (
  <>
    <WebAppStatus />
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </>
);

watchWindowErrors();
if (!isTauriRuntime()) clearWebSignInMarker();
createRoot(document.getElementById("root")!).render(
  shouldEnablePerfTelemetry() || shouldEnableBenchProfiler()
    ? <Profiler id="LantorApp" onRender={recordAppCommit}>{app}</Profiler>
    : app,
);
