import { Archive, ArchiveRestore, ArrowDown, ArrowLeft, ArrowRight, CheckCircle2, Columns2, Crosshair, FileImage, Github, Hash, Maximize2, MessageSquare, MoreHorizontal, Paperclip, Pin, PinOff, RotateCcw, Search, Send, X } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type TextareaHTMLAttributes, type WheelEvent as ReactWheelEvent } from "react";
import { composerDraftKey, rememberComposerDraft } from "../composer-drafts";
import { useEventCallback } from "../hooks/useEventCallback";
import { useMessageRows } from "../hooks/useMessageRows";
import { useMessageWindow } from "../hooks/useMessageWindow";
import { useRetainedValue } from "../hooks/useRetainedValue";
import { useAutoGrowTextarea } from "../hooks/useAutoGrowTextarea";
import { useCoarsePointer } from "../hooks/useCoarsePointer";
import { useMentionPicker } from "../hooks/useMentionPicker";
import { useSlashCommandPicker } from "../hooks/useSlashCommandPicker";
import { useMobileViewport } from "../hooks/useMobileViewport";
import { useThreadFind } from "../hooks/useThreadFind";
import { APP_DISPLAY_NAME } from "../branding";
import { isImeComposing, isInputComposing } from "../input-utils";
import { mentionableAgentsForChannel } from "../mentions";
import { copyText } from "../clipboard";
import { observeScrollGeometry } from "../scroll-geometry";
import { stopScrollMomentum } from "../scroll-momentum";
import { isCompactFollowupMessage } from "../message-grouping";
import { shouldCollapseMessage as shouldCollapseThreadMessage } from "../message-preview";
import { messageToMarkdown } from "../message-share";
import { appendMessageReferenceToken, messageReferenceToken, parseMessageReferences, removeMessageReferenceToken, withoutMessageReferenceTokens, type MessageReferenceKind, type ResolvedMessageReference } from "../message-references";
import { openGeneratedFileSheet } from "../attachment-sheet";
import { pruneTimedLruInPlace, touchTimedLruInPlace } from "../timed-lru";
import { renderThreadPanelSvg } from "../thread-svg-export";
import { Agent, AgentActivity, AgentRun, AgentWorkItem, AntigravitySlashCommand, Artifact, Channel, DraftAttachment, Message, OwnerProfile, TASK_STATUSES, Task, type ThreadFindHit } from "../types";
import { githubResourceFromUrl, type GithubResourceTarget } from "../github-references";
import { githubStateLabel, type EnrichedTopic } from "../topics";
import { formatClockTime, formatTime, isSameCalendarDay, visibleAgentDescription, visibleChannelDescription } from "../ui-utils";
import { ActivityProgressDock, activeProgressByAgent, indexProgress } from "./ActivityProgressDock";
import { AgentAvatar } from "./AgentAvatar";
import { ComposerReferenceTextarea } from "./ComposerReferenceTextarea";
import { DraftAttachmentsPreview } from "./DraftAttachmentsPreview";
import { IconButton } from "./IconButton";
import { MessageActionMenu } from "./MessageActionMenu";
import { MessageRow, type MessageRowActions, type MessageRowAction } from "./MessageRow";
import { MessageReferencePreview, type MessageReferencePreviewItem } from "./MessageReferencePreview";
import { TaskAssigneePicker } from "./TaskAssigneePicker";
import { ThreadFindBar } from "./ThreadFindBar";
import { VoiceInput } from "./VoiceInput";

type WritingSuggestionsTextareaAttrs = TextareaHTMLAttributes<HTMLTextAreaElement> & { "writingsuggestions": "false" };

const disableWritingSuggestionsAttrs: WritingSuggestionsTextareaAttrs = { writingsuggestions: "false" };

function taskStatusLabel(status: string) {
  return status.replace("_", " ");
}

function metadataString(metadata: Record<string, unknown>, key: string) {
  const value = metadata[key];
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

function activityDetailText(activity: AgentActivity) {
  const title = metadataString(activity.metadata, "title");
  if (title) return title;
  const detail = activity.detail.trim();
  if (!detail || detail.startsWith("{")) return "";
  return detail;
}

function taskActivityLabel(activity: AgentActivity) {
  return activity.title || activity.summary || activity.kind.replace("_", " ");
}

function isNoisyTaskActivity(activity: AgentActivity) {
  const title = taskActivityLabel(activity).toLowerCase();
  if (activity.kind === "task" && title.startsWith("task claim opportunity")) return true;
  if (activity.kind === "dispatch" && (title === "request started" || title === "request queued")) return true;
  if (activity.kind === "run" && (title === "started working" || title === "run started" || title === "run created")) return true;
  return false;
}

function compactReferencePreview(body: string) {
  const text = withoutMessageReferenceTokens(body).replace(/\s+/g, " ").trim();
  if (!text) return "No text preview";
  return text.length > 140 ? `${text.slice(0, 139).trimEnd()}...` : text;
}

function waitForNextFrame() {
  return new Promise<void>((resolve) => {
    window.requestAnimationFrame(() => resolve());
  });
}

type ThreadPanelProps = {
  channel: Channel | null;
  channels: Channel[];
  agents: Agent[];
  channelAgents: Agent[];
  ownerProfile: OwnerProfile;
  agentActivities: AgentActivity[];
  agentRuns: AgentRun[];
  agentWorkItems: AgentWorkItem[];
  activeRoot: Message | null;
  activeTask: Task | null;
  activeTopic?: EnrichedTopic | null;
  onTogglePinTopic?: (threadRootId: string, pinned: boolean) => void;
  onToggleArchiveTopic?: (threadRootId: string, archived: boolean) => void;
  replies: Message[];
  /** Replies in the whole thread, including earlier ones not loaded yet. */
  replyCount: number;
  hasEarlierReplies: boolean;
  loadingEarlierReplies: boolean;
  onLoadEarlierReplies: () => void;
  /** Seq of the oldest loaded reply; null once every reply is loaded, undefined before the first page. */
  loadedReplyStart: number | null | undefined;
  /** Counts find matches in the replies below `beforeSeq`. */
  onFindUnloadedReplies: (threadId: string, query: string, beforeSeq: number) => Promise<ThreadFindHit[]>;
  /** Loads the replies from `seq` on. */
  onLoadRepliesSince: (threadId: string, seq: number) => Promise<void>;
  /** Changes each time Cmd+F asks to find in the thread. */
  findRequest: number;
  unreadCount: number;
  taskTitleDrafts: Record<string, string>;
  replyDraft: string;
  replyAttachments: DraftAttachment[];
  onClose: () => void;
  onReturnToChannel?: (rootMessageId?: string | null) => void;
  canNavigateBack?: boolean;
  canNavigateForward?: boolean;
  navigateBack?: () => void;
  navigateForward?: () => void;
  focusHeader?: boolean;
  desktopHeaderSlot?: ReactNode;
  setTaskTitleDraft: (task: Task, title: string) => void;
  saveTaskTitle: (task: Task) => void;
  claimTask: (task: Task, agentId: string) => void;
  updateTaskStatus: (task: Task, status: string) => void;
  /** Shows the task's pull request or issue in its channel's GitHub tab. */
  onOpenGithubResource?: (channelId: string, resource: GithubResourceTarget) => void;
  setReplyDraft: (value: string) => void;
  appendDictation: (threadRootId: string, text: string) => void;
  addReplyAttachments: (files: FileList | File[]) => void;
  removeReplyAttachment: (id: string) => void;
  sendReply: (bodyOverride?: string, attachmentsOverride?: DraftAttachment[]) => void;
  openAgentDetail: (agent: Agent) => void;
  openArtifact: (artifact: Artifact) => void;
  openWorkItem?: (item: AgentWorkItem, focusedMessageIdOverride?: string | null) => void;
  loadActivityHistory?: (agentIds: string[]) => Promise<unknown>;
  onReferenceMessageJump: (originMessageId: string, targetMessageId: string) => void;
  onReferenceThreadJump: (originMessageId: string, threadId: string) => void;
  messages: Message[];
  onLocateRoot: (message: Message) => void;
  expanded: boolean;
  onToggleExpanded: () => void;
  savedMessageIds: Set<string>;
  focusedMessageId: string | null;
  onClearFocusedMessage?: () => void;
  showImageThumbnails: boolean;
  onToggleMessageSaved: (message: Message, saved: boolean) => void;
  onResizeStart: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  antigravitySlashCommands?: AntigravitySlashCommand[];
  mobileHeaderSlot?: ReactNode;
};

type MessageMenuState = {
  x: number;
  y: number;
  message: Message;
} | null;

type ThreadMessageExpansionState = {
  messageIds: Set<string>;
  lastTouchedAt: number;
};

type ThreadScrollState = {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
  shouldFollow: boolean;
  anchor: ThreadScrollAnchor | null;
  lastTouchedAt: number;
};

type ThreadScrollAnchor = {
  messageId: string;
  topOffset: number;
};

const THREAD_MESSAGE_EXPANSION_TTL_MS = 24 * 60 * 60 * 1000;
const THREAD_MESSAGE_EXPANSION_MAX_ENTRIES = 50;
const THREAD_SCROLL_STATE_TTL_MS = 24 * 60 * 60 * 1000;
const THREAD_SCROLL_STATE_MAX_ENTRIES = 100;
/** The find bar floats over the top of the thread; a match under it is not in view. */
const THREAD_FIND_BAR_CLEARANCE = 56;
/** Multi-pass settle budget so lazy content-visibility and windowed rows reach real height. */
const THREAD_BOTTOM_SETTLE_PASSES = 8;
/** Brief guard after clicking Jump to latest so residual trackpad/touch inertia cannot cancel it. */
const THREAD_JUMP_TO_BOTTOM_GUARD_MS = 320;

function pruneThreadMessageExpansionState(
  entries: Map<string, ThreadMessageExpansionState>,
  now: number,
) {
  const next = new Map(entries);
  pruneTimedLruInPlace(
    next,
    now,
    THREAD_MESSAGE_EXPANSION_TTL_MS,
    THREAD_MESSAGE_EXPANSION_MAX_ENTRIES,
  );
  return next;
}

export function ThreadPanel({
  channel,
  channels,
  agents,
  channelAgents,
  ownerProfile,
  agentActivities,
  agentRuns,
  agentWorkItems,
  activeRoot,
  activeTask,
  activeTopic = null,
  onTogglePinTopic,
  onToggleArchiveTopic,
  replies,
  replyCount,
  hasEarlierReplies,
  loadingEarlierReplies,
  onLoadEarlierReplies,
  loadedReplyStart,
  onFindUnloadedReplies,
  onLoadRepliesSince,
  findRequest,
  taskTitleDrafts,
  replyDraft,
  replyAttachments,
  onClose,
  onReturnToChannel,
  canNavigateBack = false,
  canNavigateForward = false,
  navigateBack,
  navigateForward,
  focusHeader = false,
  desktopHeaderSlot,
  setTaskTitleDraft,
  saveTaskTitle,
  claimTask,
  updateTaskStatus,
  onOpenGithubResource,
  setReplyDraft,
  appendDictation,
  addReplyAttachments,
  removeReplyAttachment,
  sendReply,
  openAgentDetail,
  openArtifact,
  openWorkItem,
  loadActivityHistory,
  onReferenceMessageJump,
  onReferenceThreadJump,
  messages,
  onLocateRoot,
  expanded,
  onToggleExpanded,
  savedMessageIds,
  focusedMessageId,
  onClearFocusedMessage,
  showImageThumbnails,
  onToggleMessageSaved,
  onResizeStart,
  antigravitySlashCommands = [],
  mobileHeaderSlot,
}: ThreadPanelProps) {
  const [showBackToBottom, setShowBackToBottom] = useState(false);
  const [showMobileThreadActions, setShowMobileThreadActions] = useState(false);
  const [messageMenu, setMessageMenu] = useState<MessageMenuState>(null);
  const [tapFocusedMessageId, setTapFocusedMessageId] = useState<string | null>(null);
  const phoneLayout = useMobileViewport();
  const [expandedThreadMessageStateByThread, setExpandedThreadMessageStateByThread] = useState<Map<string, ThreadMessageExpansionState>>(() => new Map());
  const [pendingCollapsedThreadMessageId, setPendingCollapsedThreadMessageId] = useState<string | null>(null);
  const threadPanelRef = useRef<HTMLElement | null>(null);
  const threadScrollRef = useRef<HTMLDivElement | null>(null);
  const threadScrollContentRef = useRef<HTMLDivElement | null>(null);
  const threadMessageRefs = useRef(new Map<string, HTMLElement>());
  const threadScrollFrameRef = useRef<number | null>(null);
  const threadBottomSettleFrameRef = useRef<number | null>(null);
  const threadBottomPlacingRef = useRef(false);
  const threadBottomWrittenTopRef = useRef<number | null>(null);
  const threadBottomJumpGuardUntilRef = useRef(0);
  const lastBackToBottomPointerAtRef = useRef(0);
  const threadGeometryRef = useRef({ scrollHeight: 0, clientHeight: 0 });
  const shouldFollowThreadRef = useRef(true);
  const userThreadScrollUntilRef = useRef(0);
  const threadScrollMetricsRef = useRef({ scrollHeight: 0, scrollTop: 0, clientHeight: 0 });
  const threadScrollStateByThreadRef = useRef<Map<string, ThreadScrollState>>(new Map());
  const threadScrollAnchorRef = useRef<ThreadScrollAnchor | null>(null);
  const focusedThreadMessageScrollKeyRef = useRef<string | null>(null);
  const earlierRepliesRef = useRef<HTMLButtonElement | null>(null);
  const earlierRepliesAnchorRef = useRef<ThreadScrollAnchor | null>(null);
  const earlierRepliesScrollWriteRef = useRef<number | null>(null);
  const findScrollWriteRef = useRef<number | null>(null);
  const openLinkedAgentDetail = useEventCallback((handle: string) => {
    const agent = agents.find((candidate) => candidate.handle.toLowerCase() === handle.toLowerCase());
    if (agent) openAgentDetail(agent);
  });
  const isDm = channel?.kind === "dm";
  const agentsById = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents]);
  const dmAgent = isDm ? agentsById.get(channel?.dm_agent_id ?? "") ?? null : null;
  const activeThreadExpansionKey = activeRoot?.id ?? null;
  const expandedThreadMessageIds = useMemo(() => {
    if (!activeThreadExpansionKey) return new Set<string>();
    const entry = expandedThreadMessageStateByThread.get(activeThreadExpansionKey);
    if (!entry || Date.now() - entry.lastTouchedAt > THREAD_MESSAGE_EXPANSION_TTL_MS) return new Set<string>();
    return entry.messageIds;
  }, [activeThreadExpansionKey, expandedThreadMessageStateByThread]);

  useEffect(() => {
    setShowMobileThreadActions(false);
  }, [activeThreadExpansionKey]);
  const surfaceLabel = channel
    ? isDm
      ? `Thread in DM with @${dmAgent?.handle || "agent"}`
      : `Thread in #${channel.name}`
    : `${APP_DISPLAY_NAME} thread`;
  const threadMessages = useMemo(() => activeRoot ? [activeRoot, ...replies] : replies, [activeRoot, replies]);
  const { rows, referenceStore } = useMessageRows(threadMessages, messages, channels, agents, ownerProfile);
  const progressIndex = useMemo(() => indexProgress(agentActivities, agentRuns, agentWorkItems, agents),
    [agentActivities, agentRuns, agentWorkItems, agents]);
  const progressChannelId = activeRoot ? channel?.id ?? null : null;
  const progressThreadId = activeRoot?.id ?? null;
  const progress = useRetainedValue(useMemo(() => activeProgressByAgent(replies, progressIndex, progressChannelId, progressThreadId),
    [replies, progressIndex, progressChannelId, progressThreadId]));
  const threadMessageById = useMemo(() => new Map(threadMessages.map((message) => [message.id, message])), [threadMessages]);
  const channelNameById = useMemo(() => new Map(channels.map((value) => [value.id, value.name])), [channels]);

  function messageReferencePreviewItem(kind: MessageReferenceKind, id: string, token?: string): MessageReferencePreviewItem {
    const message = threadMessageById.get(id);
    if (!message) {
      return {
        key: `${kind}:${id}:${token ?? ""}`,
        kind,
        id,
        token,
        channelName: channel?.name ?? "unknown",
        senderName: "Message not found",
        preview: id,
        meta: "not loaded",
        missing: true,
      };
    }
    const replyCount = kind === "thread" ? replies.filter((reply) => reply.thread_root_id === id).length : 0;
    return {
      key: `${kind}:${id}:${token ?? ""}`,
      kind,
      id,
      token,
      channelName: channelNameById.get(message.channel_id) ?? channel?.name ?? "unknown",
      senderName: message.sender_name,
      preview: compactReferencePreview(message.body),
      meta: kind === "thread"
        ? `${replyCount} ${replyCount === 1 ? "reply" : "replies"} · ${formatTime(message.created_at)}`
        : formatTime(message.created_at),
    };
  }

  function referencePreviewItemsForText(text: string) {
    if (!text.includes("[[")) return [];
    return parseMessageReferences(text).map((reference) => (
      messageReferencePreviewItem(reference.kind, reference.id, reference.token)
    ));
  }

  const handleReferenceOpen = useEventCallback((sourceMessageId: string, reference: ResolvedMessageReference) => {
    if (reference.kind === "thread") {
      onReferenceThreadJump(sourceMessageId, reference.id);
      return;
    }
    onReferenceMessageJump(sourceMessageId, reference.id);
    targetMessageIntoView(reference.id);
  });

  const onRowAction = useEventCallback((message: Message, action: MessageRowAction) => {
    switch (action) {
      case "reference": insertMessageReference(message, "message"); break;
      case "save": onToggleMessageSaved(message, !savedMessageIds.has(message.id)); break;
      // On a phone a tap also shows the message's actions, so a second tap puts them away.
      case "focus": setTapFocusedMessageId((current) => phoneLayout && current === message.id ? null : message.id); break;
      case "copy-link": void copyMessageReference(message, "thread"); break;
      case "expand": toggleThreadMessageExpanded(message.id); break;
    }
  });
  const onRowMenu = useEventCallback((message: Message, x: number, y: number) => setMessageMenu({ message, x, y }));
  const onRowArtifact = useEventCallback(openArtifact);
  const observeWindowRowRef = useRef<(messageId: string, node: HTMLElement | null) => void>(() => {});
  const onRowMount = useEventCallback((messageId: string, node: HTMLElement | null) => {
    if (node) threadMessageRefs.current.set(messageId, node);
    else threadMessageRefs.current.delete(messageId);
    observeWindowRowRef.current(messageId, node);
  });
  const rowActions = useMemo<MessageRowActions>(() => ({
    referenceStore,
    onAction: onRowAction, onMenu: onRowMenu, onArtifact: onRowArtifact, onMount: onRowMount,
    onAgent: openLinkedAgentDetail, onReference: handleReferenceOpen,
  }), [onRowAction, onRowMenu, onRowArtifact, onRowMount, openLinkedAgentDetail, handleReferenceOpen, referenceStore]);

  function insertMessageReference(message: Message, kind: MessageReferenceKind) {
    const referenceId = kind === "thread" ? (message.thread_root_id ?? message.id) : message.id;
    setReplyDraft(appendMessageReferenceToken(replyDraft, kind, referenceId));
    setMessageMenu(null);
  }

  async function copyMessageReference(message: Message, kind: MessageReferenceKind) {
    const referenceId = kind === "thread" ? (message.thread_root_id ?? message.id) : message.id;
    await copyText(messageReferenceToken(kind, referenceId));
    setMessageMenu(null);
  }

  function targetMessageIntoView(messageId: string) {
    const element = threadMessageRefs.current.get(messageId);
    if (!element) return;
    stopFollowingThread();
    element.scrollIntoView({ block: "center" });
    setTapFocusedMessageId(messageId);
    window.requestAnimationFrame(() => {
      const scrollRoot = threadScrollRef.current;
      if (scrollRoot) rememberThreadScrollMetrics(scrollRoot);
    });
  }
  const lastReply = replies[replies.length - 1] ?? null;
  const collapsibleThreadMessageIds = useMemo(() => {
    const messages = activeRoot ? [activeRoot, ...replies] : replies;
    return messages
      .filter((message) => message.delivery_state !== "streaming" && shouldCollapseThreadMessage(message.body))
      .map((message) => message.id);
  }, [activeRoot, replies]);
  function isThreadScrollAtBottom(element: HTMLDivElement) {
    return threadScrollDistanceFromBottom(element) < 32;
  }

  function threadScrollDistanceFromBottom(element: HTMLDivElement) {
    return element.scrollHeight - element.scrollTop - element.clientHeight;
  }

  function rememberThreadScrollMetrics(element: HTMLDivElement) {
    const anchor = shouldFollowThreadRef.current ? null : captureThreadScrollAnchor(element);
    threadScrollMetricsRef.current = {
      scrollHeight: element.scrollHeight,
      scrollTop: element.scrollTop,
      clientHeight: element.clientHeight,
    };
    threadScrollAnchorRef.current = anchor;
    rememberThreadScrollState(activeRoot?.id ?? null, element, anchor);
  }

  function captureThreadScrollAnchor(element: HTMLDivElement): ThreadScrollAnchor | null {
    const containerTop = element.getBoundingClientRect().top;
    const candidates = element.querySelectorAll<HTMLElement>("article[data-message-id]");
    // Rows are in visual order. Inspect their outer boxes, never the skipped
    // Markdown descendants, and avoid walking thousands of rows on every scroll.
    let low = 0;
    let high = candidates.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (candidates[middle].getBoundingClientRect().bottom < containerTop) low = middle + 1;
      else high = middle;
    }
    const candidate = candidates[low];
    if (!candidate) return null;
    const topOffset = candidate.getBoundingClientRect().top - containerTop;
    const next = candidates[low + 1];
    if (topOffset < 0 && next) {
      const nextOffset = next.getBoundingClientRect().top - containerTop;
      if (Math.abs(nextOffset) < Math.abs(topOffset)) return { messageId: next.dataset.messageId!, topOffset: nextOffset };
    }
    return { messageId: candidate.dataset.messageId!, topOffset };
  }

  function restoreThreadScrollAnchor(remember = true) {
    const element = threadScrollRef.current;
    const anchor = threadScrollAnchorRef.current;
    if (!element || !anchor) return false;
    const anchorElement = threadMessageRefs.current.get(anchor.messageId);
    if (!anchorElement) return false;
    const nextTopOffset = anchorElement.getBoundingClientRect().top - element.getBoundingClientRect().top;
    const delta = nextTopOffset - anchor.topOffset;
    if (Math.abs(delta) > 0.5) {
      element.scrollTop += delta;
    }
    if (remember) rememberThreadScrollMetrics(element);
    return true;
  }

  function rememberThreadScrollState(threadId: string | null, element: HTMLDivElement | null, anchor: ThreadScrollAnchor | null) {
    if (!threadId || !element) return;
    const now = Date.now();
    touchTimedLruInPlace(
      threadScrollStateByThreadRef.current,
      threadId,
      {
        scrollHeight: element.scrollHeight,
        scrollTop: element.scrollTop,
        clientHeight: element.clientHeight,
        shouldFollow: shouldFollowThreadRef.current,
        anchor,
        lastTouchedAt: now,
      },
      now,
      THREAD_SCROLL_STATE_TTL_MS,
      THREAD_SCROLL_STATE_MAX_ENTRIES,
    );
  }

  function restoreThreadScrollState(threadId: string) {
    const element = threadScrollRef.current;
    if (!element) return false;
    const state = threadScrollStateByThreadRef.current.get(threadId);
    if (!state) return false;
    shouldFollowThreadRef.current = state.shouldFollow;
    if (state.shouldFollow) {
      scrollThreadToBottom({ immediate: true });
      setShowBackToBottom(false);
      return true;
    }
    cancelPendingThreadBottomScroll();
    threadBottomJumpGuardUntilRef.current = 0;
    userThreadScrollUntilRef.current = 0;
    const maxScrollTop = Math.max(0, element.scrollHeight - element.clientHeight);
    element.scrollTop = Math.min(state.scrollTop, maxScrollTop);
    threadScrollAnchorRef.current = state.anchor;
    if (!restoreThreadScrollAnchor()) rememberThreadScrollMetrics(element);
    setShowBackToBottom(Boolean(activeRoot) && !isThreadScrollAtBottom(element));
    return true;
  }

  function preserveThreadViewport() {
    if (shouldFollowThreadRef.current) {
      scrollThreadToBottom();
      return;
    }
    const element = threadScrollRef.current;
    if (!element) return;
    if (!restoreThreadScrollAnchor()) rememberThreadScrollMetrics(element);
  }

  function cancelPendingThreadBottomScroll() {
    if (threadScrollFrameRef.current !== null) {
      window.cancelAnimationFrame(threadScrollFrameRef.current);
      threadScrollFrameRef.current = null;
    }
    if (threadBottomSettleFrameRef.current !== null) {
      window.cancelAnimationFrame(threadBottomSettleFrameRef.current);
      threadBottomSettleFrameRef.current = null;
    }
    threadBottomPlacingRef.current = false;
    threadBottomWrittenTopRef.current = null;
  }

  function isUserScrollingThread() {
    return Date.now() < userThreadScrollUntilRef.current;
  }

  function isThreadJumpGuardActive() {
    return Date.now() < threadBottomJumpGuardUntilRef.current;
  }

  function stopFollowingThread(element = threadScrollRef.current) {
    threadBottomJumpGuardUntilRef.current = 0;
    userThreadScrollUntilRef.current = Date.now() + 650;
    shouldFollowThreadRef.current = false;
    cancelPendingThreadBottomScroll();
    if (element) rememberThreadScrollMetrics(element);
  }

  function isPointerOnThreadScrollbar(event: ReactPointerEvent<HTMLDivElement>) {
    const element = event.currentTarget;
    const scrollbarWidth = element.offsetWidth - element.clientWidth;
    if (scrollbarWidth <= 0) return false;
    return event.clientX >= element.getBoundingClientRect().right - scrollbarWidth - 2;
  }

  function writeThreadScrollBottom(element: HTMLDivElement) {
    // Always read live geometry at the write boundary: cached ResizeObserver
    // height can still belong to the 2-reply preview or pre-hydration layout.
    const bottom = Math.max(0, element.scrollHeight - element.clientHeight);
    if (Math.abs(element.scrollTop - bottom) > 0.5) {
      element.scrollTop = bottom;
    }
    threadBottomWrittenTopRef.current = element.scrollTop;
    threadScrollMetricsRef.current = {
      scrollHeight: element.scrollHeight,
      scrollTop: element.scrollTop,
      clientHeight: element.clientHeight,
    };
  }

  function settleThreadScrollBottom(pass = 0, stableFrames = 0) {
    const element = threadScrollRef.current;
    if (!element || !shouldFollowThreadRef.current) {
      threadBottomPlacingRef.current = false;
      threadBottomWrittenTopRef.current = null;
      return;
    }
    threadBottomPlacingRef.current = true;
    writeThreadScrollBottom(element);
    if (threadBottomSettleFrameRef.current !== null) {
      window.cancelAnimationFrame(threadBottomSettleFrameRef.current);
      threadBottomSettleFrameRef.current = null;
    }
    threadBottomSettleFrameRef.current = window.requestAnimationFrame(() => {
      threadBottomSettleFrameRef.current = null;
      const current = threadScrollRef.current;
      if (!current || !shouldFollowThreadRef.current) {
        threadBottomPlacingRef.current = false;
        threadBottomWrittenTopRef.current = null;
        return;
      }
      const distance = threadScrollDistanceFromBottom(current);
      // content-visibility and windowed rows may expand across several frames
      // once scrolled into view; keep settling until two frames agree at bottom.
      if (distance > 1 && pass < THREAD_BOTTOM_SETTLE_PASSES) {
        settleThreadScrollBottom(pass + 1, 0);
        return;
      }
      if (distance <= 1 && stableFrames < 1 && pass < THREAD_BOTTOM_SETTLE_PASSES) {
        settleThreadScrollBottom(pass + 1, stableFrames + 1);
        return;
      }
      threadBottomPlacingRef.current = false;
      threadBottomWrittenTopRef.current = null;
      setShowBackToBottom(false);
      rememberThreadScrollMetrics(current);
    });
  }

  function scrollThreadToBottom(options?: { immediate?: boolean; arrestMomentum?: boolean; guardMs?: number }) {
    if (options?.guardMs) {
      threadBottomJumpGuardUntilRef.current = Date.now() + options.guardMs;
    }
    if (options?.immediate) {
      cancelPendingThreadBottomScroll();
      const element = threadScrollRef.current;
      if (!element || !shouldFollowThreadRef.current) return;
      if (options.arrestMomentum) stopScrollMomentum(element);
      settleThreadScrollBottom(0, 0);
      return;
    }
    threadBottomPlacingRef.current = true;
    if (threadScrollFrameRef.current !== null) return;
    threadScrollFrameRef.current = window.requestAnimationFrame(() => {
      threadScrollFrameRef.current = null;
      settleThreadScrollBottom(0, 0);
    });
  }

  function handleThreadScroll() {
    const element = threadScrollRef.current;
    if (!element) return;
    const atBottom = isThreadScrollAtBottom(element);
    const layoutChanged =
      threadScrollMetricsRef.current.scrollHeight !== element.scrollHeight
      || threadScrollMetricsRef.current.clientHeight !== element.clientHeight;
    const userScrolling = isUserScrollingThread();
    const inJumpGuard = isThreadJumpGuardActive();
    const reachedScrollEnd = Math.abs(threadScrollDistanceFromBottom(element)) <= 1;

    if (threadBottomPlacingRef.current && shouldFollowThreadRef.current) {
      const writtenTop = threadBottomWrittenTopRef.current;
      if (inJumpGuard) {
        if (!atBottom) writeThreadScrollBottom(element);
        setShowBackToBottom(false);
        return;
      }
      if (writtenTop !== null && Math.abs(element.scrollTop - writtenTop) <= 1) {
        threadScrollMetricsRef.current = {
          scrollHeight: element.scrollHeight,
          scrollTop: element.scrollTop,
          clientHeight: element.clientHeight,
        };
        setShowBackToBottom(false);
        return;
      }
      if (layoutChanged && !userScrolling) {
        // Thread page hydration or lazy rows expanded scrollHeight mid-placement;
        // let the active settle loop finish reaching the new bottom.
        threadScrollMetricsRef.current = {
          scrollHeight: element.scrollHeight,
          scrollTop: element.scrollTop,
          clientHeight: element.clientHeight,
        };
        setShowBackToBottom(false);
        return;
      }
    } else if (inJumpGuard && shouldFollowThreadRef.current && !atBottom) {
      // A trailing native momentum scroll arrived right after clicking Jump to latest.
      scrollThreadToBottom({ immediate: true });
      setShowBackToBottom(false);
      return;
    }

    let shouldShowBackToBottom = Boolean(activeRoot) && !atBottom && !shouldFollowThreadRef.current;
    if (atBottom && (!userScrolling || reachedScrollEnd)) {
      userThreadScrollUntilRef.current = 0;
      shouldFollowThreadRef.current = true;
      shouldShowBackToBottom = false;
    } else if (!atBottom && shouldFollowThreadRef.current && !layoutChanged) {
      shouldFollowThreadRef.current = false;
      cancelPendingThreadBottomScroll();
      shouldShowBackToBottom = Boolean(activeRoot);
    } else if (!atBottom && layoutChanged && shouldFollowThreadRef.current && !userScrolling) {
      shouldShowBackToBottom = false;
      scrollThreadToBottom();
    } else if (!atBottom && layoutChanged) {
      shouldShowBackToBottom = Boolean(activeRoot);
    }
    setShowBackToBottom((current) => current === shouldShowBackToBottom ? current : shouldShowBackToBottom);
    // The scroll that placed earlier replies keeps their anchor: the rows just
    // inserted have not rendered at full height yet, so a new anchor among
    // them would drift as they settle.
    const placedEarlierReplies = earlierRepliesScrollWriteRef.current !== null
      && Math.abs(element.scrollTop - earlierRepliesScrollWriteRef.current) <= 1;
    earlierRepliesScrollWriteRef.current = null;
    if (placedEarlierReplies) {
      threadScrollMetricsRef.current = { scrollHeight: element.scrollHeight, scrollTop: element.scrollTop, clientHeight: element.clientHeight };
    } else {
      rememberThreadScrollMetrics(element);
    }
    // A find match placed near the top must not pull in a page that would
    // push it out of view; scrolling from there loads earlier replies as usual.
    const placedFindMatch = findScrollWriteRef.current !== null
      && Math.abs(element.scrollTop - findScrollWriteRef.current) <= 1;
    findScrollWriteRef.current = null;
    if (loadingEarlierReplies) rememberEarlierRepliesAnchor(element);
    else if (!shouldFollowThreadRef.current && !placedFindMatch) loadEarlierRepliesWhenNear(element);
  }

  // Scrolling up loads the previous page while it is still a screen away.
  // Rows render lazily, so the scroll height changes as the reader scrolls up;
  // that is why this checks distance, not the scroll direction.
  function loadEarlierRepliesWhenNear(element: HTMLDivElement) {
    const marker = earlierRepliesRef.current;
    if (!hasEarlierReplies || loadingEarlierReplies || !marker) return;
    const viewportTop = element.getBoundingClientRect().top;
    if (marker.getBoundingClientRect().bottom < viewportTop - element.clientHeight) return;
    rememberEarlierRepliesAnchor(element);
    onLoadEarlierReplies();
  }

  // Earlier replies go in above the oldest loaded reply. Keep that reply where
  // it is: the general anchor can be the root, which stays above the insert.
  function rememberEarlierRepliesAnchor(element: HTMLDivElement) {
    const firstReply = replies[0] ? threadMessageRefs.current.get(replies[0].id) : null;
    earlierRepliesAnchorRef.current = firstReply && replies[0]
      ? { messageId: replies[0].id, topOffset: firstReply.getBoundingClientRect().top - element.getBoundingClientRect().top }
      : null;
  }

  function showEarlierReplies() {
    stopFollowingThread();
    const element = threadScrollRef.current;
    if (element) rememberEarlierRepliesAnchor(element);
    onLoadEarlierReplies();
  }

  function handleThreadWheel(event: ReactWheelEvent<HTMLDivElement>) {
    if (event.deltaY >= 0) return;
    // Ignore residual trackpad inertia right after an explicit Jump to latest click.
    if (isThreadJumpGuardActive()) return;
    stopFollowingThread();
  }

  function handleThreadPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (!isPointerOnThreadScrollbar(event)) return;
    stopFollowingThread(event.currentTarget);
  }

  function handleThreadTouchStart() {
    // A deliberate new touch on the scroller ends any active jump-to-bottom guard.
    threadBottomJumpGuardUntilRef.current = 0;
  }

  function handleThreadTouchMove() {
    stopFollowingThread();
  }

  function handleThreadContentLoad() {
    preserveThreadViewport();
  }

  function returnThreadToBottom() {
    userThreadScrollUntilRef.current = 0;
    shouldFollowThreadRef.current = true;
    setShowBackToBottom(false);
    if (focusedMessageId) {
      focusedThreadMessageScrollKeyRef.current = `${activeRoot?.id ?? "none"}:${focusedMessageId}`;
      onClearFocusedMessage?.();
    }
    scrollThreadToBottom({
      immediate: true,
      arrestMomentum: true,
      guardMs: THREAD_JUMP_TO_BOTTOM_GUARD_MS,
    });
  }

  function handleBackToBottomPointerDown(event: ReactPointerEvent<HTMLButtonElement>) {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    lastBackToBottomPointerAtRef.current = Date.now();
    returnThreadToBottom();
  }

  function handleBackToBottomClick() {
    if (Date.now() - lastBackToBottomPointerAtRef.current < 400) return;
    returnThreadToBottom();
  }

  useEffect(() => {
    setMessageMenu(null);
    setTapFocusedMessageId(null);
    setPendingCollapsedThreadMessageId(null);
  }, [activeRoot?.id]);

  useEffect(() => {
    const now = Date.now();
    setExpandedThreadMessageStateByThread((current) => {
      const touched = new Map(current);
      if (activeThreadExpansionKey) {
        const entry = touched.get(activeThreadExpansionKey);
        if (entry && now - entry.lastTouchedAt <= THREAD_MESSAGE_EXPANSION_TTL_MS) {
          touchTimedLruInPlace(
            touched,
            activeThreadExpansionKey,
            { messageIds: entry.messageIds, lastTouchedAt: now },
            now,
            THREAD_MESSAGE_EXPANSION_TTL_MS,
            THREAD_MESSAGE_EXPANSION_MAX_ENTRIES,
          );
          return touched;
        }
      }
      return pruneTimedLruInPlace(
        touched,
        now,
        THREAD_MESSAGE_EXPANSION_TTL_MS,
        THREAD_MESSAGE_EXPANSION_MAX_ENTRIES,
      ) ? touched : current;
    });
  }, [activeThreadExpansionKey]);

  useEffect(() => {
    if (!pendingCollapsedThreadMessageId) return;
    const frameId = window.requestAnimationFrame(() => {
      threadMessageRefs.current.get(pendingCollapsedThreadMessageId)?.scrollIntoView({
        block: "start",
        behavior: "smooth",
      });
      const element = threadScrollRef.current;
      if (element) rememberThreadScrollMetrics(element);
      setPendingCollapsedThreadMessageId(null);
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [expandedThreadMessageIds, pendingCollapsedThreadMessageId]);

  useEffect(() => () => {
    cancelPendingThreadBottomScroll();
  }, []);

  useEffect(() => {
    const root = threadScrollRef.current;
    const content = threadScrollContentRef.current;
    if (!root || !content) return;
    return observeScrollGeometry(root, content, (geometry, viewportOnly) => {
      threadGeometryRef.current = geometry;
      // A viewport that only changed height (the reply box grew, the mention
      // list opened) leaves a reader's place alone, but a followed thread
      // stays on its latest reply. WebKit does not keep it there by itself.
      if (shouldFollowThreadRef.current) scrollThreadToBottom();
      else if (!viewportOnly) restoreThreadScrollAnchor(false);
    });
  }, [activeRoot?.id]);

  useLayoutEffect(() => {
    cancelPendingThreadBottomScroll();
    threadBottomJumpGuardUntilRef.current = 0;
    userThreadScrollUntilRef.current = 0;
    threadGeometryRef.current = { scrollHeight: 0, clientHeight: 0 };
    threadScrollMetricsRef.current = { scrollHeight: 0, scrollTop: 0, clientHeight: 0 };
    threadScrollAnchorRef.current = null;
    if (!activeRoot?.id) {
      shouldFollowThreadRef.current = true;
      setShowBackToBottom(false);
      return;
    }
    if (restoreThreadScrollState(activeRoot.id)) return;
    shouldFollowThreadRef.current = true;
    setShowBackToBottom(false);
    scrollThreadToBottom({ immediate: true });
  }, [activeRoot?.id]);

  useLayoutEffect(() => {
    // While the user has jumped to a referenced message, don't auto-follow to
    // bottom — otherwise each reply/agent-activity update yanks them back down.
    if (focusedMessageId) return;
    preserveThreadViewport();
  }, [activeRoot?.id, focusedMessageId, activeRoot?.updated_at, loadedReplyStart, replies.length, lastReply?.id, lastReply?.updated_at, lastReply?.delivery_state]);

  const firstReplyId = replies[0]?.id ?? null;
  useLayoutEffect(() => {
    const anchor = earlierRepliesAnchorRef.current;
    if (!anchor || anchor.messageId === firstReplyId) return;
    earlierRepliesAnchorRef.current = null;
    if (shouldFollowThreadRef.current || !threadMessageRefs.current.has(anchor.messageId)) return;
    threadScrollAnchorRef.current = anchor;
    restoreThreadScrollAnchor(false);
    earlierRepliesScrollWriteRef.current = threadScrollRef.current?.scrollTop ?? null;
  }, [firstReplyId]);

  useLayoutEffect(() => {
    // A failed or empty load must not leave the anchor for a later change.
    if (!loadingEarlierReplies) earlierRepliesAnchorRef.current = null;
  }, [loadingEarlierReplies]);

  useLayoutEffect(() => {
    if (!focusedMessageId) {
      focusedThreadMessageScrollKeyRef.current = null;
      return;
    }
    const focusedScrollKey = `${activeRoot?.id ?? "none"}:${focusedMessageId}`;
    if (focusedThreadMessageScrollKeyRef.current === focusedScrollKey) return;
    let frameId = 0;
    let settleFrameId = 0;
    let attemptsRemaining = 6;
    function scrollFocusedThreadMessage() {
      const scrollRoot = threadScrollRef.current;
      const element = scrollRoot?.querySelector<HTMLElement>(`[data-message-id="${focusedMessageId}"]`);
      if (element) {
        focusedThreadMessageScrollKeyRef.current = focusedScrollKey;
        // Detach from bottom-follow so the jump target stays put once focus clears.
        stopFollowingThread();
        element.scrollIntoView({ block: "center" });
        settleFrameId = window.requestAnimationFrame(() => {
          const currentScrollRoot = threadScrollRef.current;
          if (currentScrollRoot) rememberThreadScrollMetrics(currentScrollRoot);
        });
        return;
      }
      // The target reply may render a few frames later (channel hydration,
      // freshly merged historical messages) — retry before giving up.
      if (attemptsRemaining <= 0) return;
      attemptsRemaining -= 1;
      frameId = window.requestAnimationFrame(scrollFocusedThreadMessage);
    }
    scrollFocusedThreadMessage();
    return () => {
      if (frameId) window.cancelAnimationFrame(frameId);
      if (settleFrameId) window.cancelAnimationFrame(settleFrameId);
    };
  }, [activeRoot?.id, focusedMessageId, replies.length, lastReply?.id, lastReply?.updated_at, lastReply?.delivery_state]);

  async function copyMessageMarkdown(message: Message) {
    await copyText(messageToMarkdown(message, surfaceLabel));
    setMessageMenu(null);
  }


  function setActiveThreadExpandedMessageIds(nextMessageIds: Set<string>) {
    if (!activeThreadExpansionKey) return;
    setExpandedThreadMessageStateByThread((current) => {
      const now = Date.now();
      const next = pruneThreadMessageExpansionState(current, now);
      touchTimedLruInPlace(
        next,
        activeThreadExpansionKey,
        { messageIds: nextMessageIds, lastTouchedAt: now },
        now,
        THREAD_MESSAGE_EXPANSION_TTL_MS,
        THREAD_MESSAGE_EXPANSION_MAX_ENTRIES,
      );
      return next;
    });
  }

  function updateActiveThreadExpandedMessageIds(updater: (current: Set<string>) => Set<string>) {
    if (!activeThreadExpansionKey) return;
    setExpandedThreadMessageStateByThread((current) => {
      const now = Date.now();
      const currentEntry = current.get(activeThreadExpansionKey);
      const currentMessageIds = currentEntry && now - currentEntry.lastTouchedAt <= THREAD_MESSAGE_EXPANSION_TTL_MS
        ? currentEntry.messageIds
        : new Set<string>();
      const nextMessageIds = updater(currentMessageIds);
      const next = pruneThreadMessageExpansionState(current, now);
      touchTimedLruInPlace(
        next,
        activeThreadExpansionKey,
        { messageIds: nextMessageIds, lastTouchedAt: now },
        now,
        THREAD_MESSAGE_EXPANSION_TTL_MS,
        THREAD_MESSAGE_EXPANSION_MAX_ENTRIES,
      );
      return next;
    });
  }

  function toggleThreadMessageExpanded(messageId: string) {
    if (expandedThreadMessageIds.has(messageId)) {
      stopFollowingThread();
      setPendingCollapsedThreadMessageId(messageId);
    }
    updateActiveThreadExpandedMessageIds((current) => {
      const next = new Set(current);
      if (next.has(messageId)) next.delete(messageId);
      else next.add(messageId);
      return next;
    });
  }

  const threadFind = useThreadFind({
    threadId: activeRoot?.id ?? null,
    viewportRef: threadScrollRef,
    contentRef: threadScrollContentRef,
    loadedReplyStart,
    findUnloaded: onFindUnloadedReplies,
    revealReply: async (threadId, seq) => {
      // Earlier replies load above the view; stay put until the match scrolls in.
      stopFollowingThread();
      await onLoadRepliesSince(threadId, seq);
    },
    expandMessage: (messageId) => updateActiveThreadExpandedMessageIds((current) => (
      current.has(messageId) ? current : new Set(current).add(messageId)
    )),
    scrollToMatch: scrollThreadToFindMatch,
  });
  const pinnedReplyWindowIds = useMemo(
    () => [focusedMessageId, tapFocusedMessageId],
    [focusedMessageId, tapFocusedMessageId],
  );
  const replyWindow = useMessageWindow({
    scopeKey: activeRoot?.id ?? null,
    enabled: Boolean(activeRoot) && !threadFind.open,
    messages: replies,
    viewportRef: threadScrollRef,
    anchorMessageId: focusedMessageId,
    pinnedIds: pinnedReplyWindowIds,
    expandedIds: expandedThreadMessageIds,
  });
  observeWindowRowRef.current = replyWindow.observeRow;
  const handledFindRequestRef = useRef(findRequest);
  useEffect(() => {
    if (handledFindRequestRef.current === findRequest) return;
    handledFindRequestRef.current = findRequest;
    if (activeRoot) threadFind.openFind();
  }, [findRequest]);

  /** Scrolls a find match to the middle of the view unless it is already in view below the find bar. */
  function scrollThreadToFindMatch(range: Range) {
    const element = threadScrollRef.current;
    if (!element) return true;
    const match = range.getBoundingClientRect();
    const view = element.getBoundingClientRect();
    if (match.height > 0 && match.top >= view.top + THREAD_FIND_BAR_CLEARANCE && match.bottom <= view.bottom - 16) return true;
    stopFollowingThread(element);
    element.scrollTop += match.top - view.top - (element.clientHeight - match.height) / 2;
    findScrollWriteRef.current = element.scrollTop;
    rememberThreadScrollMetrics(element);
    return false;
  }

  async function exportThreadVectorImage() {
    const threadPanel = threadPanelRef.current;
    if (!activeRoot || !threadPanel) return;
    const previousExpandedMessageIds = new Set(expandedThreadMessageIds);
    const shouldTemporarilyExpand = collapsibleThreadMessageIds.some((messageId) => !previousExpandedMessageIds.has(messageId));
    if (shouldTemporarilyExpand) {
      setPendingCollapsedThreadMessageId(null);
      setActiveThreadExpandedMessageIds(new Set(collapsibleThreadMessageIds));
      await waitForNextFrame();
      await waitForNextFrame();
    }
    try {
      openGeneratedFileSheet(await renderThreadPanelSvg(threadPanel, surfaceLabel));
    } finally {
      if (shouldTemporarilyExpand) setActiveThreadExpandedMessageIds(previousExpandedMessageIds);
    }
  }

  const activeTaskAssignee = activeTask
    ? agentsById.get(activeTask.assignee_id ?? "") ?? null
    : null;
  const taskAssigneeOptions = channelAgents.length > 0 ? channelAgents : agents;
  const mentionAgents = useMemo(
    () => mentionableAgentsForChannel(channel, agents, channelAgents),
    [agents, channel, channelAgents],
  );
  const taskWorkItems = activeTask
    ? agentWorkItems
        .filter((item) => item.task_id === activeTask.id)
        .sort((left, right) => new Date(right.created_at).getTime() - new Date(left.created_at).getTime())
    : [];
  const taskRunIds = new Set(taskWorkItems.map((item) => item.run_id).filter(Boolean));
  const taskActivities = activeTask
    ? agentActivities
        .filter((activity) =>
          (activity.run_id && taskRunIds.has(activity.run_id)) ||
          metadataString(activity.metadata, "task_id") === activeTask.id)
        .filter((activity) => !isNoisyTaskActivity(activity))
        .sort((left, right) => new Date(right.created_at).getTime() - new Date(left.created_at).getTime())
        .slice(0, 12)
    : [];
  const latestFinishedTaskWorkItem = taskWorkItems.find((item) => ["done", "failed", "cancelled", "silent"].includes(item.status));
  const activeTaskGithubResource = useMemo(
    () => githubResourceFromUrl(activeTask?.github_url),
    [activeTask?.github_url],
  );
  const showTaskReviewActions = Boolean(activeTask && activeTask.status === "in_review" && latestFinishedTaskWorkItem?.status === "done");

  const surfaceBackLabel = isDm ? "Back to direct message" : "Back to channel";
  const surfacePillText = channel ? (isDm ? `@${dmAgent?.handle || "agent"}` : channel.name) : "channel";
  const surfacePillTooltip = channel
    ? (isDm ? `Back to @${dmAgent?.handle || "agent"} (Esc)` : `Back to #${channel.name} (Esc)`)
    : "Back to channel (Esc)";

  return (
    <aside className={`thread ${focusHeader ? "thread-focus-mode" : "thread-split-mode"}`} ref={threadPanelRef}>
      <button
        className="thread-resize-handle"
        aria-label="Resize thread panel"
        onPointerDown={onResizeStart}
      />
      <header>
        <IconButton
          className="thread-mobile-back"
          onClick={onClose}
          label={surfaceBackLabel}
        >
          <ArrowLeft size={18} />
        </IconButton>
        {focusHeader ? (
          <div className="thread-focus-nav">
            {navigateBack && navigateForward && (
              <div className="desktop-history-controls" aria-label="Navigation history">
                <button
                  type="button"
                  className="desktop-history-button"
                  aria-label="Go back"
                  title="Back"
                  disabled={!canNavigateBack}
                  onClick={navigateBack}
                >
                  <ArrowLeft size={17} />
                </button>
                <button
                  type="button"
                  className="desktop-history-button"
                  aria-label="Go forward"
                  title="Forward"
                  disabled={!canNavigateForward}
                  onClick={navigateForward}
                >
                  <ArrowRight size={17} />
                </button>
              </div>
            )}
            <button
              type="button"
              className="thread-channel-back"
              aria-label={surfaceBackLabel}
              title={surfacePillTooltip}
              onClick={() => (onReturnToChannel ? onReturnToChannel(activeRoot?.id ?? null) : onClose())}
            >
              <ArrowLeft size={14} aria-hidden="true" />
              <span className="thread-channel-back-target">
                {!isDm && <Hash size={13} aria-hidden="true" />}
                <span>{surfacePillText}</span>
              </span>
            </button>
            <span className="thread-breadcrumb-sep" aria-hidden="true">/</span>
            <h2 className="thread-breadcrumb-title">
              <span>
                {activeTopic?.custom_title
                  ? activeTopic.title
                  : activeTaskGithubResource
                    ? `${activeTaskGithubResource.kind === "pull" ? "PR" : "Issue"} #${activeTaskGithubResource.number}`
                    : activeTask
                      ? `Task #${activeTask.number}`
                      : "Thread"}
              </span>
              {replyCount > 0 && (
                <span className="thread-breadcrumb-count">
                  {replyCount} {replyCount === 1 ? "reply" : "replies"}
                </span>
              )}
            </h2>
          </div>
        ) : (
          <div className="thread-title">
            <span className="hash-card thread-title-card" aria-hidden="true">
              <MessageSquare size={21} />
            </span>
            <h2>
              Thread <span>{channel ? isDm ? `- @${dmAgent?.handle || "agent"}` : `- #${channel.name}` : "- no channel"}</span>
            </h2>
          </div>
        )}
        {desktopHeaderSlot && <div className="thread-desktop-fleet">{desktopHeaderSlot}</div>}
        {mobileHeaderSlot}
        <span className="thread-mobile-actions">
          <IconButton
            className="thread-mobile-actions-trigger"
            label="Thread options"
            aria-expanded={showMobileThreadActions}
            onClick={() => setShowMobileThreadActions((current) => !current)}
          >
            <MoreHorizontal size={18} />
          </IconButton>
          {showMobileThreadActions && (
            <span className="thread-mobile-actions-menu" role="menu" aria-label="Thread options">
              {activeRoot && onTogglePinTopic && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setShowMobileThreadActions(false);
                    onTogglePinTopic(activeRoot.id, !activeTopic?.pinned);
                  }}
                >
                  {activeTopic?.pinned ? <PinOff size={18} /> : <Pin size={18} />}
                  <span>{activeTopic?.pinned ? "Unpin topic" : "Pin to Topics"}</span>
                </button>
              )}
              {activeRoot && onToggleArchiveTopic && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setShowMobileThreadActions(false);
                    onToggleArchiveTopic(activeRoot.id, !activeTopic?.is_archived);
                  }}
                >
                  {activeTopic?.is_archived ? <ArchiveRestore size={18} /> : <Archive size={18} />}
                  <span>{activeTopic?.is_archived ? "Restore topic" : "Archive topic"}</span>
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                disabled={!activeRoot}
                onClick={() => {
                  setShowMobileThreadActions(false);
                  threadFind.openFind();
                }}
              >
                <Search size={18} />
                <span>Find in thread</span>
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={!activeRoot}
                onClick={() => {
                  setShowMobileThreadActions(false);
                  exportThreadVectorImage();
                }}
              >
                <FileImage size={18} />
                <span>Save as image</span>
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={!activeRoot}
                onClick={() => {
                  setShowMobileThreadActions(false);
                  if (activeRoot) onLocateRoot(activeRoot);
                }}
              >
                <Crosshair size={18} />
                <span>{isDm ? "Show in chat" : "Show in channel"}</span>
              </button>
            </span>
          )}
        </span>
        <span className="thread-header-actions">
          {activeRoot && onTogglePinTopic && (
            <IconButton
              className={`thread-topic-pin ${activeTopic?.pinned ? "active" : ""}`}
              onClick={() => onTogglePinTopic(activeRoot.id, !activeTopic?.pinned)}
              aria-pressed={Boolean(activeTopic?.pinned)}
              data-tooltip={activeTopic?.pinned ? "Unpin topic" : "Pin to Topics"}
              label={activeTopic?.pinned ? "Unpin topic" : "Pin to Topics"}
            >
              {activeTopic?.pinned ? <PinOff size={17} /> : <Pin size={17} />}
            </IconButton>
          )}
          <IconButton
            className="thread-find-toggle"
            onClick={() => (threadFind.open ? threadFind.close() : threadFind.openFind())}
            disabled={!activeRoot}
            aria-pressed={threadFind.open}
            data-tooltip="Find in thread (⌘F)"
            label="Find in thread"
          >
            <Search size={18} />
          </IconButton>
          <IconButton
            className="thread-export-svg"
            onClick={exportThreadVectorImage}
            aria-disabled={!activeRoot}
            data-tooltip="Save as image"
            title="Save as image"
            label="Save as image"
          >
            <FileImage size={18} />
          </IconButton>
          {!focusHeader && (
            <IconButton
              className="thread-locate-root"
              onClick={() => {
                if (activeRoot) onLocateRoot(activeRoot);
              }}
              disabled={!activeRoot}
              data-tooltip={isDm ? "Show in chat" : "Show in channel"}
              label={isDm ? "Show in chat" : "Show in channel"}
            >
              <Crosshair size={18} />
            </IconButton>
          )}
          <button
            type="button"
            className="thread-layout-toggle"
            onClick={onToggleExpanded}
            aria-pressed={expanded}
            aria-label={expanded ? "Split view" : "Focus thread"}
            title={expanded ? "Show channel and thread side by side" : "Hide channel and read thread full width"}
          >
            {expanded ? <Columns2 size={15} aria-hidden="true" /> : <Maximize2 size={14} aria-hidden="true" />}
            <span>{expanded ? "Split" : "Focus"}</span>
          </button>
          {!focusHeader && (
            <IconButton className="thread-close" onClick={onClose} label="Close thread"><X size={18} /></IconButton>
          )}
        </span>
      </header>

      <section className="thread-focus">
        <div className={threadFind.open ? "thread-scroll-shell finding" : "thread-scroll-shell"}>
          <div
            className={`thread-top-overlay${threadFind.open && activeRoot ? " finding" : ""}${progress.length > 0 ? " has-progress" : ""}`}
          >
            <div className="thread-progress-layer">
              <ActivityProgressDock
                progress={progress}
                onOpenWorkItem={openWorkItem}
                onLoadActivityHistory={loadActivityHistory}
              />
            </div>
            {threadFind.open && activeRoot && <ThreadFindBar find={threadFind} />}
          </div>
          <div
            ref={threadScrollRef}
            className="thread-scroll"
            onScroll={handleThreadScroll}
            onWheelCapture={handleThreadWheel}
            onPointerDownCapture={handleThreadPointerDown}
            onTouchStartCapture={handleThreadTouchStart}
            onTouchMoveCapture={handleThreadTouchMove}
            onLoadCapture={handleThreadContentLoad}
          >
            <div ref={threadScrollContentRef} className="thread-scroll-content">
            {activeRoot && <MessageRow
              key={activeRoot.id} data={rows[activeRoot.id]} actions={rowActions} variant="thread-root" dateDivider
              saved={savedMessageIds.has(activeRoot.id)} expanded={expandedThreadMessageIds.has(activeRoot.id)}
              jumpFocused={focusedMessageId === activeRoot.id} tapFocused={tapFocusedMessageId === activeRoot.id}
              tapActions={phoneLayout && tapFocusedMessageId === activeRoot.id}
              showImageThumbnails={showImageThumbnails}
            />}

          {activeTask && (
            <section className="thread-task-card">
              <div className="task-card-head">
                <span>
                  {activeTaskGithubResource
                    ? `${activeTaskGithubResource.kind === "pull" ? "Pull Request" : "Issue"} #${activeTaskGithubResource.number}`
                    : `Task #${activeTask.number}`}
                </span>
                {activeTaskGithubResource ? (
                  <strong className={`topic-github-pill state-${(activeTopic?.github_state ?? "open").toLowerCase()}`}>
                    {githubStateLabel(activeTopic?.github_state ?? "open")}
                  </strong>
                ) : (
                  <strong>{taskStatusLabel(activeTask.status)}</strong>
                )}
              </div>
              {activeTaskGithubResource && onOpenGithubResource && (
                <button
                  type="button"
                  className="task-card-github"
                  title={`Open ${activeTaskGithubResource.kind === "pull" ? "pull request" : "issue"} #${activeTaskGithubResource.number} in the GitHub tab: author, merged pull requests and code lines`}
                  onClick={() => onOpenGithubResource(activeTask.channel_id, activeTaskGithubResource)}
                >
                  <Github size={14} aria-hidden="true" />
                  <span>{activeTaskGithubResource.kind === "pull" ? "PR" : "Issue"} #{activeTaskGithubResource.number} in GitHub tab</span>
                </button>
              )}
              <input
                value={taskTitleDrafts[activeTask.id] ?? activeTask.title}
                onChange={(event) => setTaskTitleDraft(activeTask, event.target.value)}
                onBlur={() => saveTaskTitle(activeTask)}
                onKeyDown={(event) => {
                  if (isImeComposing(event)) return;
                  if (event.key === "Enter") saveTaskTitle(activeTask);
                }}
              />
              {!activeTaskGithubResource && (
                <>
                  <TaskAssigneePicker
                    agents={taskAssigneeOptions}
                    assignee={activeTaskAssignee}
                    disabled={activeTask.status === "done"}
                    done={activeTask.status === "done"}
                    onChange={(agentId) => claimTask(activeTask, agentId)}
                    taskNumber={activeTask.number}
                  />
                  <div className="status-row">
                    {TASK_STATUSES.map((status) => (
                      <button
                        type="button"
                        key={status}
                        className={activeTask.status === status ? "active" : ""}
                        data-state={status}
                        onClick={() => updateTaskStatus(activeTask, status)}
                      >
                        {taskStatusLabel(status)}
                      </button>
                    ))}
                  </div>
                  {showTaskReviewActions && (
                    <div className="task-review-actions" aria-label={`Review task #${activeTask.number}`}>
                      <button type="button" onClick={() => updateTaskStatus(activeTask, "done")}>
                        <CheckCircle2 size={15} /> Done
                      </button>
                      <button type="button" onClick={() => updateTaskStatus(activeTask, "in_progress")}>
                        <RotateCcw size={15} /> Needs more work
                      </button>
                    </div>
                  )}
                </>
              )}
              <div className="task-execution-panel">
                <div className="task-execution-head">
                  <strong>Progress</strong>
                  <span>{taskActivities.length || taskWorkItems.length ? `${taskActivities.length || taskWorkItems.length} steps` : "Not started"}</span>
                </div>
                {taskActivities.length > 0 ? (
                  <div className="task-execution-timeline">
                    {taskActivities.map((activity) => {
                      const detail = activityDetailText(activity);
                      return (
                        <div className="task-execution-row" key={activity.id}>
                          <time>{formatClockTime(activity.created_at)}</time>
                          <span className="activity-dot" data-kind={activity.kind} data-status={activity.status} />
                          <div>
                            <strong>{taskActivityLabel(activity)}</strong>
                            <small>{activity.agent_handle ? `@${activity.agent_handle}` : "Lantor"} · {activity.status}</small>
                            {detail && <p>{detail}</p>}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : taskWorkItems.length > 0 ? (
                  <div className="task-execution-timeline">
                    {taskWorkItems.slice(0, 6).map((item) => (
                      <div className="task-execution-row" key={item.id}>
                        <time>{formatClockTime(item.created_at)}</time>
                        <span className="activity-dot" data-kind="task" data-status={item.status === "failed" ? "error" : item.status === "done" ? "success" : "active"} />
                        <div>
                          <strong>{item.title}</strong>
                          <small>@{item.agent_handle} · {item.status}</small>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="task-execution-empty">Assign an agent to start.</p>
                )}
              </div>
            </section>
          )}

          {activeRoot && (
            <div className="thread-replies-divider" aria-label="Beginning of replies">
              <span />
              <div>
                                <small>{replyCount} {replyCount === 1 ? "reply" : "replies"}</small>
              </div>
              <span />
            </div>
          )}

          <section className="reply-list">
            {!activeRoot && (
              <div className="empty-state compact">
                <MessageSquare size={28} />
                <h2>No thread open</h2>
                <p>Tap a message to open its thread.</p>
              </div>
            )}
            {activeRoot && hasEarlierReplies && (
              <button
                ref={earlierRepliesRef}
                type="button"
                className="thread-earlier-replies"
                onClick={showEarlierReplies}
                disabled={loadingEarlierReplies}
                aria-live="polite"
              >
                {loadingEarlierReplies ? "Loading…" : "Show earlier replies"}
              </button>
            )}
            {replies.map((reply, index) => {
              const deferred = replyWindow.isDeferred(index);
              return <MessageRow
                key={reply.id} data={rows[reply.id]} actions={rowActions} variant="reply"
                compact={isCompactFollowupMessage(reply, replies[index - 1])}
                dateDivider={index === 0 || !isSameCalendarDay(reply.created_at, replies[index - 1]?.created_at ?? "")}
                saved={savedMessageIds.has(reply.id)} expanded={expandedThreadMessageIds.has(reply.id)}
                jumpFocused={focusedMessageId === reply.id} tapFocused={tapFocusedMessageId === reply.id}
                tapActions={phoneLayout && tapFocusedMessageId === reply.id}
                showImageThumbnails={showImageThumbnails}
                deferred={deferred}
                deferredHeight={deferred ? replyWindow.deferredHeight(reply) : replyWindow.lockedHeight(index, reply)}
              />;
            })}
          </section>
          <div className="thread-bottom-anchor" aria-hidden="true" />
          {messageMenu && (
            <MessageActionMenu
              x={messageMenu.x}
              y={messageMenu.y}
              isSaved={savedMessageIds.has(messageMenu.message.id)}
              onCopyMarkdown={() => copyMessageMarkdown(messageMenu.message)}
              onCopyThreadReference={() => copyMessageReference(messageMenu.message, "thread")}
              onToggleSaved={() => {
                onToggleMessageSaved(messageMenu.message, !savedMessageIds.has(messageMenu.message.id));
                setMessageMenu(null);
              }}
              onClose={() => setMessageMenu(null)}
            />
          )}
            </div>
          </div>
          {activeRoot && showBackToBottom && (
            <button
              type="button"
              className="thread-back-to-bottom"
              onPointerDown={handleBackToBottomPointerDown}
              onClick={handleBackToBottomClick}
            >
              <ArrowDown size={15} />
              Jump to latest
            </button>
          )}
        </div>

        <ThreadReplyComposer
          activeRoot={activeRoot}
          isDm={isDm}
          dmAgent={dmAgent}
          mentionAgents={mentionAgents}
          antigravitySlashCommands={antigravitySlashCommands}
          channels={channels}
          replyDraft={replyDraft}
          replyAttachments={replyAttachments}
          setReplyDraft={setReplyDraft}
          voiceInputEnabled={Boolean(ownerProfile.voice_input_key_hint)}
          appendDictation={appendDictation}
          resolveReferencePreviewItems={referencePreviewItemsForText}
          addReplyAttachments={addReplyAttachments}
          removeReplyAttachment={removeReplyAttachment}
          sendReply={sendReply}
        />
      </section>

    </aside>
  );
}

type ThreadReplyComposerProps = {
  activeRoot: Message | null;
  isDm: boolean;
  dmAgent: Agent | null;
  mentionAgents: Agent[];
  antigravitySlashCommands: AntigravitySlashCommand[];
  channels: Channel[];
  replyDraft: string;
  replyAttachments: DraftAttachment[];
  setReplyDraft: (value: string) => void;
  voiceInputEnabled: boolean;
  appendDictation: (threadRootId: string, text: string) => void;
  resolveReferencePreviewItems: (text: string) => MessageReferencePreviewItem[];
  addReplyAttachments: (files: FileList | File[]) => void;
  removeReplyAttachment: (id: string) => void;
  sendReply: (bodyOverride?: string, attachmentsOverride?: DraftAttachment[]) => void;
};

function hasDraggedFiles(event: DragEvent<HTMLElement>) {
  return Array.from(event.dataTransfer.types).includes("Files");
}

// Typed text stays local until blur, send or switching away, so App does not
// rerender on every keystroke. Each edit is still queued for local storage.
function useBufferedComposerText(draft: string, resetKey: string | null | undefined, setDraft: (value: string) => void, draftKey: string | null) {
  const [text, setText] = useState(draft);
  const textRef = useRef(draft);
  const committedRef = useRef(draft);
  const setDraftRef = useRef(setDraft);

  useEffect(() => {
    setDraftRef.current = setDraft;
  }, [setDraft]);

  useEffect(() => {
    textRef.current = draft;
    committedRef.current = draft;
    setText(draft);
  }, [draft, resetKey]);

  useEffect(() => {
    return () => {
      if (textRef.current === committedRef.current) return;
      committedRef.current = textRef.current;
      setDraftRef.current(textRef.current);
    };
  }, [resetKey]);

  function updateText(value: string) {
    textRef.current = value;
    setText((current) => current === value ? current : value);
    rememberComposerDraft(draftKey, value);
  }

  function commitText(value = textRef.current) {
    if (value === committedRef.current) return;
    committedRef.current = value;
    setDraftRef.current(value);
  }

  function markCommitted(value: string) {
    textRef.current = value;
    committedRef.current = value;
    setText((current) => current === value ? current : value);
    rememberComposerDraft(draftKey, value);
  }

  return { text, updateText, commitText, markCommitted };
}

function ThreadReplyComposer({
  activeRoot,
  isDm,
  dmAgent,
  mentionAgents,
  antigravitySlashCommands,
  channels,
  replyDraft,
  replyAttachments,
  setReplyDraft,
  voiceInputEnabled,
  appendDictation,
  resolveReferencePreviewItems,
  addReplyAttachments,
  removeReplyAttachment,
  sendReply,
}: ThreadReplyComposerProps) {
  const [isReplyDragOver, setIsReplyDragOver] = useState(false);
  const replyDragDepthRef = useRef(0);
  const replyCompositionRef = useRef(false);
  const ignoreReplyCompositionEndRef = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const shouldUseShortPlaceholder = useMobileViewport();
  const usesSoftKeyboard = useCoarsePointer();
  const draftKey = composerDraftKey("thread", activeRoot?.id);
  const { text, updateText, commitText, markCommitted } = useBufferedComposerText(replyDraft, activeRoot?.id, setReplyDraft, draftKey);
  const {
    mentionState,
    mentionIndex,
    mentionCandidates,
    mentionPickerRef,
    refreshMentionState,
    chooseMention,
    handleMentionKeyDown,
    closeMentionPicker,
    focusComposer,
  } = useMentionPicker({ agents: mentionAgents, channels, value: text, setValue: updateText, textareaRef });
  const {
    slashState,
    slashIndex,
    slashCandidates,
    slashPickerRef,
    refreshSlashState,
    chooseSlashCommand,
    handleSlashKeyDown,
    closeSlashPicker,
  } = useSlashCommandPicker({
    commands: antigravitySlashCommands,
    isDm,
    dmAgent,
    mentionAgents,
    value: text,
    setValue: updateText,
    textareaRef,
  });
  useAutoGrowTextarea(textareaRef, text);
  const referencePreviewItems = useMemo(() => resolveReferencePreviewItems(text), [resolveReferencePreviewItems, text]);

  useEffect(() => {
    replyDragDepthRef.current = 0;
    setIsReplyDragOver(false);
    closeMentionPicker();
    closeSlashPicker();
  }, [activeRoot?.id]);

  function submitReply() {
    const body = textareaRef.current?.value ?? text;
    if (!activeRoot || (!body.trim() && replyAttachments.length === 0)) return;
    if (replyCompositionRef.current) ignoreReplyCompositionEndRef.current = true;
    replyCompositionRef.current = false;
    markCommitted("");
    if (textareaRef.current) textareaRef.current.value = "";
    sendReply(body, replyAttachments);
    closeMentionPicker();
    closeSlashPicker();
    focusComposer();
  }

  function handleReplyKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (isImeComposing(event)) return;
    if (handleMentionKeyDown(event)) return;
    if (handleSlashKeyDown(event)) return;
    if (!usesSoftKeyboard && event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      submitReply();
    }
  }

  function handleReplyDragEnter(event: DragEvent<HTMLElement>) {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    replyDragDepthRef.current += 1;
    event.dataTransfer.dropEffect = activeRoot ? "copy" : "none";
    if (activeRoot) setIsReplyDragOver(true);
  }

  function handleReplyDragOver(event: DragEvent<HTMLElement>) {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = activeRoot ? "copy" : "none";
    if (activeRoot) setIsReplyDragOver(true);
  }

  function handleReplyDragLeave(event: DragEvent<HTMLElement>) {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    replyDragDepthRef.current = Math.max(0, replyDragDepthRef.current - 1);
    if (replyDragDepthRef.current === 0) setIsReplyDragOver(false);
  }

  function handleReplyDrop(event: DragEvent<HTMLElement>) {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    replyDragDepthRef.current = 0;
    setIsReplyDragOver(false);
    if (!activeRoot || event.dataTransfer.files.length === 0) return;
    addReplyAttachments(event.dataTransfer.files);
    focusComposer();
  }

  function handleReplyPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const imageFiles = Array.from(event.clipboardData.files).filter((file) => file.type.startsWith("image/"));
    if (imageFiles.length === 0) return;
    event.preventDefault();
    if (!activeRoot) return;
    addReplyAttachments(imageFiles);
    focusComposer();
  }

  function applyReplyText(value: string, cursor: number | null) {
    const nextCursor = cursor ?? value.length;
    updateText(value);
    refreshMentionState(value, nextCursor);
    refreshSlashState(value, nextCursor);
  }

  const fullReplyPlaceholder = activeRoot
    ? isDm ? `Reply to @${dmAgent?.handle || "agent"}` : "Reply in thread"
    : "Open a thread to reply";
  const replyPlaceholder = shouldUseShortPlaceholder
    ? activeRoot ? "Reply" : "No thread"
    : fullReplyPlaceholder;

  return (
    <section
      className={`reply-composer ${isReplyDragOver ? "drag-over" : ""}`}
      onDragEnter={handleReplyDragEnter}
      onDragOver={handleReplyDragOver}
      onDragLeave={handleReplyDragLeave}
      onDrop={handleReplyDrop}
    >
      {mentionState && mentionCandidates.length > 0 && (
        <div ref={mentionPickerRef} className="mention-picker">
          {mentionCandidates.map((candidate, index) => (
            <button
              key={`${candidate.kind}:${candidate.id}`}
              className={index === mentionIndex ? "active" : ""}
              onMouseDown={(event) => {
                event.preventDefault();
                chooseMention(candidate);
              }}
            >
              {candidate.kind === "agent" ? (
                <>
                  <AgentAvatar agent={candidate.agent} size="sm" title={`@${candidate.agent.handle}`} />
                  <span className="mention-picker-copy">
                    <strong>{candidate.agent.display_name}</strong>
                    <small>@{candidate.agent.handle}</small>
                    {visibleAgentDescription(candidate.agent.description) && <em>{visibleAgentDescription(candidate.agent.description)}</em>}
                  </span>
                </>
              ) : (
                <>
                  <span className="mention-picker-channel-icon" aria-hidden="true">
                    <Hash size={14} />
                  </span>
                  <span className="mention-picker-copy">
                    <strong>#{candidate.channel.name}</strong>
                    <small>Channel</small>
                    {visibleChannelDescription(candidate.channel.description) && <em>{visibleChannelDescription(candidate.channel.description)}</em>}
                  </span>
                </>
              )}
            </button>
          ))}
        </div>
      )}
      {!mentionState && slashState && slashCandidates.length > 0 && (
        <div ref={slashPickerRef} className="mention-picker slash-command-picker">
          {slashCandidates.map((command, index) => (
            <button
              key={command.name}
              className={index === slashIndex ? "active" : ""}
              onMouseDown={(event) => {
                event.preventDefault();
                chooseSlashCommand(command);
              }}
            >
              <span className="mention-picker-slash-icon" aria-hidden="true">/</span>
              <span className="mention-picker-copy">
                <strong>/{command.name}</strong>
                {command.description && <em>{command.description}</em>}
              </span>
            </button>
          ))}
        </div>
      )}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="file-input-hidden"
        onChange={(event) => {
          if (event.target.files) addReplyAttachments(event.target.files);
          event.target.value = "";
        }}
      />
      <MessageReferencePreview
        items={referencePreviewItems}
        variant="composer"
        onRemove={(item) => {
          if (!item.token) return;
          const nextText = removeMessageReferenceToken(text, item.token);
          updateText(nextText);
          commitText(nextText);
        }}
      />
      <DraftAttachmentsPreview attachments={replyAttachments} onRemove={removeReplyAttachment} />
      <ComposerReferenceTextarea
        ref={textareaRef}
        {...disableWritingSuggestionsAttrs}
        rows={1}
        value={text}
        autoCapitalize="none"
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        onCompositionStart={() => {
          replyCompositionRef.current = true;
          ignoreReplyCompositionEndRef.current = false;
        }}
        onCompositionEnd={(event) => {
          replyCompositionRef.current = false;
          if (ignoreReplyCompositionEndRef.current) {
            ignoreReplyCompositionEndRef.current = false;
            event.currentTarget.value = "";
            markCommitted("");
            return;
          }
          applyReplyText(event.currentTarget.value, event.currentTarget.selectionStart);
        }}
        onChange={(event) => {
          if (replyCompositionRef.current || isInputComposing(event)) return;
          applyReplyText(event.target.value, event.target.selectionStart);
        }}
        onBlur={(event) => {
          replyCompositionRef.current = false;
          applyReplyText(event.currentTarget.value, event.currentTarget.selectionStart);
          commitText(event.currentTarget.value);
        }}
        onSelect={(event) => {
          const cursor = event.currentTarget.selectionStart;
          refreshMentionState(text, cursor);
          refreshSlashState(text, cursor);
        }}
        onKeyDown={handleReplyKeyDown}
        onPaste={handleReplyPaste}
        disabled={!activeRoot}
        placeholder={replyPlaceholder}
        aria-label={fullReplyPlaceholder}
      />
      <div className="reply-composer-actions">
        <button
          type="button"
          className="attach-button"
          disabled={!activeRoot}
          onClick={() => fileInputRef.current?.click()}
        >
          <Paperclip size={15} />
        </button>
        {voiceInputEnabled && activeRoot && draftKey && (
          <VoiceInput
            draftKey={draftKey}
            textareaRef={textareaRef}
            isComposing={() => replyCompositionRef.current}
            setText={(value) => { updateText(value); commitText(value); }}
            focusComposer={focusComposer}
            appendToDraft={(dictated) => appendDictation(activeRoot.id, dictated)}
          />
        )}
        <button
          type="button"
          className="reply-send"
          title="Send reply"
          aria-label="Send reply"
          disabled={!activeRoot || (!text.trim() && replyAttachments.length === 0)}
          onClick={submitReply}
        >
          <Send size={17} />
        </button>
      </div>
    </section>
  );
}
