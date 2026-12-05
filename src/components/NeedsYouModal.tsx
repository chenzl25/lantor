import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ClipboardCheck,
  Clock3,
  FileText,
  Hand,
  Hourglass,
  Layers,
  List,
  MessageSquare,
  RotateCcw,
  Sparkles,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode, type TouchEvent as ReactTouchEvent } from "react";
import { formatIdle, type NeedsYou, type NeedsYouTask } from "../decisions";
import type { FleetEntry, FleetSnapshot } from "../fleet-status";
import { isDomImeComposing, isEditableTarget } from "../input-utils";
import { clampDeckIndex, deriveTriageItems, orderTriageItems, type TriageItem } from "../triage-deck";
import type { Agent, Artifact, Decision, Message, Task, ThreadActivity } from "../types";
import { formatTime } from "../ui-utils";
import { AgentAvatar } from "./AgentAvatar";
import { DecisionCard } from "./DecisionCard";
import { DialogHeader } from "./DialogHeader";
import { DialogSurface } from "./DialogSurface";
import { PushNotificationsRow } from "./PushNotificationsRow";

const NEEDS_YOU_VIEW_STORAGE_KEY = "lantor.needsYouViewMode";

type NeedsYouViewMode = "deck" | "list";

function loadViewMode(): NeedsYouViewMode {
  try {
    return window.localStorage.getItem(NEEDS_YOU_VIEW_STORAGE_KEY) === "list" ? "list" : "deck";
  } catch {
    return "deck";
  }
}

type NeedsYouModalProps = {
  open: boolean;
  mobileNavigation?: ReactNode;
  needsYou: NeedsYou;
  agents: Agent[];
  messages?: readonly Message[];
  threadActivities?: readonly ThreadActivity[];
  artifacts?: readonly Artifact[];
  fleet?: FleetSnapshot;
  onOpenDecision: (decision: Decision) => void;
  onOpenTask: (task: Task) => void;
  onMarkTaskDone: (task: Task) => Promise<void>;
  onReopenTask?: (task: Task) => Promise<void>;
  onOpenFleetEntry?: (entry: FleetEntry) => void;
  onClose: () => void;
};

function Section({ icon, title, hint, count, children }: {
  icon: ReactNode;
  title: string;
  hint: string;
  count: number;
  children: ReactNode;
}) {
  if (count === 0) return null;
  return (
    <section className="needs-you-section" aria-label={title}>
      <header className="needs-you-section-head">
        {icon}
        <h3>{title}</h3>
        <span className="needs-you-count">{count}</span>
        <small>{hint}</small>
      </header>
      {children}
    </section>
  );
}

function TaskRow({ item, agents, onOpen, onDone }: {
  item: NeedsYouTask;
  agents: Agent[];
  onOpen: (task: Task) => void;
  onDone?: (task: Task) => void;
}) {
  const { task } = item;
  const assignee = agents.find((agent) => agent.id === task.assignee_id) ?? null;
  return (
    <article className="needs-you-task">
      <button type="button" className="needs-you-task-main" onClick={() => onOpen(task)}
        aria-label={`Open task #${task.number}: ${task.title}`}>
        <span className="needs-you-task-avatar" aria-hidden="true">
          {assignee ? <AgentAvatar agent={assignee} size="sm" showStatus={false} /> : <ClipboardCheck size={16} />}
        </span>
        <span className="needs-you-task-text">
          <strong>#{task.number} {task.title}</strong>
          <small>
            #{task.channel_name}
            {" · "}{assignee ? `@${assignee.handle}` : task.assignee_name ?? "unassigned"}
            {" · "}{task.status.replace("_", " ")}
            {" · "}{formatIdle(item.idleMs)}
          </small>
        </span>
      </button>
      {onDone && (
        <button type="button" className="needs-you-task-done" onClick={() => onDone(task)}
          title="Mark done" aria-label={`Mark task #${task.number} done`}>
          <CheckCircle2 size={16} /> Done
        </button>
      )}
    </article>
  );
}

function triageKindLabel(kind: TriageItem["kind"]) {
  if (kind === "decision") return "Decision";
  if (kind === "review") return "To review";
  return "Stuck";
}

function triageItemTitle(item: TriageItem) {
  return item.kind === "decision" ? item.decision.title : `#${item.item.task.number} ${item.item.task.title}`;
}

function triageItemChannel(item: TriageItem) {
  return item.kind === "decision" ? item.channelName : item.item.task.channel_name;
}

function triageItemActor(item: TriageItem) {
  if (item.kind === "decision") {
    return item.decision.requester_handle ? `@${item.decision.requester_handle}` : item.requester ? `@${item.requester.handle}` : "Lantor";
  }
  return item.assignee ? `@${item.assignee.handle}` : item.item.task.assignee_name ?? "unassigned";
}

export function NeedsYouModal({
  open,
  mobileNavigation,
  needsYou,
  agents,
  messages,
  threadActivities,
  artifacts,
  fleet,
  onOpenDecision,
  onOpenTask,
  onMarkTaskDone,
  onReopenTask,
  onOpenFleetEntry,
  onClose,
}: NeedsYouModalProps) {
  // Hide a row as soon as Done / Send back is clicked; it returns if the update fails.
  const [completing, setCompleting] = useState<ReadonlySet<string>>(() => new Set());
  const [viewMode, setViewMode] = useState<NeedsYouViewMode>(loadViewMode);
  const [activeIndex, setActiveIndex] = useState(0);
  const [deferredIds, setDeferredIds] = useState<string[]>([]);
  const [clearedCount, setClearedCount] = useState(0);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const swipeRef = useRef<{
    startX: number;
    startY: number;
    lastX: number;
    startTime: number;
    locked: "horizontal" | "vertical" | null;
  } | null>(null);

  useEffect(() => {
    if (!open) {
      setDeferredIds([]);
      setClearedCount(0);
      setActiveIndex(0);
    }
  }, [open]);

  function selectViewMode(next: NeedsYouViewMode) {
    setViewMode(next);
    try {
      window.localStorage.setItem(NEEDS_YOU_VIEW_STORAGE_KEY, next);
    } catch {
      // Ignore storage quota / privacy mode failures.
    }
  }

  const rawDeckItems = useMemo(
    () => deriveTriageItems({
      needsYou,
      agents,
      messages,
      threadActivities,
      artifacts,
      completingTaskIds: completing,
    }),
    [needsYou, agents, messages, threadActivities, artifacts, completing],
  );

  const deckItems = useMemo(
    () => orderTriageItems(rawDeckItems, deferredIds),
    [rawDeckItems, deferredIds],
  );

  const safeIndex = clampDeckIndex(activeIndex, deckItems.length);
  const activeItem = deckItems[safeIndex] ?? null;

  useEffect(() => {
    if (safeIndex !== activeIndex) setActiveIndex(safeIndex);
  }, [safeIndex, activeIndex]);

  const markDone = (task: Task) => {
    setCompleting((current) => new Set(current).add(task.id));
    setClearedCount((count) => count + 1);
    void onMarkTaskDone(task).catch(() => {
      setClearedCount((count) => Math.max(0, count - 1));
    }).finally(() => {
      setCompleting((current) => {
        const next = new Set(current);
        next.delete(task.id);
        return next;
      });
    });
  };

  const reopenTask = (task: Task) => {
    if (!onReopenTask) return;
    setCompleting((current) => new Set(current).add(task.id));
    setClearedCount((count) => count + 1);
    void onReopenTask(task).catch(() => {
      setClearedCount((count) => Math.max(0, count - 1));
    }).finally(() => {
      setCompleting((current) => {
        const next = new Set(current);
        next.delete(task.id);
        return next;
      });
    });
  };

  const deferActive = () => {
    if (!activeItem || deckItems.length <= 1) return;
    setDeferredIds((current) => [...current.filter((id) => id !== activeItem.id), activeItem.id]);
    if (safeIndex >= deckItems.length - 1) setActiveIndex(0);
  };

  const stepDeck = (delta: number) => {
    if (deckItems.length <= 1) return;
    setActiveIndex((current) => (clampDeckIndex(current, deckItems.length) + delta + deckItems.length) % deckItems.length);
  };

  const openItemThread = (item: TriageItem) => {
    if (item.kind === "decision") onOpenDecision(item.decision);
    else onOpenTask(item.item.task);
  };

  useEffect(() => {
    if (!open || viewMode !== "deck" || !activeItem) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || isDomImeComposing(event)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableTarget(event.target)) return;
      const key = event.key.toLowerCase();
      if (key === "j" || event.key === "ArrowRight") {
        if (deckItems.length <= 1) return;
        event.preventDefault();
        stepDeck(1);
        return;
      }
      if (key === "k" || event.key === "ArrowLeft") {
        if (deckItems.length <= 1) return;
        event.preventDefault();
        stepDeck(-1);
        return;
      }
      if (key === "s" && deckItems.length > 1) {
        event.preventDefault();
        deferActive();
        return;
      }
      if (key === "o") {
        event.preventDefault();
        openItemThread(activeItem);
        return;
      }
      if (key === "d" && activeItem.kind !== "decision") {
        event.preventDefault();
        markDone(activeItem.item.task);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, viewMode, activeItem, deckItems.length, safeIndex]);

  if (!open) return null;

  const { decisions } = needsYou;
  const reviews = needsYou.reviews.filter((item) => !completing.has(item.task.id));
  const stalled = needsYou.stalled.filter((item) => !completing.has(item.task.id));
  const empty = deckItems.length === 0;
  const workingCount = fleet?.working.length ?? 0;

  const summary = [
    decisions.length ? `${decisions.length} ${decisions.length === 1 ? "decision" : "decisions"}` : null,
    reviews.length ? `${reviews.length} to review` : null,
    stalled.length ? `${stalled.length} stuck` : null,
    clearedCount > 0 && !empty ? `${clearedCount} cleared` : null,
  ].filter(Boolean).join(" · ");

  const emptySubtitle = workingCount > 0
    ? `${workingCount} ${workingCount === 1 ? "agent" : "agents"} running smoothly`
    : "Nothing is waiting on you";

  // Direct inline transform swipe gesture for mobile deck triage (no React
  // re-render per touchmove frame, keeping 60/120fps on WebKit).
  const onCardTouchStart = (event: ReactTouchEvent<HTMLDivElement>) => {
    if (deckItems.length <= 1 || event.touches.length !== 1) return;
    const touch = event.touches[0];
    // Reserve the left 28px edge for the app's back swipe.
    if (touch.clientX <= 28) return;
    swipeRef.current = {
      startX: touch.clientX,
      startY: touch.clientY,
      lastX: touch.clientX,
      startTime: Date.now(),
      locked: null,
    };
    if (cardRef.current) cardRef.current.style.transition = "none";
  };

  const onCardTouchMove = (event: ReactTouchEvent<HTMLDivElement>) => {
    const state = swipeRef.current;
    if (!state || event.touches.length !== 1) return;
    const touch = event.touches[0];
    const dx = touch.clientX - state.startX;
    const dy = touch.clientY - state.startY;
    if (state.locked === null) {
      if (Math.abs(dx) < 12 && Math.abs(dy) < 12) return;
      state.locked = Math.abs(dx) > Math.abs(dy) * 1.35 ? "horizontal" : "vertical";
    }
    if (state.locked !== "horizontal") return;
    state.lastX = touch.clientX;
    const card = cardRef.current;
    if (!card) return;
    const clamped = Math.max(-140, Math.min(140, dx));
    card.style.transform = `translate3d(${clamped}px, 0, 0) rotate(${(clamped / 140) * 2.2}deg)`;
  };

  const onCardTouchEnd = () => {
    const state = swipeRef.current;
    swipeRef.current = null;
    const card = cardRef.current;
    if (!state || !card) return;
    const dx = state.lastX - state.startX;
    const elapsed = Math.max(1, Date.now() - state.startTime);
    const velocity = Math.abs(dx) / elapsed;
    card.style.transition = "transform 180ms ease";
    card.style.transform = "";
    if (state.locked !== "horizontal") return;
    if (dx <= -76 || (dx <= -36 && velocity >= 0.45)) {
      deferActive();
    } else if (dx >= 76 || (dx >= 36 && velocity >= 0.45)) {
      stepDeck(-1);
    }
  };

  const headerActions = !empty ? (
    <div className="needs-you-view-switch" role="group" aria-label="Triage view mode">
      <button
        type="button"
        className={viewMode === "deck" ? "active" : ""}
        aria-pressed={viewMode === "deck"}
        onClick={() => selectViewMode("deck")}
        title="Focused Triage Deck"
      >
        <Layers size={14} aria-hidden="true" />
        <span>Deck</span>
      </button>
      <button
        type="button"
        className={viewMode === "list" ? "active" : ""}
        aria-pressed={viewMode === "list"}
        onClick={() => selectViewMode("list")}
        title="All items list"
      >
        <List size={14} aria-hidden="true" />
        <span>List</span>
      </button>
    </div>
  ) : undefined;

  return (
    <DialogSurface label="Needs you" backdropClassName="search-backdrop" className="activity-feed-panel needs-you-panel" onClose={onClose}>
      <DialogHeader
        title="Needs you"
        subtitle={empty ? emptySubtitle : summary}
        actions={headerActions}
        closeLabel="Close Needs you"
        onClose={onClose}
      />

      <div className="activity-feed-body needs-you-body">
        <PushNotificationsRow />

        {empty && (
          <div className="triage-all-clear">
            <span className="triage-all-clear-icon" aria-hidden="true">
              <CheckCircle2 size={28} />
            </span>
            <h3>All clear</h3>
            <p>
              {clearedCount > 0
                ? `Cleared ${clearedCount} ${clearedCount === 1 ? "item" : "items"} — your agents are unblocked.`
                : "Decisions and reviews waiting on you show up here."}
            </p>
            {fleet && fleet.working.length > 0 && (
              <div className="triage-all-clear-fleet" aria-label="Running agents">
                <span className="triage-all-clear-fleet-label">
                  <Sparkles size={13} aria-hidden="true" />
                  {fleet.working.length} {fleet.working.length === 1 ? "agent" : "agents"} running smoothly
                </span>
                <div className="triage-all-clear-chips">
                  {fleet.working.map((entry) => (
                    <button
                      key={entry.key}
                      type="button"
                      className="triage-all-clear-chip"
                      onClick={() => {
                        onClose();
                        onOpenFleetEntry?.(entry);
                      }}
                    >
                      <AgentAvatar agent={entry.agent} size="sm" showStatus={false} />
                      <strong>@{entry.agent.handle}</strong>
                      <span>{entry.headline}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {!empty && viewMode === "deck" && activeItem && (
          <div className="triage-deck">
            <div className="triage-deck-bar">
              <div className="triage-deck-progress">
                <span className="triage-deck-counter" aria-live="polite">
                  {safeIndex + 1} / {deckItems.length}
                </span>
                <span className={`triage-kind-pill is-${activeItem.kind}`}>
                  {activeItem.kind === "decision" && <Hand size={12} aria-hidden="true" />}
                  {activeItem.kind === "review" && <ClipboardCheck size={12} aria-hidden="true" />}
                  {activeItem.kind === "stalled" && <Hourglass size={12} aria-hidden="true" />}
                  {triageKindLabel(activeItem.kind)}
                </span>
                <div className="triage-deck-dots" aria-hidden="true">
                  {deckItems.slice(0, 12).map((entry, index) => (
                    <span
                      key={entry.id}
                      className={`triage-deck-dot is-${entry.kind} ${index === safeIndex ? "is-active" : ""}`}
                    />
                  ))}
                </div>
              </div>
              {deckItems.length > 1 && (
                <div className="triage-deck-nav" role="group" aria-label="Card navigation">
                  <button
                    type="button"
                    className="triage-deck-nav-btn"
                    aria-label="Previous card"
                    title="Previous card (K)"
                    onClick={() => stepDeck(-1)}
                  >
                    <ChevronLeft size={16} />
                  </button>
                  <button
                    type="button"
                    className="triage-deck-nav-btn"
                    aria-label="Next card"
                    title="Next card (J)"
                    onClick={() => stepDeck(1)}
                  >
                    <ChevronRight size={16} />
                  </button>
                </div>
              )}
            </div>

            <div className={`triage-deck-stack ${deckItems.length > 1 ? "has-more" : ""}`}>
              <div
                ref={cardRef}
                className={`triage-card is-${activeItem.kind}`}
                onTouchStart={onCardTouchStart}
                onTouchMove={onCardTouchMove}
                onTouchEnd={onCardTouchEnd}
                onTouchCancel={onCardTouchEnd}
              >
                {activeItem.kind === "decision" ? (
                  <>
                    <div className="triage-card-meta">
                      <span className="triage-card-actor">
                        {activeItem.requester && <AgentAvatar agent={activeItem.requester} size="sm" showStatus={false} />}
                        <strong>{triageItemActor(activeItem)}</strong>
                      </span>
                      <span className="triage-meta-chip">#{activeItem.channelName}</span>
                      <time dateTime={activeItem.createdAt}>{formatTime(activeItem.createdAt)}</time>
                      <button
                        type="button"
                        className="triage-open-thread"
                        onClick={() => onOpenDecision(activeItem.decision)}
                        title="Open conversation (O)"
                        aria-label={`Open the conversation for ${activeItem.decision.title}`}
                      >
                        <MessageSquare size={14} aria-hidden="true" />
                        <span>Open</span>
                      </button>
                    </div>
                    <DecisionCard
                      key={activeItem.decision.id}
                      decision={activeItem.decision}
                      compact
                      keyboardActive
                      onResolved={() => setClearedCount((count) => count + 1)}
                    />
                    {deckItems.length > 1 && (
                      <div className="triage-card-footer">
                        <button
                          type="button"
                          className="triage-defer-btn"
                          onClick={deferActive}
                          title="Move to back of deck (S)"
                        >
                          <Clock3 size={14} aria-hidden="true" />
                          <span>Defer to back</span>
                        </button>
                      </div>
                    )}
                  </>
                ) : (
                  <>
                    <div className="triage-card-meta">
                      <span className="triage-card-actor">
                        {activeItem.assignee
                          ? <AgentAvatar agent={activeItem.assignee} size="sm" showStatus={false} />
                          : <ClipboardCheck size={16} aria-hidden="true" />}
                        <strong>{triageItemActor(activeItem)}</strong>
                      </span>
                      <span className="triage-meta-chip">#{activeItem.item.task.channel_name}</span>
                      <span className="triage-meta-chip">#{activeItem.item.task.number}</span>
                      <time>{formatIdle(activeItem.item.idleMs)}</time>
                    </div>

                    <h3 className="triage-task-title">{activeItem.item.task.title}</h3>

                    {activeItem.latestSummary && (
                      <blockquote className="triage-context-slice">
                        {activeItem.latestAuthor && <span className="triage-context-author">{activeItem.latestAuthor}</span>}
                        <p>{activeItem.latestSummary}</p>
                      </blockquote>
                    )}

                    {(activeItem.replyCount > 0 || activeItem.artifactCount > 0) && (
                      <div className="triage-context-stats">
                        {activeItem.replyCount > 0 && (
                          <span>
                            <MessageSquare size={13} aria-hidden="true" />
                            {activeItem.replyCount} {activeItem.replyCount === 1 ? "reply" : "replies"}
                          </span>
                        )}
                        {activeItem.artifactCount > 0 && (
                          <span>
                            <FileText size={13} aria-hidden="true" />
                            {activeItem.artifactCount} {activeItem.artifactCount === 1 ? "report" : "reports"}
                          </span>
                        )}
                      </div>
                    )}

                    <div className="triage-task-actions">
                      <button
                        type="button"
                        className="needs-you-task-done triage-primary-action"
                        onClick={() => markDone(activeItem.item.task)}
                        title="Mark done (D)"
                        aria-label={`Mark task #${activeItem.item.task.number} done`}
                      >
                        <CheckCircle2 size={16} aria-hidden="true" />
                        <span>Approve &amp; Done</span>
                        <kbd aria-hidden="true">D</kbd>
                      </button>
                      {activeItem.kind === "review" && onReopenTask && (
                        <button
                          type="button"
                          className="triage-secondary-action"
                          onClick={() => reopenTask(activeItem.item.task)}
                          title="Move back to In progress"
                        >
                          <RotateCcw size={14} aria-hidden="true" />
                          <span>Send back</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="triage-secondary-action"
                        onClick={() => onOpenTask(activeItem.item.task)}
                        title="Open thread (O)"
                        aria-label={`Open task #${activeItem.item.task.number}: ${activeItem.item.task.title}`}
                      >
                        <MessageSquare size={14} aria-hidden="true" />
                        <span>Open thread</span>
                        <kbd aria-hidden="true">O</kbd>
                      </button>
                      {deckItems.length > 1 && (
                        <button
                          type="button"
                          className="triage-defer-btn"
                          onClick={deferActive}
                          title="Move to back of deck (S)"
                        >
                          <Clock3 size={14} aria-hidden="true" />
                          <span>Defer</span>
                        </button>
                      )}
                    </div>
                  </>
                )}
              </div>
            </div>

            <div className="triage-shortcuts-hint" aria-hidden="true">
              {deckItems.length > 1 && <span><kbd>J</kbd><kbd>K</kbd> Navigate</span>}
              {activeItem.kind === "decision" ? (
                <>
                  <span><kbd>1</kbd>–<kbd>{Math.max(2, activeItem.decision.options.length)}</kbd> Pick</span>
                  <span><kbd>↵</kbd> Send</span>
                  <span><kbd>N</kbd> Note</span>
                </>
              ) : (
                <span><kbd>D</kbd> Done</span>
              )}
              <span><kbd>O</kbd> Thread</span>
              {deckItems.length > 1 && <span><kbd>S</kbd> Defer</span>}
            </div>

            {deckItems.length > 1 && (
              <section className="triage-queue" aria-label="Triage queue">
                <header className="triage-queue-head">
                  <h3>Queue</h3>
                  <span>{deckItems.length} waiting</span>
                </header>
                <div className="triage-queue-list">
                  {deckItems.map((entry, index) => {
                    const isActive = index === safeIndex;
                    return (
                      <div
                        key={entry.id}
                        className={`triage-queue-row is-${entry.kind} ${isActive ? "is-active" : ""}`}
                      >
                        <button
                          type="button"
                          className="triage-queue-select"
                          aria-current={isActive ? "true" : undefined}
                          onClick={() => setActiveIndex(index)}
                        >
                          <span className={`triage-queue-icon is-${entry.kind}`} aria-hidden="true">
                            {entry.kind === "decision" && <Hand size={14} />}
                            {entry.kind === "review" && <ClipboardCheck size={14} />}
                            {entry.kind === "stalled" && <Hourglass size={14} />}
                          </span>
                          <span className="triage-queue-text">
                            <strong>{triageItemTitle(entry)}</strong>
                            <small>
                              #{triageItemChannel(entry)} · {triageItemActor(entry)}
                            </small>
                          </span>
                          {isActive && <span className="triage-queue-now">Active</span>}
                        </button>
                        {!isActive && entry.kind === "review" && (
                          <button
                            type="button"
                            className="needs-you-task-done triage-queue-done"
                            onClick={() => markDone(entry.item.task)}
                            title="Mark done"
                            aria-label={`Mark task #${entry.item.task.number} done`}
                          >
                            <CheckCircle2 size={15} aria-hidden="true" /> Done
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            )}
          </div>
        )}

        {!empty && viewMode === "list" && (
          <>
            <Section icon={<Hand size={16} />} title="Decisions" hint="Agents wait for your answer" count={decisions.length}>
              {decisions.map((decision) => {
                const requester = agents.find((agent) => agent.id === decision.requester_agent_id) ?? null;
                return (
                  <article key={decision.id} className="needs-you-decision">
                    <button type="button" className="needs-you-decision-meta" onClick={() => onOpenDecision(decision)}
                      aria-label={`Open the conversation for ${decision.title}`}>
                      {requester && <AgentAvatar agent={requester} size="sm" showStatus={false} />}
                      <strong>{decision.requester_handle ? `@${decision.requester_handle}` : decision.requester_agent_id ? "Agent" : "Lantor"}</strong>
                      <span>#{decision.channel_name}</span>
                      <time dateTime={decision.created_at}>{formatTime(decision.created_at)}</time>
                      <MessageSquare size={14} />
                    </button>
                    <DecisionCard decision={decision} compact onResolved={() => setClearedCount((count) => count + 1)} />
                  </article>
                );
              })}
            </Section>

            <Section icon={<ClipboardCheck size={16} />} title="To review" hint="Agents say these are done" count={reviews.length}>
              {reviews.map((item) => (
                <TaskRow key={item.task.id} item={item} agents={agents} onOpen={onOpenTask} onDone={markDone} />
              ))}
            </Section>

            <Section icon={<Hourglass size={16} />} title="Stuck" hint="No progress in 3+ days" count={stalled.length}>
              {stalled.map((item) => (
                <TaskRow key={item.task.id} item={item} agents={agents} onOpen={onOpenTask} />
              ))}
            </Section>
          </>
        )}
      </div>
      {mobileNavigation}
    </DialogSurface>
  );
}
