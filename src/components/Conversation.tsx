import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Flag,
  Github,
  Hash,
  LayoutList,
  MessageSquare,
  Paperclip,
  PenTool,
  Send,
  Settings,
  Trash2,
  UserPlus,
} from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type FocusEvent, type MouseEvent as ReactMouseEvent, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type TextareaHTMLAttributes } from "react";
import { composerDraftKey, rememberComposerDraft } from "../composer-drafts";
import { useEventCallback } from "../hooks/useEventCallback";
import { useMessageRows } from "../hooks/useMessageRows";
import { useRetainedValue } from "../hooks/useRetainedValue";
import { useAutoGrowTextarea } from "../hooks/useAutoGrowTextarea";
import { useCoarsePointer } from "../hooks/useCoarsePointer";
import { useMentionPicker } from "../hooks/useMentionPicker";
import { useSlashCommandPicker } from "../hooks/useSlashCommandPicker";
import { useMobileViewport } from "../hooks/useMobileViewport";
import { isImeComposing, isInputComposing } from "../input-utils";
import { mentionableAgentsForChannel } from "../mentions";
import { copyText } from "../clipboard";
import { APP_DISPLAY_NAME } from "../branding";
import { useChannelMessageScroll, type ChannelReadLocation } from "../hooks/useChannelMessageScroll";
import { useLiquidTabScrub } from "../hooks/useLiquidTabScrub";
import { useMessageWindow } from "../hooks/useMessageWindow";
import { usePinpointTrigger } from "../pinpoint";
import { CHANNEL_TAB_SWIPE_ORDER, effectiveInputMode, useAdaptiveTouchMode, useTouchBridgeState } from "../touch-bridge";
import { isCompactFollowupMessage } from "../message-grouping";
import { messageToMarkdown } from "../message-share";
import { appendMessageReferenceToken, messageReferenceToken, parseMessageReferences, removeMessageReferenceToken, withoutMessageReferenceTokens, type MessageReferenceKind, type ResolvedMessageReference } from "../message-references";
import { Agent, AgentActivity, AgentRun, AgentWorkItem, AntigravitySlashCommand, Artifact, Channel, DraftAttachment, GithubIssueTaskResult, GithubReviewTaskResult, Message, OwnerProfile, Task, ThreadReplySummary } from "../types";
import { formatTime, isSameCalendarDay, visibleAgentDescription, visibleChannelDescription } from "../ui-utils";
import { ActivityProgressDock, activeProgressByAgent, indexProgress, type ActiveAgentProgress } from "./ActivityProgressDock";
import { AgentAvatar, AgentAvatarWithProfile } from "./AgentAvatar";
import { ComposerReferenceTextarea } from "./ComposerReferenceTextarea";
import { DraftAttachmentsPreview } from "./DraftAttachmentsPreview";
import type { GithubPanelInboxProps } from "./GithubPanel";
import { MessageActionMenu } from "./MessageActionMenu";
import { MessageRow, type MessageRowActions, type MessageRowAction } from "./MessageRow";
import { MessageReferencePreview, type MessageReferencePreviewItem } from "./MessageReferencePreview";
import { TaskBoard } from "./TaskBoard";

const GithubPanel = lazy(() => import("./GithubPanel").then((module) => ({ default: module.GithubPanel })));
const WikiPanel = lazy(() => import("./WikiPanel").then((module) => ({ default: module.WikiPanel })));
import { prefetchGithubOverview } from "../github-overview-cache";
import { UnreadBadge } from "./UnreadBadge";

type WritingSuggestionsTextareaAttrs = TextareaHTMLAttributes<HTMLTextAreaElement> & { "writingsuggestions": "false" };

const disableWritingSuggestionsAttrs: WritingSuggestionsTextareaAttrs = { writingsuggestions: "false" };

type ConversationProps = {
  channel: Channel | null;
  channels: Channel[];
  agents: Agent[];
  ownerProfile: OwnerProfile;
  agentActivities: AgentActivity[];
  agentRuns: AgentRun[];
  agentWorkItems: AgentWorkItem[];
  channelAgents: Agent[];
  activeTab: "chat" | "tasks" | "github" | "wiki";
  activeRoot: Message | null;
  rootMessages: Message[];
  messages: Message[];
  threadReplyCounts: Record<string, number>;
  threadUnreadCounts: Record<string, number>;
  threadReplySummaries: Record<string, ThreadReplySummary>;
  visibleTasks: Task[];
  draft: string;
  draftAttachments: DraftAttachment[];
  taskTitleDrafts: Record<string, string>;
  setActiveTab: (tab: "chat" | "tasks" | "github" | "wiki") => void;
  setActiveThreadId: (threadId: string | null) => void;
  openMobileSidebar: () => void;
  canNavigateBack: boolean;
  canNavigateForward: boolean;
  navigateBack: () => void;
  navigateForward: () => void;
  openChannelSettingsModal: () => void;
  deleteChannel: () => void;
  openChannelAgentsModal: () => void;
  taskForMessage: (messageId: string) => Task | null;
  setTaskTitleDraft: (task: Task, title: string) => void;
  saveTaskTitle: (task: Task) => void;
  claimTask: (task: Task, agentId: string) => void;
  updateTaskStatus: (task: Task, status: string) => void;
  openTask: (task: Task) => void;
  createGithubReviewTask: (pullNumber: number, agentId: string, focus?: string) => Promise<GithubReviewTaskResult>;
  createGithubIssueTask: (issueNumber: number, agentId: string) => Promise<GithubIssueTaskResult>;
  githubInbox: GithubPanelInboxProps;
  setDraft: (value: string) => void;
  addDraftAttachments: (files: FileList | File[]) => void;
  removeDraftAttachment: (id: string) => void;
  sendRootMessage: (asTask?: boolean, bodyOverride?: string, attachmentsOverride?: DraftAttachment[]) => void;
  openAgentDetail: (agent: Agent) => void;
  openArtifact: (artifact: Artifact) => void;
  openWorkItem?: (item: AgentWorkItem, focusedMessageIdOverride?: string | null) => void;
  loadActivityHistory?: (agentIds: string[]) => Promise<unknown>;
  onReferenceMessageJump: (originMessageId: string, targetMessageId: string) => void;
  onReferenceThreadJump: (originMessageId: string, threadId: string) => void;
  savedMessageIds: Set<string>;
  focusedMessageId: string | null;
  showImageThumbnails: boolean;
  hasMoreRootMessages: boolean;
  historyBeforeSeq?: number;
  isLoadingOlderRootMessages: boolean;
  onLoadOlderRootMessages: () => Promise<boolean | void>;
  isChannelReady?: boolean;
  /** True while the app catches up after returning from the background. */
  syncing?: boolean;
  onReadLocation?: (location: ChannelReadLocation) => void;
  onToggleMessageSaved: (message: Message, saved: boolean) => void;
  antigravitySlashCommands?: AntigravitySlashCommand[];
  topbarFleetSlot?: ReactNode;
};

type MessageMenuState = {
  x: number;
  y: number;
  message: Message;
} | null;


function compactReferencePreview(body: string) {
  const text = withoutMessageReferenceTokens(body).replace(/\s+/g, " ").trim();
  if (!text) return "No text preview";
  return text.length > 140 ? `${text.slice(0, 139).trimEnd()}...` : text;
}

export function Conversation({
  channel,
  channels,
  agents,
  ownerProfile,
  agentActivities,
  agentRuns,
  agentWorkItems,
  channelAgents,
  activeTab,
  activeRoot,
  rootMessages,
  messages,
  threadReplyCounts,
  threadUnreadCounts,
  threadReplySummaries,
  visibleTasks,
  draft,
  draftAttachments,
  taskTitleDrafts,
  setActiveTab,
  setActiveThreadId,
  openMobileSidebar,
  canNavigateBack,
  canNavigateForward,
  navigateBack,
  navigateForward,
  openChannelSettingsModal,
  deleteChannel,
  openChannelAgentsModal,
  taskForMessage,
  setTaskTitleDraft,
  saveTaskTitle,
  claimTask,
  updateTaskStatus,
  openTask,
  createGithubReviewTask,
  createGithubIssueTask,
  githubInbox,
  setDraft,
  addDraftAttachments,
  removeDraftAttachment,
  sendRootMessage,
  openAgentDetail,
  openArtifact,
  openWorkItem,
  loadActivityHistory,
  onReferenceMessageJump,
  onReferenceThreadJump,
  savedMessageIds,
  focusedMessageId,
  showImageThumbnails,
  hasMoreRootMessages,
  historyBeforeSeq,
  isLoadingOlderRootMessages,
  onLoadOlderRootMessages,
  isChannelReady = true,
  syncing = false,
  onReadLocation,
  onToggleMessageSaved,
  antigravitySlashCommands = [],
  topbarFleetSlot,
}: ConversationProps) {
  const [showChannelActions, setShowChannelActions] = useState(false);
  const [messageMenu, setMessageMenu] = useState<MessageMenuState>(null);
  const [tapFocusedMessageId, setTapFocusedMessageId] = useState<string | null>(null);
  const [expandedChannelMessageIds, setExpandedChannelMessageIds] = useState<Set<string>>(() => new Set());
  const channelActionsRef = useRef<HTMLDivElement | null>(null);
  const pinpoint = usePinpointTrigger();
  const touchBridgeState = useTouchBridgeState();
  const adaptiveTouchMode = useAdaptiveTouchMode();
  const touchInputActive = effectiveInputMode(touchBridgeState, adaptiveTouchMode) === "touch";
  const activeChannelTabIndex = CHANNEL_TAB_SWIPE_ORDER.indexOf(activeTab);
  const channelTabsScrub = useLiquidTabScrub<HTMLDivElement>({
    activeIndex: activeChannelTabIndex,
    count: CHANNEL_TAB_SWIPE_ORDER.length,
    persistKey: "channel-tabs",
    layoutKey: `${channel?.id ?? ""}:${channel?.github_unread_count ?? 0}:${touchInputActive ? "t" : "p"}`,
    touchOnlyDrag: true,
    onSelect: (index) => {
      const next = CHANNEL_TAB_SWIPE_ORDER[index];
      if (!next) return;
      if (next === "github" && channel?.id) prefetchGithubOverview(channel.id);
      setActiveTab(next);
    },
  });
  const isDm = channel?.kind === "dm";
  const agentsById = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents]);
  const dmAgent = isDm ? agentsById.get(channel?.dm_agent_id ?? "") ?? null : null;
  const openLinkedAgentDetail = useEventCallback((handle: string) => {
    const agent = agents.find((candidate) => candidate.handle.toLowerCase() === handle.toLowerCase());
    if (agent) openAgentDetail(agent);
  });
  const channelId = channel?.id ?? null;
  const messageScroll = useChannelMessageScroll({
    channelId, active: activeTab === "chat", ready: isChannelReady,
    roots: rootMessages, focusedMessageId, hasMore: hasMoreRootMessages,
    loading: isLoadingOlderRootMessages, historyBeforeSeq, loadOlder: onLoadOlderRootMessages, onReadLocation,
    firstUnreadSeq: channel?.first_unread_root_seq ?? null, syncing,
  });
  const progressIndex = useMemo(() => indexProgress(agentActivities, agentRuns, agentWorkItems, agents),
    [agentActivities, agentRuns, agentWorkItems, agents]);
  const progressState = useRetainedValue(useMemo(() => {
    const byRoot: Record<string, ActiveAgentProgress[]> = {};
    if (channelId) {
      const surfaces = progressIndex.workItemsByChannel.get(channelId);
      for (const message of rootMessages) {
        if (!surfaces?.has(message.id)) continue;
        const progress = activeProgressByAgent([], progressIndex, channelId, message.id);
        if (progress.length) byRoot[message.id] = progress;
      }
    }
    return { byRoot, dock: activeProgressByAgent(rootMessages, progressIndex, channelId, null) };
  }, [progressIndex, rootMessages, channelId]));
  const { rows, referenceStore } = useMessageRows(rootMessages, messages, channels, agents, ownerProfile, isDm, threadReplySummaries, progressState.byRoot);
  const taskAssigneeOptions = channelAgents.length > 0 ? channelAgents : agents;
  const mentionAgents = useMemo(
    () => mentionableAgentsForChannel(channel, agents, channelAgents),
    [agents, channel, channelAgents],
  );
  const channelAgentPreview = channelAgents.slice(0, 3);
  const surfaceLabel = channel
    ? isDm
      ? `DM with @${dmAgent?.handle || "agent"}`
      : `#${channel.name}`
    : APP_DISPLAY_NAME;
  const rootMessageById = useMemo(() => new Map(rootMessages.map((message) => [message.id, message])), [rootMessages]);
  const channelNameById = useMemo(() => new Map(channels.map((value) => [value.id, value.name])), [channels]);

  function messageReferencePreviewItem(kind: MessageReferenceKind, id: string, token?: string): MessageReferencePreviewItem {
    const message = rootMessageById.get(id);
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
    const replyCount = threadReplyCounts[message.id] ?? 0;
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
    messageScroll.focusMessage(reference.id);
  });

  const onRowAction = useEventCallback((message: Message, action: MessageRowAction) => {
    switch (action) {
      case "reference":
        insertMessageReference(message, "message");
        setTapFocusedMessageId(null);
        break;
      case "save": onToggleMessageSaved(message, !savedMessageIds.has(message.id)); break;
      case "thread":
        setTapFocusedMessageId(null);
        setActiveThreadId(message.id);
        break;
      case "expand": toggleChannelMessageExpanded(message.id); break;
      case "focus":
        setTapFocusedMessageId((current) => (current === message.id ? null : message.id));
        break;
    }
  });
  const pinnedWindowIds = useMemo(
    () => [focusedMessageId, messageScroll.unreadDividerId, activeRoot?.id, tapFocusedMessageId],
    [activeRoot?.id, focusedMessageId, messageScroll.unreadDividerId, tapFocusedMessageId],
  );
  const messageWindow = useMessageWindow({
    scopeKey: channelId,
    enabled: activeTab === "chat",
    messages: rootMessages,
    viewportRef: messageScroll.viewportRef,
    anchorMessageId: focusedMessageId ?? messageScroll.unreadDividerId,
    pinnedIds: pinnedWindowIds,
    expandedIds: expandedChannelMessageIds,
  });
  const onRowMenu = useEventCallback((message: Message, x: number, y: number) => setMessageMenu({ message, x, y }));
  const onRowArtifact = useEventCallback(openArtifact);
  const rowActions = useMemo<MessageRowActions>(() => ({
    referenceStore,
    onAction: onRowAction, onMenu: onRowMenu, onArtifact: onRowArtifact, onMount: messageWindow.observeRow,
    onAgent: openLinkedAgentDetail, onReference: handleReferenceOpen,
  }), [messageWindow.observeRow, onRowAction, onRowMenu, onRowArtifact, openLinkedAgentDetail, handleReferenceOpen, referenceStore]);

  function insertMessageReference(message: Message, kind: MessageReferenceKind) {
    const referenceId = kind === "thread" ? (message.thread_root_id ?? message.id) : message.id;
    setDraft(appendMessageReferenceToken(draft, kind, referenceId));
    setMessageMenu(null);
  }

  async function copyMessageReference(message: Message, kind: MessageReferenceKind) {
    const referenceId = kind === "thread" ? (message.thread_root_id ?? message.id) : message.id;
    await copyText(messageReferenceToken(kind, referenceId));
    setMessageMenu(null);
  }

  useEffect(() => {
    if (!isDm) return;
    if (activeTab !== "chat") setActiveTab("chat");
  }, [activeTab, isDm, setActiveTab]);

  useEffect(() => {
    setShowChannelActions(false);
    setMessageMenu(null);
    setTapFocusedMessageId(null);
  }, [channel?.id]);

  useEffect(() => {
    if (!touchInputActive || activeTab !== "chat") {
      setTapFocusedMessageId(null);
    }
  }, [activeTab, touchInputActive]);

  useEffect(() => {
    if (!tapFocusedMessageId) return;
    function onPointerDown(event: PointerEvent) {
      const target = event.target as Element | null;
      const focusedCard = target?.closest<HTMLElement>("[data-message-id]");
      if (focusedCard?.dataset.messageId === tapFocusedMessageId) return;
      setTapFocusedMessageId(null);
    }
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [tapFocusedMessageId]);

  useEffect(() => {
    if (!showChannelActions) return;
    function handlePointerDown(event: PointerEvent) {
      const root = channelActionsRef.current;
      if (!root) return;
      const target = event.target as Node | null;
      if (target && root.contains(target)) return;
      setShowChannelActions(false);
    }
    function handleKeyDown(event: globalThis.KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setShowChannelActions(false);
    }
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [showChannelActions]);

  function handleChannelActionsBlur(event: FocusEvent<HTMLDivElement>) {
    if (event.currentTarget.contains(event.relatedTarget)) return;
    setShowChannelActions(false);
  }

  async function copyMessageMarkdown(message: Message) {
    await copyText(messageToMarkdown(message, surfaceLabel));
    setMessageMenu(null);
  }


  function toggleChannelMessageExpanded(messageId: string) {
    setExpandedChannelMessageIds((current) => {
      const next = new Set(current);
      if (next.has(messageId)) {
        next.delete(messageId);
      } else {
        next.add(messageId);
      }
      return next;
    });
  }

  useEffect(() => {
    setExpandedChannelMessageIds(new Set());
  }, [channel?.id]);

  return (
    <section className={`conversation ${isDm ? "dm-conversation" : ""}`}>
      <header className="topbar">
        <button
          type="button"
          className="mobile-nav-button"
          aria-label="Back"
          onClick={openMobileSidebar}
        >
          <ArrowLeft size={18} />
        </button>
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
        <div className="channel-title">
          {isDm && dmAgent ? (
            <button
              type="button"
              className="hash-card dm-card dm-agent-detail-trigger"
              aria-label={`@${dmAgent.handle}’s profile`}
              onClick={() => openAgentDetail(dmAgent)}
            >
              <AgentAvatarWithProfile agent={dmAgent} />
            </button>
          ) : (
            <span className="hash-card">
              <Hash />
            </span>
          )}
          <div>
            <h1>{isDm ? dmAgent?.display_name || "Direct Message" : channel?.name || "No channel"}</h1>
            {isDm ? (
              <p title={dmAgent ? `@${dmAgent.handle} · ${dmAgent.runtime} · ${dmAgent.status}` : undefined}>
                {dmAgent ? `@${dmAgent.handle} · ${dmAgent.runtime}` : "Agent no longer exists"}
              </p>
            ) : (
              <p>{channel ? visibleChannelDescription(channel.description) : "Create a channel from the sidebar"}</p>
            )}
          </div>
        </div>
        {topbarFleetSlot}
        {pinpoint && (
          <button
            type="button"
            className="touch-pinpoint-btn topbar-touch-pinpoint"
            aria-label="Pinpoint UI"
            title="Pinpoint UI (⌘⇧P or 3-finger tap)"
            onClick={() => pinpoint.openPinpointLive()}
          >
            <PenTool size={15} aria-hidden="true" />
          </button>
        )}
        {channel && !isDm && (
          <div className="channel-header-actions" ref={channelActionsRef} onBlur={handleChannelActionsBlur}>
            <button
              type="button"
              className={`channel-agent-count-trigger ${channelAgents.length === 0 ? "empty" : ""}`}
              title={channelAgents.length === 0 ? "Add agents" : "Agents here"}
              aria-label={channelAgents.length === 0 ? "Add agents" : "Agents here"}
              onClick={() => {
                setShowChannelActions(false);
                openChannelAgentsModal();
              }}
            >
              {channelAgentPreview.length > 0 ? (
                <span className="channel-agent-preview" aria-hidden="true">
                  {channelAgentPreview.map((agent) => (
                    <span key={agent.id}>
                      <AgentAvatar agent={agent} size="sm" showStatus={false} title={`@${agent.handle}`} />
                    </span>
                  ))}
                </span>
              ) : (
                <UserPlus size={16} />
              )}
              <span>{channelAgents.length > 0 ? channelAgents.length : "Add agent"}</span>
            </button>
            <button
              type="button"
              className={`channel-action-trigger ${showChannelActions ? "active" : ""}`}
              title="Channel options"
              aria-label="Channel options"
              aria-expanded={showChannelActions}
              onClick={() => setShowChannelActions((current) => !current)}
            >
              <Settings size={18} />
            </button>
            {showChannelActions && (
              <div className="channel-actions-menu">
                <button
                  type="button"
                  onClick={() => {
                    setShowChannelActions(false);
                    openChannelSettingsModal();
                  }}
                >
                  <Settings size={15} />
                  <span>Edit channel</span>
                </button>
                <button
                  type="button"
                  className="danger"
                  onClick={() => {
                    setShowChannelActions(false);
                    deleteChannel();
                  }}
                >
                  <Trash2 size={15} />
                  <span>Delete channel</span>
                </button>
              </div>
            )}
          </div>
        )}
      </header>

      {!isDm && (
        <div
          ref={channelTabsScrub.containerRef}
          className="tabs"
          {...channelTabsScrub.containerProps}
        >
          <span ref={channelTabsScrub.pillRef} className="tabs-scrub-pill" aria-hidden="true" />
          <button
            ref={channelTabsScrub.registerButton(0)}
            type="button"
            className={[
              activeTab === "chat" ? "active" : "",
              channelTabsScrub.isScrubbing && channelTabsScrub.scrubIndex === 0 ? "scrub-target" : "",
              (channelTabsScrub.isScrubbing ? channelTabsScrub.scrubIndex === 0 : activeTab === "chat") ? "is-highlighted" : "",
            ].filter(Boolean).join(" ")}
            onClick={() => setActiveTab("chat")}
          >
            <MessageSquare size={16} /> Chat
          </button>
          <button
            ref={channelTabsScrub.registerButton(1)}
            type="button"
            className={[
              activeTab === "tasks" ? "active" : "",
              channelTabsScrub.isScrubbing && channelTabsScrub.scrubIndex === 1 ? "scrub-target" : "",
              (channelTabsScrub.isScrubbing ? channelTabsScrub.scrubIndex === 1 : activeTab === "tasks") ? "is-highlighted" : "",
            ].filter(Boolean).join(" ")}
            onClick={() => setActiveTab("tasks")}
          >
            <LayoutList size={16} /> Tasks
          </button>
          <button
            ref={channelTabsScrub.registerButton(2)}
            type="button"
            className={[
              activeTab === "github" ? "active" : "",
              channel?.github_unread_count ? "has-unread" : "",
              channelTabsScrub.isScrubbing && channelTabsScrub.scrubIndex === 2 ? "scrub-target" : "",
              (channelTabsScrub.isScrubbing ? channelTabsScrub.scrubIndex === 2 : activeTab === "github") ? "is-highlighted" : "",
            ].filter(Boolean).join(" ")}
            onPointerDown={() => {
              if (channel?.id) prefetchGithubOverview(channel.id);
            }}
            onClick={() => setActiveTab("github")}
          >
            <Github size={16} />
            GitHub
            {Boolean(channel?.github_unread_count) && (
              <UnreadBadge
                value={channel?.github_unread_count ?? 0}
                className="tab-unread-badge"
              />
            )}
          </button>
          <button
            ref={channelTabsScrub.registerButton(3)}
            type="button"
            className={[
              activeTab === "wiki" ? "active" : "",
              channelTabsScrub.isScrubbing && channelTabsScrub.scrubIndex === 3 ? "scrub-target" : "",
              (channelTabsScrub.isScrubbing ? channelTabsScrub.scrubIndex === 3 : activeTab === "wiki") ? "is-highlighted" : "",
            ].filter(Boolean).join(" ")}
            onClick={() => setActiveTab("wiki")}
          >
            <BookOpen size={16} /> Wiki
          </button>
        </div>
      )}

      {activeTab === "chat" ? (
        <div className="message-list-shell">
          <div className="message-progress-layer">
            <ActivityProgressDock
              progress={progressState.dock}
              onOpenWorkItem={openWorkItem}
              onLoadActivityHistory={loadActivityHistory}
            />
          </div>
          <div
            key={channelId}
            ref={messageScroll.viewportRef}
            className="message-list"
            tabIndex={0}
            aria-label="Channel messages"
            aria-busy={messageScroll.restoring}
            data-restoring={messageScroll.restoring || undefined}
            onScroll={messageScroll.onScroll}
            onWheelCapture={messageScroll.onWheel}
            onPointerDownCapture={messageScroll.onPointerDown}
            onTouchMoveCapture={messageScroll.onTouchMove}
            onKeyDownCapture={messageScroll.onKeyDown}
            onLoadCapture={messageScroll.onContentLoad}
          >
            <div ref={messageScroll.contentRef} className="message-list-content">
              {channel ? (
                rootMessages.length > 0 ? (
                  <div className="beginning" aria-live="polite">
                    {hasMoreRootMessages
                      ? isLoadingOlderRootMessages
                        ? "Loading…"
                        : "Scroll up for more"
                      : isDm
                        ? `Beginning of your DM with @${dmAgent?.handle || "agent"}`
                        : `Start of #${channel.name}`}
                  </div>
                ) : (
                  <div className="empty-state">
                    <MessageSquare size={34} />
                    <h2>No messages yet</h2>
                    <p>
                      {isDm
                        ? "Send a message to start."
                        : channelAgents.length === 0
                          ? "Add an agent, then say what you need."
                          : "Send a message below. Replies open on the side."}
                    </p>
                    {!isDm && channelAgents.length === 0 && (
                      <button type="button" className="empty-state-action" onClick={openChannelAgentsModal}>
                        <UserPlus size={16} /> Add agent
                      </button>
                    )}
                  </div>
                )
              ) : (
                <div className="empty-state">
                  <Hash size={34} />
                  <h2>No channels yet</h2>
                  <p>Create a channel to start working with agents.</p>
                </div>
              )}
            {rootMessages.map((message, index) => {
              const task = taskForMessage(message.id);
              const deferred = messageWindow.isDeferred(index);
              return <MessageRow
                key={message.id} data={rows[message.id]} actions={rowActions} variant="channel"
                compact={message.id !== messageScroll.unreadDividerId && isCompactFollowupMessage(message, rootMessages[index - 1])}
                dateDivider={index === 0 || !isSameCalendarDay(message.created_at, rootMessages[index - 1]?.created_at ?? "")}
                unreadDivider={message.id === messageScroll.unreadDividerId}
                saved={savedMessageIds.has(message.id)} expanded={expandedChannelMessageIds.has(message.id)}
                focused={message.id === activeRoot?.id} jumpFocused={focusedMessageId === message.id}
                tapFocused={tapFocusedMessageId === message.id}
                showImageThumbnails={showImageThumbnails}
                replyCount={threadReplyCounts[message.id] ?? 0} unreadReplyCount={threadUnreadCounts[message.id] ?? 0}
                taskNumber={task?.number} taskStatus={task?.status}
                deferred={deferred}
                deferredHeight={deferred ? messageWindow.deferredHeight(message) : messageWindow.lockedHeight(index, message)}
              />;
            })}
            <div className="message-list-bottom-anchor" aria-hidden="true" />
          </div>
          </div>
          {channel && syncing && <div className="message-list-syncing" role="status">Updating…</div>}
          {channel && messageScroll.restoring && <div className="message-list-restoring" role="status">Back to where you left off…</div>}
          {channel && messageScroll.showBackToBottom && (
            <button type="button" className="message-list-back-to-bottom" onClick={messageScroll.toBottom}>
              <ArrowDown size={15} />
              {messageScroll.unseenCount > 0
                ? `${messageScroll.unseenCount} new message${messageScroll.unseenCount === 1 ? "" : "s"}`
                : "Jump to latest"}
            </button>
          )}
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
      ) : activeTab === "tasks" ? (
        <TaskBoard key={channelId} tasks={visibleTasks} agents={agents} assigneeOptions={taskAssigneeOptions}
          titleDrafts={taskTitleDrafts} onTitleChange={setTaskTitleDraft} onTitleSave={saveTaskTitle}
          onAssign={claimTask} onStatusChange={updateTaskStatus} onOpen={openTask} />
      ) : activeTab === "wiki" ? (
        channel ? (
          <Suspense fallback={null}>
            <WikiPanel channel={channel} />
          </Suspense>
        ) : null
      ) : channel ? (
        <Suspense fallback={null}>
          <GithubPanel
            {...githubInbox}
            channel={channel}
            agents={taskAssigneeOptions}
            onCreateReviewTask={createGithubReviewTask}
            onCreateIssueTask={createGithubIssueTask}
            onOpenThread={(threadRootId) => {
              setActiveThreadId(threadRootId);
              setActiveTab("chat");
            }}
          />
        </Suspense>
      ) : null}

      {activeTab === "chat" && (
        <ConversationComposer
          channel={channel}
          isDm={isDm}
          dmAgent={dmAgent}
          mentionAgents={mentionAgents}
          antigravitySlashCommands={antigravitySlashCommands}
          channels={channels}
          draft={draft}
          draftAttachments={draftAttachments}
          setDraft={setDraft}
          resolveReferencePreviewItems={referencePreviewItemsForText}
          addDraftAttachments={addDraftAttachments}
          removeDraftAttachment={removeDraftAttachment}
          sendRootMessage={sendRootMessage}
        />
      )}
    </section>
  );
}

type ConversationComposerProps = {
  channel: Channel | null;
  isDm: boolean;
  dmAgent: Agent | null;
  mentionAgents: Agent[];
  antigravitySlashCommands: AntigravitySlashCommand[];
  channels: Channel[];
  draft: string;
  draftAttachments: DraftAttachment[];
  setDraft: (value: string) => void;
  resolveReferencePreviewItems: (text: string) => MessageReferencePreviewItem[];
  addDraftAttachments: (files: FileList | File[]) => void;
  removeDraftAttachment: (id: string) => void;
  sendRootMessage: (asTask?: boolean, bodyOverride?: string, attachmentsOverride?: DraftAttachment[]) => void;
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

function ConversationComposer({
  channel,
  isDm,
  dmAgent,
  mentionAgents,
  antigravitySlashCommands,
  channels,
  draft,
  draftAttachments,
  setDraft,
  resolveReferencePreviewItems,
  addDraftAttachments,
  removeDraftAttachment,
  sendRootMessage,
}: ConversationComposerProps) {
  const [sendAsTask, setSendAsTask] = useState(false);
  const [isComposerDragOver, setIsComposerDragOver] = useState(false);
  const composerDragDepthRef = useRef(0);
  const composerCompositionRef = useRef(false);
  const ignoreComposerCompositionEndRef = useRef(false);
  const taskToggleHandledAtRef = useRef(0);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const shouldUseShortPlaceholder = useMobileViewport();
  const usesSoftKeyboard = useCoarsePointer();
  const { text, updateText, commitText, markCommitted } = useBufferedComposerText(draft, channel?.id, setDraft, composerDraftKey("channel", channel?.id));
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
    if (isDm) setSendAsTask(false);
  }, [isDm]);

  useEffect(() => {
    composerDragDepthRef.current = 0;
    setIsComposerDragOver(false);
    closeMentionPicker();
    closeSlashPicker();
  }, [channel?.id]);

  // Mobile WebViews dismiss the soft keyboard when a tap blurs the focused
  // textarea, and the first tap is consumed by the dismissal.
  function preserveComposerFocus(event: ReactMouseEvent<HTMLElement>) {
    if (textareaRef.current && document.activeElement === textareaRef.current) {
      event.preventDefault();
    }
  }

  function handleTaskToggleMouseDown(event: ReactMouseEvent<HTMLElement>) {
    if (Date.now() - taskToggleHandledAtRef.current < 600) return;
    preserveComposerFocus(event);
    if (!channel) return;
    taskToggleHandledAtRef.current = Date.now();
    setSendAsTask((current) => !current);
  }

  function handleTaskTogglePointerDown(event: ReactPointerEvent<HTMLButtonElement>) {
    if (event.pointerType === "mouse") return;
    if (!channel) return;
    event.preventDefault();
    event.stopPropagation();
    taskToggleHandledAtRef.current = Date.now();
    setSendAsTask((current) => !current);
  }

  function handleTaskToggleClick() {
    if (!channel) return;
    if (Date.now() - taskToggleHandledAtRef.current < 600) return;
    setSendAsTask((current) => !current);
  }

  function submitComposer() {
    const body = textareaRef.current?.value ?? text;
    if (!channel || (!body.trim() && draftAttachments.length === 0)) return;
    if (composerCompositionRef.current) ignoreComposerCompositionEndRef.current = true;
    composerCompositionRef.current = false;
    markCommitted("");
    if (textareaRef.current) textareaRef.current.value = "";
    sendRootMessage(isDm ? false : sendAsTask, body, draftAttachments);
    closeMentionPicker();
    closeSlashPicker();
    focusComposer();
  }

  function handleComposerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (isImeComposing(event)) return;
    if (handleMentionKeyDown(event)) return;
    if (handleSlashKeyDown(event)) return;
    if (!usesSoftKeyboard && event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      submitComposer();
    }
  }

  function handleComposerDragEnter(event: DragEvent<HTMLElement>) {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    composerDragDepthRef.current += 1;
    event.dataTransfer.dropEffect = channel ? "copy" : "none";
    if (channel) setIsComposerDragOver(true);
  }

  function handleComposerDragOver(event: DragEvent<HTMLElement>) {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = channel ? "copy" : "none";
    if (channel) setIsComposerDragOver(true);
  }

  function handleComposerDragLeave(event: DragEvent<HTMLElement>) {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    composerDragDepthRef.current = Math.max(0, composerDragDepthRef.current - 1);
    if (composerDragDepthRef.current === 0) setIsComposerDragOver(false);
  }

  function handleComposerDrop(event: DragEvent<HTMLElement>) {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    composerDragDepthRef.current = 0;
    setIsComposerDragOver(false);
    if (!channel || event.dataTransfer.files.length === 0) return;
    addDraftAttachments(event.dataTransfer.files);
    focusComposer();
  }

  function handleComposerPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const imageFiles = Array.from(event.clipboardData.files).filter((file) => file.type.startsWith("image/"));
    if (imageFiles.length === 0) return;
    event.preventDefault();
    if (!channel) return;
    addDraftAttachments(imageFiles);
    focusComposer();
  }

  function applyComposerText(value: string, cursor: number | null) {
    const nextCursor = cursor ?? value.length;
    updateText(value);
    refreshMentionState(value, nextCursor);
    refreshSlashState(value, nextCursor);
  }

  const fullPlaceholder = channel
    ? isDm
      ? `Message @${dmAgent?.handle || "agent"}`
      : `Message #${channel.name}`
    : "Create a channel first";
  const placeholder = shouldUseShortPlaceholder
    ? channel ? "Message" : "No channel"
    : fullPlaceholder;

  return (
    <footer
      className={`composer ${isComposerDragOver ? "drag-over" : ""}`}
      onDragEnter={handleComposerDragEnter}
      onDragOver={handleComposerDragOver}
      onDragLeave={handleComposerDragLeave}
      onDrop={handleComposerDrop}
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
          if (event.target.files) addDraftAttachments(event.target.files);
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
          setDraft(nextText);
        }}
      />
      <DraftAttachmentsPreview attachments={draftAttachments} onRemove={removeDraftAttachment} />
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
          composerCompositionRef.current = true;
          ignoreComposerCompositionEndRef.current = false;
        }}
        onCompositionEnd={(event) => {
          composerCompositionRef.current = false;
          if (ignoreComposerCompositionEndRef.current) {
            ignoreComposerCompositionEndRef.current = false;
            event.currentTarget.value = "";
            markCommitted("");
            return;
          }
          applyComposerText(event.currentTarget.value, event.currentTarget.selectionStart);
        }}
        onChange={(event) => {
          if (composerCompositionRef.current || isInputComposing(event)) return;
          applyComposerText(event.target.value, event.target.selectionStart);
        }}
        onBlur={(event) => {
          composerCompositionRef.current = false;
          applyComposerText(event.currentTarget.value, event.currentTarget.selectionStart);
          commitText(event.currentTarget.value);
        }}
        onSelect={(event) => {
          const cursor = event.currentTarget.selectionStart;
          refreshMentionState(text, cursor);
          refreshSlashState(text, cursor);
        }}
        onKeyDown={handleComposerKeyDown}
        onPaste={handleComposerPaste}
        disabled={!channel}
        placeholder={placeholder}
        aria-label={fullPlaceholder}
      />
      <div className="composer-actions">
        <button
          type="button"
          className="attach-button"
          title="Attach files"
          aria-label="Attach files"
          disabled={!channel}
          onMouseDown={preserveComposerFocus}
          onClick={() => fileInputRef.current?.click()}
        >
          <Paperclip size={16} />
        </button>
        {!isDm && (
          <button
            type="button"
            className={`task-toggle ${sendAsTask ? "active" : ""}`}
            title={sendAsTask ? "Send as message" : "Send as task"}
            aria-label={sendAsTask ? "Send as message" : "Send as task"}
            aria-pressed={sendAsTask}
            disabled={!channel}
            onPointerDown={handleTaskTogglePointerDown}
            onMouseDown={handleTaskToggleMouseDown}
            onClick={handleTaskToggleClick}
          >
            <Flag size={15} />
            <span>Task</span>
          </button>
        )}
        <button
          className="send"
          title={sendAsTask && !isDm ? "Create task" : "Send message"}
          aria-label={sendAsTask && !isDm ? "Create task" : "Send message"}
          disabled={!channel || (!text.trim() && draftAttachments.length === 0)}
          onMouseDown={preserveComposerFocus}
          onClick={submitComposer}
        >
          <Send size={17} />
        </button>
      </div>
    </footer>
  );
}
