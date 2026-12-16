import { Bookmark, Check, CheckCircle2, Link2, MessageSquare, Quote } from "lucide-react";
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { useAgentReplyMode } from "../hooks/useAgentReplyMode";
import { useStreamingMessage } from "../hooks/useStreamingMessage";
import type { MessageRowData } from "../hooks/useMessageRows";
import type { MessageReferenceStore } from "../message-reference-store";
import type { ResolvedMessageReference } from "../message-references";
import { isPrimaryUnmodifiedClick } from "../message-interactions";
import { isRecentDirectTouch } from "../touch-bridge";
import { bodyOnlyAnnouncesArtifact } from "../artifacts";
import { messageHasVisibleContent, wasEdited } from "../message-grouping";
import { shouldCollapseMessage } from "../message-preview";
import type { Artifact, Message } from "../types";
import { formatClockTime, formatDateDivider, formatTime } from "../ui-utils";
import { AgentAvatar, AgentAvatarWithProfile } from "./AgentAvatar";
import { MessageAttachments } from "./MessageAttachments";
import { MessageArtifacts } from "./MessageArtifacts";
import { DecisionCard } from "./DecisionCard";
import { DecisionStoreContext, useMessageDecision } from "../decisions";
import { MessageMarkdown } from "./MessageMarkdown";
import { MessageReplySummary } from "./MessageReplySummary";

export type MessageRowAction = "reference" | "save" | "thread" | "expand" | "focus" | "copy-link";
export type MessageRowActions = {
  referenceStore: MessageReferenceStore;
  onAction: (message: Message, action: MessageRowAction) => void;
  onMenu: (message: Message, x: number, y: number) => void;
  onAgent: (handle: string) => void;
  onReference: (sourceMessageId: string, reference: ResolvedMessageReference) => void;
  onArtifact: (artifact: Artifact) => void;
  onMount?: (messageId: string, node: HTMLElement | null) => void;
};

type MessageRowProps = {
  data: MessageRowData;
  actions: MessageRowActions;
  variant: "channel" | "thread-root" | "reply";
  compact?: boolean;
  dateDivider?: boolean;
  /** Marks this message as the first unread one when the channel opened. */
  unreadDivider?: boolean;
  saved: boolean;
  expanded: boolean;
  focused?: boolean;
  jumpFocused: boolean;
  tapFocused?: boolean;
  /** Phones: float this thread message's compact icon actions at its top-right corner. */
  tapActions?: boolean;
  showImageThumbnails: boolean;
  replyCount?: number;
  unreadReplyCount?: number;
  taskNumber?: number;
  taskStatus?: string;
  /** When true, render a height-preserving `<article>` shell without Markdown DOM. */
  deferred?: boolean;
  deferredHeight?: number;
};

/** A phone has no hover and keeps long-press for text selection, so a tapped thread message floats its desktop-style icon actions at the top-right corner. */
function MessageTapActions({ saved, onAction }: { saved: boolean; onAction: (action: MessageRowAction) => void }) {
  const [linkCopied, setLinkCopied] = useState(false);
  useEffect(() => {
    if (!linkCopied) return;
    const timer = window.setTimeout(() => setLinkCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [linkCopied]);
  // The row toggles its actions on click, so a press on one must not reach it.
  const press = (action: MessageRowAction) => (event: MouseEvent) => {
    event.stopPropagation();
    onAction(action);
    if (action === "copy-link") setLinkCopied(true);
  };
  const copyLabel = linkCopied ? "Copied" : "Copy link";
  const saveLabel = saved ? "Saved" : "Save";
  return <div className="message-tap-actions" role="group" aria-label="Message actions">
    <button type="button" aria-label="Quote" title="Quote"
      onPointerDown={(event) => event.stopPropagation()} onClick={press("reference")}>
      <Quote size={15} aria-hidden="true" />
    </button>
    <button type="button" className={linkCopied ? "copied" : ""} aria-label={copyLabel} title={linkCopied ? "Copied" : "Copy thread link"}
      onPointerDown={(event) => event.stopPropagation()} onClick={press("copy-link")}>
      {linkCopied ? <Check size={15} aria-hidden="true" /> : <Link2 size={15} aria-hidden="true" />}
    </button>
    <button type="button" className={saved ? "saved" : ""} aria-label={saveLabel} title={saved ? "Remove from Saved" : "Save"} aria-pressed={saved}
      onPointerDown={(event) => event.stopPropagation()} onClick={press("save")}>
      <Bookmark size={15} aria-hidden="true" />
    </button>
  </div>;
}

const INTERACTIVE_TARGETS = "a,button,input,select,textarea,summary,[contenteditable='true'],[role='button'],[role='link'],.message-artifacts,.message-attachments,.decision-card";

export const MessageRow = memo(function MessageRow(props: MessageRowProps) {
  const {
    data, actions, variant, compact = false, dateDivider = false, unreadDivider = false,
    saved, focused = false, jumpFocused, tapFocused = false,
    deferred = false, deferredHeight,
  } = props;
  const message = data.message;
  const onMount = actions.onMount;
  const messageId = message.id;
  const nodeRef = useRef<HTMLElement | null>(null);
  const setNode = useCallback((node: HTMLElement | null) => {
    nodeRef.current = node;
    onMount?.(messageId, node);
  }, [messageId, onMount]);
  useLayoutEffect(() => {
    if (nodeRef.current) onMount?.(messageId, nodeRef.current);
  }, [deferred, messageId, onMount]);
  const decisionStore = useContext(DecisionStoreContext);
  const hasDecision = message.sender_role === "system" && Boolean(decisionStore?.get(messageId));
  const channel = variant === "channel";
  const root = variant === "thread-root";
  // Lantor raises its own decision cards as system messages; they render as cards.
  const system = message.sender_role === "system" && !hasDecision;
  const act = (action: MessageRowAction) => actions.onAction(message, action);
  return <>
    {dateDivider && <div className="message-date-divider" role="separator"><span /><time dateTime={message.created_at}>{formatDateDivider(message.created_at)}</time><span /></div>}
    {unreadDivider && <div className="message-unread-divider" role="separator"><span /><b>New messages</b><span /></div>}
    <article
      ref={setNode}
      data-message-id={message.id}
      data-message-seq={message.seq}
      data-deferred={deferred ? "true" : undefined}
      data-jump-focused={deferred ? undefined : jumpFocused ? "true" : "false"}
      data-streaming={!deferred && message.delivery_state === "streaming" ? "true" : undefined}
      className={[
        "message-render-boundary",
        deferred ? "message-row-deferred" : "",
        channel && !system ? "message-card" : root ? "thread-root" : "",
        system ? "system-message" : "",
        compact ? "compact" : "",
        !deferred && focused ? "focused" : "",
        !deferred && saved ? "saved" : "",
        !deferred && tapFocused ? "tap-focused" : "",
      ].filter(Boolean).join(" ")}
      style={deferredHeight !== undefined ? { height: `${deferredHeight}px`, minHeight: `${deferredHeight}px` } : undefined}
      onClick={deferred ? undefined : (event) => {
        if (system || !isPrimaryUnmodifiedClick(event) || window.getSelection()?.toString().trim()) return;
        if (channel) {
          if (event.nativeEvent.composedPath().some((node) => node instanceof Element && node.matches(INTERACTIVE_TARGETS))
            || (event.target instanceof Element && event.target.closest(INTERACTIVE_TARGETS))) return;
          if (window.matchMedia("(max-width: 760px)").matches) act("thread");
          else if (document.documentElement.dataset.inputMode === "touch" || isRecentDirectTouch()) act("focus");
        } else act("focus");
      }}
      onContextMenu={deferred ? undefined : (event) => {
        if (system || window.matchMedia("(hover: none)").matches) return;
        event.preventDefault(); event.stopPropagation(); actions.onMenu(message, event.clientX, event.clientY);
      }}
    >
      {!deferred && <MessageRowContent {...props} />}
    </article>
  </>;
});

function MessageRowContent({
  data, actions, variant, compact = false, saved, expanded,
  tapActions = false, showImageThumbnails,
  replyCount = 0, unreadReplyCount = 0, taskNumber, taskStatus,
}: MessageRowProps) {
  const { agent, deletedAgent, ownerAvatar, references, reply } = data;
  const finalOnly = useAgentReplyMode() === "final";
  const message = useStreamingMessage(data.message, finalOnly);
  const decision = useMessageDecision(message.id);
  const channel = variant === "channel";
  const root = variant === "thread-root";
  // Lantor raises its own decision cards as system messages; they render as cards.
  const system = message.sender_role === "system" && !decision;
  // The artifact card already shows what this body says.
  const bodyHidden = bodyOnlyAnnouncesArtifact(message);
  const collapsible = !decision && !bodyHidden && message.delivery_state !== "streaming" && shouldCollapseMessage(message.body);
  const act = (action: MessageRowAction) => actions.onAction(message, action);
  const body = message.body.trim() && !bodyHidden ? (
    <MessageMarkdown
      body={message.body}
      references={references}
      streamingReferenceStore={data.message.delivery_state === "streaming" ? actions.referenceStore : undefined}
      sourceMessageId={message.id}
      onOpenReference={actions.onReference}
      onLocalAgentLink={actions.onAgent}
      scrollKey={`message:${message.id}`}
      channelId={message.channel_id}
      attachments={message.attachments}
      streaming={message.delivery_state === "streaming"}
    />
  ) : null;
  const avatar = compact ? <time className="message-compact-time" dateTime={message.created_at}>{formatClockTime(message.created_at)}</time>
    : agent ? <button type="button" className="message-agent-avatar-trigger" aria-label={`View @${agent.handle} details`}
      onClick={(event) => { event.stopPropagation(); actions.onAgent(agent.handle); }}><AgentAvatarWithProfile agent={agent} /></button>
    : deletedAgent ? <AgentAvatar agent={deletedAgent} size="md" title={`@${deletedAgent.handle} has been deleted`} />
    : ownerAvatar ? <AgentAvatar agent={ownerAvatar} size="md" showStatus={false} />
    : <div className="avatar">{message.sender_name.slice(0, 1)}</div>;
  const saveLabel = saved ? "Remove from Saved" : "Save";
  const contents = <>
    {avatar}
    <div className={channel ? "message-body" : root ? "thread-message-content" : "reply-body"}>
      {!compact && <div className="meta">
        <strong>{message.sender_name}</strong><span>{message.sender_role}</span><time>{formatTime(message.created_at)}</time>
        {wasEdited(message) && <span className="edited-indicator">edited</span>}
        {taskNumber !== undefined && <mark><CheckCircle2 size={14} /> #{taskNumber} · {taskStatus?.replace("_", " ")}</mark>}
        {/* Phones save from the actions of a tapped thread message; the tag only marks saved messages. */}
        {saved && <button type="button" className="message-save-button mobile-message-save-tag saved"
          title={saveLabel} aria-label={saveLabel} aria-pressed={saved}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => { event.stopPropagation(); act("save"); }}><Bookmark size={14} /></button>}
      </div>}
      <div className="message-hover-actions" aria-label="Message actions">
        <button type="button" data-tooltip="Quote" title="Quote" aria-label="Quote"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => { event.stopPropagation(); act("reference"); }}><Quote size={14} /></button>
        {channel && <button type="button" data-tooltip={replyCount > 0 ? "View thread" : "Reply in thread"}
          title={replyCount > 0 ? "View replies" : "Reply in thread"} aria-label={replyCount > 0 ? "View replies" : "Reply in thread"}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => { event.stopPropagation(); if (isPrimaryUnmodifiedClick(event)) act("thread"); }}><MessageSquare size={14} /></button>}
        <button type="button" className={saved ? "saved" : ""} data-tooltip={saved ? "Remove from Saved" : "Save"} title={saveLabel} aria-label={saveLabel}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => { event.stopPropagation(); act("save"); }}><Bookmark size={14} /></button>
      </div>
      {tapActions && <MessageTapActions saved={saved} onAction={act} />}
      {decision ? <DecisionCard decision={decision} /> : (message.delivery_state !== "streaming" || messageHasVisibleContent(message)) && <>
        <div className={collapsible && !expanded ? "message-long-preview collapsed" : "message-long-preview"} data-find-text>{body}</div>
        {collapsible && <button type="button" className="message-expand-button" aria-expanded={expanded}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => { event.stopPropagation(); act("expand"); }}>{expanded ? "Show less" : "Show more"}</button>}
      </>}
      <MessageAttachments attachments={message.attachments} showImageThumbnails={showImageThumbnails} />
      <MessageArtifacts artifacts={message.artifacts} onOpenArtifact={actions.onArtifact} />
      {message.delivery_state === "streaming" && !message.body.trim() && <div className="message-stream-state" role="status">{finalOnly ? "Finishing up…" : "Writing…"}</div>}
      {message.delivery_state === "sending" && <div className="message-stream-state sending">Sending…</div>}
      {message.delivery_state === "error" && <div className="message-stream-state error">Reply stopped</div>}
      {channel && reply && <MessageReplySummary reply={reply} replyCount={replyCount} unreadReplyCount={unreadReplyCount} onOpenThread={() => act("thread")} />}
    </div>
  </>;
  return system
    ? <div className="system-message-line" data-find-text>{body}<time data-find-skip>{formatTime(message.created_at)}</time></div>
    : root ? <div className="thread-message-with-avatar">{contents}</div> : contents;
}
