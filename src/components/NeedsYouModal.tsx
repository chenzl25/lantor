import {
  CheckCircle2,
  ChevronDown,
  ClipboardCheck,
  Clock3,
  FileText,
  Hand,
  Hourglass,
  MessageSquare,
  RotateCcw,
  Sparkles,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode, type TouchEvent as ReactTouchEvent } from "react";
import { formatIdle, type NeedsYou } from "../decisions";
import type { FleetEntry, FleetSnapshot } from "../fleet-status";
import { useMobileViewport } from "../hooks/useMobileViewport";
import { isDomImeComposing, isEditableTarget } from "../input-utils";
import {
  clampDeckIndex,
  deriveTriageItems,
  filterTriageItems,
  groupTriageItems,
  orderTriageItems,
  type TriageFilter,
  type TriageGroupKind,
  type TriageItem,
} from "../triage-deck";
import type { Agent, Artifact, Decision, Message, Task, ThreadActivity } from "../types";
import { formatTime } from "../ui-utils";
import { AgentAvatar } from "./AgentAvatar";
import { DecisionCard } from "./DecisionCard";
import { DialogHeader } from "./DialogHeader";
import { DialogSurface } from "./DialogSurface";
import { PushNotificationsRow } from "./PushNotificationsRow";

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

function triageKindLabel(kind: TriageItem["kind"]) {
  if (kind === "decision") return "Decision";
  if (kind === "review") return "To review";
  return "Stuck";
}

function triageGroupLabel(kind: TriageGroupKind) {
  if (kind === "decision") return "Decisions";
  if (kind === "review") return "To review";
  if (kind === "stalled") return "Stuck";
  return "Deferred";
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

function triageItemTiming(item: TriageItem) {
  return item.kind === "decision" ? formatTime(item.createdAt) : formatIdle(item.item.idleMs);
}

function TriageKindIcon({ kind, size = 14 }: { kind: TriageItem["kind"]; size?: number }) {
  if (kind === "decision") return <Hand size={size} aria-hidden="true" />;
  if (kind === "review") return <ClipboardCheck size={size} aria-hidden="true" />;
  return <Hourglass size={size} aria-hidden="true" />;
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
  const [filter, setFilter] = useState<TriageFilter>("all");
  const [activeIndex, setActiveIndex] = useState(0);
  const [deferredIds, setDeferredIds] = useState<string[]>([]);
  const [clearedCount, setClearedCount] = useState(0);
  const mobileViewport = useMobileViewport();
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
      setFilter("all");
      setDeferredIds([]);
      setClearedCount(0);
      setActiveIndex(0);
    }
  }, [open]);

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

  const orderedItems = useMemo(
    () => orderTriageItems(rawDeckItems, deferredIds),
    [rawDeckItems, deferredIds],
  );

  const filteredItems = useMemo(
    () => filterTriageItems(orderedItems, filter),
    [orderedItems, filter],
  );

  // If the active filter bucket is cleared while other items still wait, return to All automatically.
  const visibleItems = filteredItems.length > 0 ? filteredItems : orderedItems;
  const effectiveFilter: TriageFilter = filteredItems.length > 0 ? filter : "all";

  useEffect(() => {
    if (filter !== "all" && filteredItems.length === 0 && orderedItems.length > 0) {
      setFilter("all");
      setActiveIndex(0);
    }
  }, [filter, filteredItems.length, orderedItems.length]);

  const safeIndex = clampDeckIndex(activeIndex, visibleItems.length);
  const activeItem = visibleItems[safeIndex] ?? null;

  useEffect(() => {
    if (safeIndex !== activeIndex) setActiveIndex(safeIndex);
  }, [safeIndex, activeIndex]);

  const groupedRail = useMemo(
    () => groupTriageItems(visibleItems, deferredIds),
    [visibleItems, deferredIds],
  );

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
    if (!activeItem || visibleItems.length <= 1) return;
    setDeferredIds((current) => [...current.filter((id) => id !== activeItem.id), activeItem.id]);
    if (safeIndex >= visibleItems.length - 1) setActiveIndex(0);
  };

  const stepDeck = (delta: number) => {
    if (visibleItems.length <= 1) return;
    setActiveIndex((current) => (clampDeckIndex(current, visibleItems.length) + delta + visibleItems.length) % visibleItems.length);
  };

  const openItemThread = (item: TriageItem) => {
    if (item.kind === "decision") onOpenDecision(item.decision);
    else onOpenTask(item.item.task);
  };

  const selectFilter = (next: TriageFilter) => {
    setFilter(next);
    setActiveIndex(0);
  };

  useEffect(() => {
    if (!open || !activeItem) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || isDomImeComposing(event)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableTarget(event.target)) return;
      const key = event.key.toLowerCase();
      if (key === "j" || event.key === "ArrowDown" || event.key === "ArrowRight") {
        if (visibleItems.length <= 1) return;
        event.preventDefault();
        stepDeck(1);
        return;
      }
      if (key === "k" || event.key === "ArrowUp" || event.key === "ArrowLeft") {
        if (visibleItems.length <= 1) return;
        event.preventDefault();
        stepDeck(-1);
        return;
      }
      if (key === "s" && visibleItems.length > 1) {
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
  }, [open, activeItem, visibleItems.length, safeIndex]);

  if (!open) return null;

  const { decisions } = needsYou;
  const reviews = needsYou.reviews.filter((item) => !completing.has(item.task.id));
  const stalled = needsYou.stalled.filter((item) => !completing.has(item.task.id));
  const empty = orderedItems.length === 0;
  const workingCount = fleet?.working.length ?? 0;

  const filterBuckets: Array<{ id: TriageFilter; label: string; count: number }> = [
    { id: "all", label: "All", count: orderedItems.length },
    ...(decisions.length > 0 ? [{ id: "decision" as const, label: "Decisions", count: decisions.length }] : []),
    ...(reviews.length > 0 ? [{ id: "review" as const, label: "Review", count: reviews.length }] : []),
    ...(stalled.length > 0 ? [{ id: "stalled" as const, label: "Stuck", count: stalled.length }] : []),
  ];
  const hasMultipleKinds = filterBuckets.length >= 3;

  const summary = [
    decisions.length ? `${decisions.length} ${decisions.length === 1 ? "decision" : "decisions"}` : null,
    reviews.length ? `${reviews.length} to review` : null,
    stalled.length ? `${stalled.length} stuck` : null,
    clearedCount > 0 && !empty ? `${clearedCount} cleared` : null,
  ].filter(Boolean).join(" · ");

  const emptySubtitle = workingCount > 0
    ? `${workingCount} ${workingCount === 1 ? "agent" : "agents"} running smoothly`
    : "Nothing is waiting on you";

  // Direct inline transform swipe gesture for mobile accordion focus card (no
  // React re-render per touchmove frame, keeping 60/120fps on WebKit).
  const onCardTouchStart = (event: ReactTouchEvent<HTMLDivElement>) => {
    if (visibleItems.length <= 1 || event.touches.length !== 1) return;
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

  const renderFilterPills = (className: string) => (
    <div className={className} role="group" aria-label="Filter items">
      {filterBuckets.map((bucket) => (
        <button
          key={bucket.id}
          type="button"
          className={effectiveFilter === bucket.id ? "active" : ""}
          aria-pressed={effectiveFilter === bucket.id}
          onClick={() => selectFilter(bucket.id)}
        >
          <span>{bucket.label}</span>
          <span className="triage-filter-count">{bucket.count}</span>
        </button>
      ))}
    </div>
  );

  const renderFocusCard = (item: TriageItem, enableSwipe: boolean) => (
    <div
      ref={enableSwipe ? cardRef : undefined}
      className={`triage-card is-${item.kind}`}
      onTouchStart={enableSwipe ? onCardTouchStart : undefined}
      onTouchMove={enableSwipe ? onCardTouchMove : undefined}
      onTouchEnd={enableSwipe ? onCardTouchEnd : undefined}
      onTouchCancel={enableSwipe ? onCardTouchEnd : undefined}
    >
      {item.kind === "decision" ? (
        <>
          <div className="triage-card-meta">
            <span className="triage-card-actor">
              {item.requester && <AgentAvatar agent={item.requester} size="sm" showStatus={false} />}
              <strong>{triageItemActor(item)}</strong>
            </span>
            <span className="triage-meta-chip">#{item.channelName}</span>
            <span className={`triage-kind-pill is-${item.kind}`}>
              <TriageKindIcon kind={item.kind} size={11} />
              {triageKindLabel(item.kind)}
            </span>
            <time dateTime={item.createdAt}>{formatTime(item.createdAt)}</time>
            <button
              type="button"
              className="triage-open-thread"
              onClick={() => onOpenDecision(item.decision)}
              title="Open conversation (O)"
              aria-label={`Open the conversation for ${item.decision.title}`}
            >
              <MessageSquare size={14} aria-hidden="true" />
              <span>Open</span>
            </button>
          </div>
          <DecisionCard
            key={item.decision.id}
            decision={item.decision}
            compact
            keyboardActive
            onResolved={() => setClearedCount((count) => count + 1)}
          />
          {visibleItems.length > 1 && (
            <div className="triage-card-footer">
              <button
                type="button"
                className="triage-defer-btn"
                onClick={deferActive}
                title="Move to back of queue (S)"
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
              {item.assignee
                ? <AgentAvatar agent={item.assignee} size="sm" showStatus={false} />
                : <ClipboardCheck size={16} aria-hidden="true" />}
              <strong>{triageItemActor(item)}</strong>
            </span>
            <span className="triage-meta-chip">#{item.item.task.channel_name}</span>
            <span className="triage-meta-chip">#{item.item.task.number}</span>
            <span className={`triage-kind-pill is-${item.kind}`}>
              <TriageKindIcon kind={item.kind} size={11} />
              {triageKindLabel(item.kind)}
            </span>
            <time>{formatIdle(item.item.idleMs)}</time>
          </div>

          <h3 className="triage-task-title">{item.item.task.title}</h3>

          {item.latestSummary && (
            <blockquote className="triage-context-slice">
              {item.latestAuthor && <span className="triage-context-author">{item.latestAuthor}</span>}
              <p>{item.latestSummary}</p>
            </blockquote>
          )}

          {(item.replyCount > 0 || item.artifactCount > 0) && (
            <div className="triage-context-stats">
              {item.replyCount > 0 && (
                <span>
                  <MessageSquare size={13} aria-hidden="true" />
                  {item.replyCount} {item.replyCount === 1 ? "reply" : "replies"}
                </span>
              )}
              {item.artifactCount > 0 && (
                <span>
                  <FileText size={13} aria-hidden="true" />
                  {item.artifactCount} {item.artifactCount === 1 ? "report" : "reports"}
                </span>
              )}
            </div>
          )}

          <div className="triage-task-actions">
            <button
              type="button"
              className="needs-you-task-done triage-primary-action"
              onClick={() => markDone(item.item.task)}
              title="Mark done (D)"
              aria-label={`Mark task #${item.item.task.number} done`}
            >
              <CheckCircle2 size={16} aria-hidden="true" />
              <span>Approve &amp; Done</span>
              <kbd aria-hidden="true">D</kbd>
            </button>
            {item.kind === "review" && onReopenTask && (
              <button
                type="button"
                className="triage-secondary-action"
                onClick={() => reopenTask(item.item.task)}
                title="Move back to In progress"
              >
                <RotateCcw size={14} aria-hidden="true" />
                <span>Send back</span>
              </button>
            )}
            <button
              type="button"
              className="triage-secondary-action"
              onClick={() => onOpenTask(item.item.task)}
              title="Open thread (O)"
              aria-label={`Open task #${item.item.task.number}: ${item.item.task.title}`}
            >
              <MessageSquare size={14} aria-hidden="true" />
              <span>Open thread</span>
              <kbd aria-hidden="true">O</kbd>
            </button>
            {visibleItems.length > 1 && (
              <button
                type="button"
                className="triage-defer-btn"
                onClick={deferActive}
                title="Move to back of queue (S)"
              >
                <Clock3 size={14} aria-hidden="true" />
                <span>Defer</span>
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );

  const desktopHeaderActions = !empty && !mobileViewport && hasMultipleKinds
    ? renderFilterPills("triage-filters")
    : undefined;

  return (
    <DialogSurface
      label="Needs you"
      backdropClassName="search-backdrop"
      className={`activity-feed-panel needs-you-panel ${empty ? "is-empty" : ""}`}
      onClose={onClose}
    >
      <DialogHeader
        title="Needs you"
        subtitle={empty ? emptySubtitle : summary}
        actions={desktopHeaderActions}
        closeLabel="Close Needs you"
        onClose={onClose}
      />

      <div className={`activity-feed-body needs-you-body ${!empty && !mobileViewport ? "is-split" : ""}`}>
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

        {!empty && !mobileViewport && activeItem && (
          <div className="triage-split">
            <aside className="triage-rail" aria-label="Triage queue">
              {groupedRail.map((group) => (
                <section key={group.kind} className="triage-rail-group" aria-label={triageGroupLabel(group.kind)}>
                  <header className="triage-rail-group-head">
                    <h3>{triageGroupLabel(group.kind)}</h3>
                    <span>{group.entries.length}</span>
                  </header>
                  <div className="triage-rail-group-list">
                    {group.entries.map(({ item: entry, index }) => {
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
                              <TriageKindIcon kind={entry.kind} size={14} />
                            </span>
                            <span className="triage-queue-text">
                              <strong>{triageItemTitle(entry)}</strong>
                              <small>
                                #{triageItemChannel(entry)} · {triageItemActor(entry)} · {triageItemTiming(entry)}
                              </small>
                            </span>
                            {isActive && <span className="triage-rail-active-dot" aria-hidden="true" />}
                          </button>
                          {!isActive && entry.kind === "review" && (
                            <button
                              type="button"
                              className="needs-you-task-done triage-queue-done"
                              onClick={() => markDone(entry.item.task)}
                              title="Mark done"
                              aria-label={`Mark task #${entry.item.task.number} done`}
                            >
                              <CheckCircle2 size={14} aria-hidden="true" /> Done
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </section>
              ))}
            </aside>

            <section className="triage-detail" aria-label="Focused item">
              <div className="triage-detail-scroll">
                {renderFocusCard(activeItem, false)}
              </div>
              <div className="triage-shortcuts-hint" aria-hidden="true">
                {visibleItems.length > 1 && <span><kbd>J</kbd><kbd>K</kbd> Navigate</span>}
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
                {visibleItems.length > 1 && <span><kbd>S</kbd> Defer</span>}
              </div>
            </section>
          </div>
        )}

        {!empty && mobileViewport && (
          <div className="triage-accordion-wrap">
            {orderedItems.length >= 5 && hasMultipleKinds && renderFilterPills("triage-filters is-mobile")}
            <div className="triage-accordion" role="list" aria-label="Needs you items">
              {visibleItems.map((entry, index) => {
                const isActive = index === safeIndex;
                return (
                  <div
                    key={entry.id}
                    role="listitem"
                    className={`triage-accordion-item is-${entry.kind} ${isActive ? "is-expanded" : "is-collapsed"}`}
                  >
                    {isActive ? (
                      renderFocusCard(entry, true)
                    ) : (
                      <div className={`triage-queue-row is-${entry.kind}`}>
                        <button
                          type="button"
                          className="triage-queue-select"
                          aria-expanded={false}
                          onClick={() => setActiveIndex(index)}
                        >
                          <span className={`triage-queue-icon is-${entry.kind}`} aria-hidden="true">
                            <TriageKindIcon kind={entry.kind} size={14} />
                          </span>
                          <span className="triage-queue-text">
                            <strong>{triageItemTitle(entry)}</strong>
                            <small>
                              #{triageItemChannel(entry)} · {triageItemActor(entry)} · {triageKindLabel(entry.kind)}
                            </small>
                          </span>
                          {entry.kind !== "review" && (
                            <ChevronDown size={15} className="triage-accordion-chevron" aria-hidden="true" />
                          )}
                        </button>
                        {entry.kind === "review" && (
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
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
      {mobileNavigation}
    </DialogSurface>
  );
}
