import {
  ArrowLeft,
  ArrowRight,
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
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type TouchEvent as ReactTouchEvent,
} from "react";
import { formatIdle, type NeedsYou } from "../decisions";
import type { FleetEntry, FleetSnapshot } from "../fleet-status";
import { useMobileViewport } from "../hooks/useMobileViewport";
import { isDomImeComposing, isEditableTarget } from "../input-utils";
import { prefersReducedMotion } from "../mobile-back-swipe";
import {
  isRecentDirectTouch,
  reportDirectTouchInteraction,
  reportPointerInteraction,
} from "../touch-bridge";
import {
  TRIAGE_SWIPE_HORIZONTAL_RATIO,
  TRIAGE_SWIPE_LOCK_PX,
  addTriageSwipeSample,
  clampDeckIndex,
  deriveTriageItems,
  deriveTriageSwipeCapabilities,
  filterTriageItems,
  groupTriageItems,
  isDelayedDirectTouchMouseDown,
  orderTriageItems,
  resolveTriageSwipeRelease,
  triageSwipeDisplacement,
  triageSwipeMaxTravel,
  triageSwipeReleaseVelocity,
  triageSwipeThreshold,
  type TriageFilter,
  type TriageGroupKind,
  type TriageItem,
  type TriageSwipeAction,
  type TriageSwipeCapabilities,
  type TriageSwipeSample,
  type TriageSwipeSurface,
} from "../triage-deck";
import type { Agent, Artifact, Decision, Message, Task, ThreadActivity } from "../types";
import { formatChannelNameLabel, formatTime } from "../ui-utils";
import { AgentAvatar } from "./AgentAvatar";
import { DecisionCard } from "./DecisionCard";
import { DialogHeader } from "./DialogHeader";
import { DialogSurface } from "./DialogSurface";

type NeedsYouModalProps = {
  open: boolean;
  desktopBack?: ReactNode;
  desktopNavigation?: ReactNode;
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
  onRestoreTaskStatus?: (task: Task, status: string) => Promise<void>;
  onOpenFleetEntry?: (entry: FleetEntry) => void;
  onClose: () => void;
};

type TriageInputMode = "pointer" | "touch";

type TriageUndoEntry =
  | { kind: "done"; task: Task; previousStatus: string; label: string }
  | { kind: "defer"; itemId: string; previousDeferredIds: string[]; previousIndex: number; label: string };

const SWIPE_FLYOUT_MS = 150;
const SWIPE_SNAPBACK_MS = 200;
const SWIPE_CLICK_SUPPRESS_MS = 360;
const UNDO_TIMEOUT_MS = 5200;

function isTouchLikePointer(pointerType: string): boolean {
  return pointerType === "touch" || pointerType === "pen";
}

function shouldIgnoreSwipeTarget(target: EventTarget | null, root: HTMLElement | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest("textarea, input, select, [contenteditable='true']")) return true;
  let node: Element | null = target;
  while (node && node !== root) {
    if (node instanceof HTMLElement && node.scrollWidth > node.clientWidth + 2) {
      const overflowX = window.getComputedStyle(node).overflowX;
      if (overflowX === "auto" || overflowX === "scroll") return true;
    }
    node = node.parentElement;
  }
  return false;
}

type ActiveSwipeGesture = {
  source: "pointer" | "mouse-probe" | "touch";
  pointerId: number | null;
  downAt: number;
  promotedToTouch: boolean;
  startX: number;
  startY: number;
  lastX: number;
  locked: "horizontal" | "vertical" | null;
  samples: TriageSwipeSample[];
};

/**
 * Direct-manipulation horizontal touch swipe controller (zero React re-renders
 * per move frame). Handles standard touch/pen PointerEvents, macOS 27 WKWebView
 * direct-touch gestures (dispatched as `pointerType: "mouse"` with delayed
 * `mousedown`), and deduplicated TouchEvent fallback, while leaving real mouse
 * clicks and text selection untouched.
 */
function useHorizontalTriageSwipe(options: {
  capabilities: TriageSwipeCapabilities;
  surface: TriageSwipeSurface;
  reserveLeftEdge: boolean;
  onCommit: (action: TriageSwipeAction) => void;
  onTouchInteract?: () => void;
  onPointerInteract?: () => void;
}) {
  const { capabilities, surface, reserveLeftEdge, onCommit, onTouchInteract, onPointerInteract } = options;
  const stageRef = useRef<HTMLDivElement | null>(null);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const gestureRef = useRef<ActiveSwipeGesture | null>(null);
  const activePointersRef = useRef<Set<number>>(new Set());
  const lastPointerTouchAtRef = useRef(0);
  const suppressClickUntilRef = useRef(0);
  const committingRef = useRef(false);
  const commitTimerRef = useRef<number | null>(null);
  const settleTimerRef = useRef<number | null>(null);

  const capabilitiesRef = useRef(capabilities);
  capabilitiesRef.current = capabilities;
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;
  const onTouchInteractRef = useRef(onTouchInteract);
  onTouchInteractRef.current = onTouchInteract;
  const onPointerInteractRef = useRef(onPointerInteract);
  onPointerInteractRef.current = onPointerInteract;

  function clearTimers() {
    if (commitTimerRef.current !== null) {
      window.clearTimeout(commitTimerRef.current);
      commitTimerRef.current = null;
    }
    if (settleTimerRef.current !== null) {
      window.clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
  }

  function clearStageAttributes() {
    const stage = stageRef.current;
    if (!stage) return;
    delete stage.dataset.swiping;
    delete stage.dataset.swipeDir;
    delete stage.dataset.swipeAction;
    delete stage.dataset.swipeArmed;
    stage.style.removeProperty("--swipe-progress");
  }

  function clearSurfaceStyles() {
    const node = surfaceRef.current;
    if (!node) return;
    node.style.transition = "";
    node.style.transform = "";
    node.style.opacity = "";
  }

  function springBack(animate: boolean) {
    const node = surfaceRef.current;
    const stage = stageRef.current;
    if (settleTimerRef.current !== null) {
      window.clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
    if (stage) {
      delete stage.dataset.swipeArmed;
      stage.style.setProperty("--swipe-progress", "0");
    }
    if (!node) {
      clearStageAttributes();
      return;
    }
    if (!animate || prefersReducedMotion()) {
      clearSurfaceStyles();
      clearStageAttributes();
      return;
    }
    node.style.transition = `transform ${SWIPE_SNAPBACK_MS}ms cubic-bezier(0.2, 0.8, 0.2, 1)`;
    node.style.transform = "";
    settleTimerRef.current = window.setTimeout(() => {
      settleTimerRef.current = null;
      if (gestureRef.current || committingRef.current) return;
      if (surfaceRef.current) surfaceRef.current.style.transition = "";
      clearStageAttributes();
    }, SWIPE_SNAPBACK_MS);
  }

  useEffect(() => () => {
    clearTimers();
    gestureRef.current = null;
    committingRef.current = false;
    activePointersRef.current.clear();
  }, []);

  function beginGesture(
    source: "pointer" | "mouse-probe" | "touch",
    pointerId: number | null,
    clientX: number,
    clientY: number,
    target: EventTarget | null,
  ) {
    if (committingRef.current) return;
    if (reserveLeftEdge && clientX <= 28) return;
    if (shouldIgnoreSwipeTarget(target, surfaceRef.current)) return;
    if (settleTimerRef.current !== null) {
      window.clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
    const now = Date.now();
    gestureRef.current = {
      source,
      pointerId,
      downAt: performance.now(),
      promotedToTouch: source !== "mouse-probe",
      startX: clientX,
      startY: clientY,
      lastX: clientX,
      locked: null,
      samples: [{ x: clientX, t: now }],
    };
  }

  function updateGesture(clientX: number, clientY: number) {
    const state = gestureRef.current;
    const node = surfaceRef.current;
    const stage = stageRef.current;
    if (!state || !node || !stage) return;

    const dx = clientX - state.startX;
    const dy = clientY - state.startY;
    if (state.locked === null) {
      if (Math.abs(dx) < TRIAGE_SWIPE_LOCK_PX && Math.abs(dy) < TRIAGE_SWIPE_LOCK_PX) return;
      if (Math.abs(dx) > Math.abs(dy) * TRIAGE_SWIPE_HORIZONTAL_RATIO) {
        state.locked = "horizontal";
        if (state.pointerId !== null) {
          try {
            node.setPointerCapture(state.pointerId);
          } catch {
            // Synthetic pointer events cannot be captured.
          }
        }
        if (state.source === "mouse-probe") {
          window.getSelection()?.removeAllRanges();
        }
        node.style.transition = "none";
        stage.dataset.swiping = "true";
      } else {
        state.locked = "vertical";
        return;
      }
    }
    if (state.locked !== "horizontal") return;

    state.lastX = clientX;
    addTriageSwipeSample(state.samples, { x: clientX, t: Date.now() });

    const caps = capabilitiesRef.current;
    const width = node.offsetWidth;
    const threshold = triageSwipeThreshold(width, surface);
    const maxTravel = triageSwipeMaxTravel(width, surface);
    const { offset, direction, action } = triageSwipeDisplacement(dx, caps, maxTravel);

    if (surface === "card") {
      const rotate = action ? (offset / maxTravel) * 2.4 : (offset / 140) * 0.6;
      node.style.transform = `translate3d(${offset}px, 0, 0) rotate(${rotate.toFixed(2)}deg)`;
    } else {
      node.style.transform = `translate3d(${offset}px, 0, 0)`;
    }

    if (action && direction) {
      const progress = Math.min(1, Math.abs(dx) / threshold);
      stage.dataset.swipeDir = direction;
      stage.dataset.swipeAction = action;
      stage.style.setProperty("--swipe-progress", progress.toFixed(3));
      if (progress >= 1) stage.dataset.swipeArmed = direction;
      else delete stage.dataset.swipeArmed;
    } else {
      delete stage.dataset.swipeDir;
      delete stage.dataset.swipeAction;
      delete stage.dataset.swipeArmed;
      stage.style.removeProperty("--swipe-progress");
    }
  }

  function finishGesture(cancelled: boolean) {
    const state = gestureRef.current;
    gestureRef.current = null;
    if (!state || state.locked !== "horizontal") return;

    suppressClickUntilRef.current = Date.now() + SWIPE_CLICK_SUPPRESS_MS;

    const node = surfaceRef.current;
    const stage = stageRef.current;
    if (!node || !stage || cancelled) {
      springBack(true);
      return;
    }

    const dx = state.lastX - state.startX;
    const width = node.offsetWidth;
    const threshold = triageSwipeThreshold(width, surface);
    const velocity = triageSwipeReleaseVelocity(state.samples, Date.now());
    const result = resolveTriageSwipeRelease({
      dx,
      velocity,
      threshold,
      capabilities: capabilitiesRef.current,
      surface,
    });

    if (!result) {
      springBack(true);
      return;
    }

    if (prefersReducedMotion()) {
      clearSurfaceStyles();
      clearStageAttributes();
      onCommitRef.current(result.action);
      return;
    }

    committingRef.current = true;
    const exitSign = result.direction === "right" ? 1 : -1;
    const exitX = Math.max(width * 0.92, surface === "card" ? 280 : 180) * exitSign;
    stage.dataset.swipeDir = result.direction;
    stage.dataset.swipeAction = result.action;
    stage.dataset.swipeArmed = result.direction;
    stage.style.setProperty("--swipe-progress", "1");
    node.style.transition = `transform ${SWIPE_FLYOUT_MS}ms cubic-bezier(0.2, 0.8, 0.2, 1), opacity ${SWIPE_FLYOUT_MS - 15}ms ease-out`;
    node.style.transform = surface === "card"
      ? `translate3d(${exitX}px, 0, 0) rotate(${(exitSign * 4.2).toFixed(2)}deg)`
      : `translate3d(${exitX}px, 0, 0)`;
    node.style.opacity = "0";

    commitTimerRef.current = window.setTimeout(() => {
      commitTimerRef.current = null;
      committingRef.current = false;
      clearSurfaceStyles();
      clearStageAttributes();
      onCommitRef.current(result.action);
    }, SWIPE_FLYOUT_MS);
  }

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (isTouchLikePointer(event.pointerType)) {
      onTouchInteractRef.current?.();
      activePointersRef.current.add(event.pointerId);
      lastPointerTouchAtRef.current = Date.now();
      if (activePointersRef.current.size > 1) {
        finishGesture(true);
        return;
      }
      beginGesture("pointer", event.pointerId, event.clientX, event.clientY, event.target);
      return;
    }
    // macOS 27 touchscreen WKWebView dispatches direct touch drags as
    // `pointerType: "mouse"` while delaying `mousedown` (40–130ms, often after
    // the first `pointermove`). Probe primary presses and immediately drop
    // synchronous real-mouse clicks in `onMouseDown`.
    // When the native macOS 27 touch bridge sees an active direct finger on
    // glass, promote immediately (0ms) instead of waiting for delayed mousedown.
    if (
      event.pointerType === "mouse"
      && event.button === 0
      && !event.shiftKey
      && !event.metaKey
      && !event.ctrlKey
      && !event.altKey
    ) {
      if (isRecentDirectTouch()) {
        reportDirectTouchInteraction();
        onTouchInteractRef.current?.();
        beginGesture("pointer", event.pointerId, event.clientX, event.clientY, event.target);
        return;
      }
      beginGesture("mouse-probe", event.pointerId, event.clientX, event.clientY, event.target);
    }
  };

  const onMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    const state = gestureRef.current;
    if (!state || state.source !== "mouse-probe") return;
    if (state.promotedToTouch) {
      if (state.locked === "horizontal") event.preventDefault();
      return;
    }
    const delayMs = performance.now() - state.downAt;
    if (isDelayedDirectTouchMouseDown(delayMs)) {
      state.promotedToTouch = true;
      reportDirectTouchInteraction();
      onTouchInteractRef.current?.();
    } else {
      // Synchronous mouse/trackpad press: release immediately so native text selection works.
      gestureRef.current = null;
      reportPointerInteraction();
      onPointerInteractRef.current?.();
    }
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = gestureRef.current;
    if (!state || state.pointerId !== event.pointerId) return;
    if (state.source === "pointer") {
      updateGesture(event.clientX, event.clientY);
      return;
    }
    if (state.source === "mouse-probe") {
      if ((event.buttons & 1) === 0) {
        finishGesture(true);
        return;
      }
      if (!state.promotedToTouch) {
        // Movement arrived before mousedown (macOS 27 direct touch disambiguation).
        state.promotedToTouch = true;
        onTouchInteractRef.current?.();
      }
      updateGesture(event.clientX, event.clientY);
    }
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    activePointersRef.current.delete(event.pointerId);
    const state = gestureRef.current;
    if (!state || state.pointerId !== event.pointerId) return;
    if (state.source !== "pointer" && state.source !== "mouse-probe") return;
    finishGesture(false);
  };

  const onPointerCancel = (event: ReactPointerEvent<HTMLDivElement>) => {
    activePointersRef.current.delete(event.pointerId);
    const state = gestureRef.current;
    if (!state || state.pointerId !== event.pointerId) return;
    if (state.source !== "pointer" && state.source !== "mouse-probe") return;
    finishGesture(true);
  };

  const onTouchStart = (event: ReactTouchEvent<HTMLDivElement>) => {
    if (gestureRef.current || Date.now() - lastPointerTouchAtRef.current < 250) return;
    if (event.touches.length !== 1) return;
    onTouchInteractRef.current?.();
    const touch = event.touches[0];
    beginGesture("touch", null, touch.clientX, touch.clientY, event.target);
  };

  const onTouchMove = (event: ReactTouchEvent<HTMLDivElement>) => {
    const state = gestureRef.current;
    if (!state || state.source !== "touch") return;
    if (event.touches.length !== 1) {
      finishGesture(true);
      return;
    }
    const touch = event.touches[0];
    updateGesture(touch.clientX, touch.clientY);
  };

  const onTouchEnd = () => {
    const state = gestureRef.current;
    if (!state || state.source !== "touch") return;
    finishGesture(false);
  };

  const onTouchCancel = () => {
    const state = gestureRef.current;
    if (!state || state.source !== "touch") return;
    finishGesture(true);
  };

  const onClickCapture = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (Date.now() < suppressClickUntilRef.current) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  return {
    stageRef,
    surfaceRef,
    handlers: {
      onPointerDown,
      onMouseDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel,
      onTouchStart,
      onTouchMove,
      onTouchEnd,
      onTouchCancel,
      onClickCapture,
    },
  };
}

function TriageSwipeUnderlay({
  capabilities,
  surface,
}: {
  capabilities: TriageSwipeCapabilities;
  surface: TriageSwipeSurface;
}) {
  const rightAction = capabilities.right;
  const leftAction = capabilities.left;
  if (!rightAction && !leftAction) return null;
  const iconSize = surface === "card" ? 18 : 14;
  return (
    <div className={`triage-swipe-underlay is-${surface}`} aria-hidden="true">
      <div className={`triage-swipe-tray is-right ${rightAction ? `is-${rightAction}` : "is-empty"}`}>
        {rightAction === "done" && (
          <span className="triage-swipe-pill">
            <CheckCircle2 size={iconSize} />
            <span>{surface === "card" ? "Approve & Done" : "Done"}</span>
          </span>
        )}
        {rightAction === "prev" && (
          <span className="triage-swipe-pill">
            <ArrowLeft size={iconSize} />
            <span>Previous</span>
          </span>
        )}
      </div>
      <div className={`triage-swipe-tray is-left ${leftAction ? `is-${leftAction}` : "is-empty"}`}>
        {leftAction === "defer" && (
          <span className="triage-swipe-pill">
            <span>Defer</span>
            <Clock3 size={iconSize} />
          </span>
        )}
      </div>
    </div>
  );
}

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
  return formatChannelNameLabel(item.kind === "decision" ? item.channelName : item.item.task.channel_name);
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

type TriageFocusCardProps = {
  item: TriageItem;
  itemCount: number;
  mobileViewport: boolean;
  enterFromSwipe: boolean;
  onOpenDecision: (decision: Decision) => void;
  onOpenTask: (task: Task) => void;
  onMarkDone: (task: Task) => void;
  onReopenTask?: (task: Task) => void;
  onDefer: () => void;
  onStepPrev: () => void;
  onDecisionResolved: () => void;
  onSwipeCommit: () => void;
  onTouchInteract: () => void;
  onPointerInteract: () => void;
};

function TriageFocusCard({
  item,
  itemCount,
  mobileViewport,
  enterFromSwipe,
  onOpenDecision,
  onOpenTask,
  onMarkDone,
  onReopenTask,
  onDefer,
  onStepPrev,
  onDecisionResolved,
  onSwipeCommit,
  onTouchInteract,
  onPointerInteract,
}: TriageFocusCardProps) {
  const capabilities = useMemo(
    () => deriveTriageSwipeCapabilities(item, itemCount, "card"),
    [item, itemCount],
  );
  const swipe = useHorizontalTriageSwipe({
    capabilities,
    surface: "card",
    reserveLeftEdge: mobileViewport,
    onTouchInteract,
    onPointerInteract,
    onCommit: (action) => {
      onSwipeCommit();
      if (action === "done" && item.kind !== "decision") {
        onMarkDone(item.item.task);
      } else if (action === "defer") {
        onDefer();
      } else if (action === "prev") {
        onStepPrev();
      }
    },
  });

  const stageClass = [
    "triage-card-stage",
    !mobileViewport && itemCount > 1 ? "has-deck" : "",
    enterFromSwipe ? "is-swipe-entering" : "",
  ].filter(Boolean).join(" ");

  return (
    <div ref={swipe.stageRef} className={stageClass}>
      <TriageSwipeUnderlay capabilities={capabilities} surface="card" />
      <div
        ref={swipe.surfaceRef}
        className={`triage-card is-${item.kind} is-swipeable`}
        {...swipe.handlers}
      >
        {item.kind === "decision" ? (
          <>
            <div className="triage-card-meta">
              <span className="triage-card-actor">
                {item.requester && <AgentAvatar agent={item.requester} size="sm" showStatus={false} />}
                <strong>{triageItemActor(item)}</strong>
              </span>
              <span className="triage-meta-chip">{triageItemChannel(item)}</span>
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
              onResolved={onDecisionResolved}
            />
            {itemCount > 1 && (
              <div className="triage-card-footer">
                <button
                  type="button"
                  className="triage-defer-btn"
                  onClick={onDefer}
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
              <span className="triage-meta-chip">{triageItemChannel(item)}</span>
              <span className="triage-meta-chip is-number">#{item.item.task.number}</span>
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
                onClick={() => onMarkDone(item.item.task)}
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
                  onClick={() => onReopenTask(item.item.task)}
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
              {itemCount > 1 && (
                <button
                  type="button"
                  className="triage-defer-btn"
                  onClick={onDefer}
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
    </div>
  );
}

function TriageRailRow({
  entry,
  itemCount,
  isActive,
  onSelect,
  onMarkDone,
  onDefer,
  onTouchInteract,
  onPointerInteract,
}: {
  entry: TriageItem;
  itemCount: number;
  isActive: boolean;
  onSelect: () => void;
  onMarkDone: (task: Task) => void;
  onDefer: () => void;
  onTouchInteract: () => void;
  onPointerInteract: () => void;
}) {
  const capabilities = useMemo(
    () => deriveTriageSwipeCapabilities(entry, itemCount, "rail"),
    [entry, itemCount],
  );
  const swipe = useHorizontalTriageSwipe({
    capabilities,
    surface: "rail",
    reserveLeftEdge: false,
    onTouchInteract,
    onPointerInteract,
    onCommit: (action) => {
      if (action === "done" && entry.kind !== "decision") {
        onMarkDone(entry.item.task);
      } else if (action === "defer") {
        onDefer();
      }
    },
  });

  return (
    <div ref={swipe.stageRef} className="triage-rail-row-stage">
      <TriageSwipeUnderlay capabilities={capabilities} surface="rail" />
      <div
        ref={swipe.surfaceRef}
        className={`triage-queue-row is-${entry.kind} is-swipeable ${isActive ? "is-active" : ""}`}
        {...swipe.handlers}
      >
        <button
          type="button"
          className="triage-queue-select"
          aria-current={isActive ? "true" : undefined}
          onClick={onSelect}
        >
          <span className={`triage-queue-icon is-${entry.kind}`} aria-hidden="true">
            <TriageKindIcon kind={entry.kind} size={14} />
          </span>
          <span className="triage-queue-text">
            <strong>{triageItemTitle(entry)}</strong>
            <small>
              {triageItemChannel(entry)} · {triageItemActor(entry)} · {triageItemTiming(entry)}
            </small>
          </span>
          {isActive && <span className="triage-rail-active-dot" aria-hidden="true" />}
        </button>
        {!isActive && entry.kind === "review" && (
          <button
            type="button"
            className="needs-you-task-done triage-queue-done"
            onClick={() => onMarkDone(entry.item.task)}
            title="Mark done"
            aria-label={`Mark task #${entry.item.task.number} done`}
          >
            <CheckCircle2 size={14} aria-hidden="true" /> Done
          </button>
        )}
      </div>
    </div>
  );
}

export function NeedsYouModal({
  open,
  desktopBack,
  desktopNavigation,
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
  onRestoreTaskStatus,
  onOpenFleetEntry,
  onClose,
}: NeedsYouModalProps) {
  // Hide a row as soon as Done / Send back is clicked; it returns if the update fails.
  const [completing, setCompleting] = useState<ReadonlySet<string>>(() => new Set());
  const [filter, setFilter] = useState<TriageFilter>("all");
  const [activeIndex, setActiveIndex] = useState(0);
  const [deferredIds, setDeferredIds] = useState<string[]>([]);
  const [clearedCount, setClearedCount] = useState(0);
  const [inputMode, setInputMode] = useState<TriageInputMode>("pointer");
  const [undoEntry, setUndoEntry] = useState<TriageUndoEntry | null>(null);
  const [undoBusy, setUndoBusy] = useState(false);
  const [swipeEnterToken, setSwipeEnterToken] = useState(0);
  const mobileViewport = useMobileViewport();
  const undoTimerRef = useRef<number | null>(null);

  const clearUndo = () => {
    if (undoTimerRef.current !== null) {
      window.clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    setUndoEntry(null);
    setUndoBusy(false);
  };

  const pushUndo = (entry: TriageUndoEntry) => {
    if (undoTimerRef.current !== null) {
      window.clearTimeout(undoTimerRef.current);
    }
    setUndoEntry(entry);
    setUndoBusy(false);
    undoTimerRef.current = window.setTimeout(() => {
      undoTimerRef.current = null;
      setUndoEntry(null);
    }, UNDO_TIMEOUT_MS);
  };

  useEffect(() => {
    if (!open) {
      setFilter("all");
      setDeferredIds([]);
      setClearedCount(0);
      setActiveIndex(0);
      setInputMode("pointer");
      setSwipeEnterToken(0);
      clearUndo();
    }
  }, [open]);

  useEffect(() => () => {
    if (undoTimerRef.current !== null) {
      window.clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
  }, []);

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

  const markDone = (task: Task, recordUndo = false) => {
    const previousStatus = task.status;
    setCompleting((current) => new Set(current).add(task.id));
    setClearedCount((count) => count + 1);
    if (recordUndo && onRestoreTaskStatus) {
      pushUndo({
        kind: "done",
        task,
        previousStatus,
        label: `Marked #${task.number} done`,
      });
    }
    void onMarkTaskDone(task).catch(() => {
      setClearedCount((count) => Math.max(0, count - 1));
      setUndoEntry((current) => (current?.kind === "done" && current.task.id === task.id ? null : current));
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

  const deferItem = (item: TriageItem, recordUndo = false) => {
    if (visibleItems.length <= 1) return;
    const itemIndex = visibleItems.findIndex((entry) => entry.id === item.id);
    if (recordUndo) {
      pushUndo({
        kind: "defer",
        itemId: item.id,
        previousDeferredIds: [...deferredIds],
        previousIndex: safeIndex,
        label: item.kind === "decision" ? "Deferred decision" : `Deferred #${item.item.task.number}`,
      });
    }
    setDeferredIds((current) => [...current.filter((id) => id !== item.id), item.id]);
    if (itemIndex === safeIndex && safeIndex >= visibleItems.length - 1) {
      setActiveIndex(0);
    }
  };

  const deferActive = (recordUndo = false) => {
    if (!activeItem) return;
    deferItem(activeItem, recordUndo);
  };

  const stepDeck = (delta: number) => {
    if (visibleItems.length <= 1) return;
    setActiveIndex((current) => (clampDeckIndex(current, visibleItems.length) + delta + visibleItems.length) % visibleItems.length);
  };

  const handleUndo = () => {
    if (!undoEntry || undoBusy) return;
    const entry = undoEntry;
    if (entry.kind === "defer") {
      clearUndo();
      setDeferredIds(entry.previousDeferredIds);
      setActiveIndex(entry.previousIndex);
      return;
    }
    if (!onRestoreTaskStatus) return;
    setUndoBusy(true);
    void onRestoreTaskStatus(entry.task, entry.previousStatus).then(() => {
      setClearedCount((count) => Math.max(0, count - 1));
      clearUndo();
    }).catch(() => {
      setUndoBusy(false);
    });
  };

  const openItemThread = (item: TriageItem) => {
    if (item.kind === "decision") onOpenDecision(item.decision);
    else onOpenTask(item.item.task);
  };

  const selectFilter = (next: TriageFilter) => {
    setFilter(next);
    setActiveIndex(0);
    setSwipeEnterToken(0);
  };

  useEffect(() => {
    if (!open || !activeItem) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || isDomImeComposing(event)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableTarget(event.target)) return;
      setInputMode("pointer");
      const key = event.key.toLowerCase();
      if (key === "j" || event.key === "ArrowDown" || event.key === "ArrowRight") {
        if (visibleItems.length <= 1) return;
        event.preventDefault();
        setSwipeEnterToken(0);
        stepDeck(1);
        return;
      }
      if (key === "k" || event.key === "ArrowUp" || event.key === "ArrowLeft") {
        if (visibleItems.length <= 1) return;
        event.preventDefault();
        setSwipeEnterToken(0);
        stepDeck(-1);
        return;
      }
      if (key === "s" && visibleItems.length > 1) {
        event.preventDefault();
        setSwipeEnterToken(0);
        deferActive(false);
        return;
      }
      if (key === "o") {
        event.preventDefault();
        openItemThread(activeItem);
        return;
      }
      if (key === "d" && activeItem.kind !== "decision") {
        event.preventDefault();
        setSwipeEnterToken(0);
        markDone(activeItem.item.task, false);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, activeItem, visibleItems.length, safeIndex, deferredIds]);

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

  const renderUndoBar = (extraClass = "") => {
    if (!undoEntry) return null;
    return (
      <div className={`triage-undo-bar ${extraClass}`.trim()} role="status" aria-live="polite">
        <span className="triage-undo-label">{undoEntry.label}</span>
        <button
          type="button"
          className="triage-undo-btn"
          disabled={undoBusy}
          onClick={handleUndo}
        >
          <RotateCcw size={13} aria-hidden="true" />
          <span>{undoBusy ? "Undoing…" : "Undo"}</span>
        </button>
      </div>
    );
  };

  const handleModalPointerDownCapture = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (isTouchLikePointer(event.pointerType) && inputMode !== "touch") {
      setInputMode("touch");
    }
  };

  const handleModalPointerMoveCapture = (event: ReactPointerEvent<HTMLDivElement>) => {
    // Hover movement with no button pressed only comes from a mouse/trackpad cursor,
    // never from direct finger contact on macOS 27's touchscreen.
    if (event.pointerType === "mouse" && event.buttons === 0 && inputMode !== "pointer") {
      setInputMode("pointer");
    }
  };

  const desktopHeaderActions = !empty && !mobileViewport && hasMultipleKinds
    ? renderFilterPills("triage-filters")
    : undefined;

  return (
    <DialogSurface
      label="Needs you"
      backdropClassName="workspace-backdrop"
      className={`activity-feed-panel workspace-panel needs-you-panel ${empty ? "is-empty" : ""}`}
      onClose={onClose}
    >
      <DialogHeader
        title="Needs you"
        subtitle={empty ? emptySubtitle : summary}
        leading={desktopBack}
        center={desktopNavigation}
        actions={desktopHeaderActions}
        closeLabel="Close Needs you"
        onClose={onClose}
      />

      <div
        className={`activity-feed-body needs-you-body ${!empty && !mobileViewport ? "is-split" : ""}`}
        data-input-mode={inputMode}
        onPointerDownCapture={handleModalPointerDownCapture}
        onPointerMoveCapture={handleModalPointerMoveCapture}
      >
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
            {renderUndoBar("is-inline")}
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
                    {group.entries.map(({ item: entry, index }) => (
                      <TriageRailRow
                        key={entry.id}
                        entry={entry}
                        itemCount={visibleItems.length}
                        isActive={index === safeIndex}
                        onSelect={() => {
                          setSwipeEnterToken(0);
                          setActiveIndex(index);
                        }}
                        onMarkDone={(task) => markDone(task, true)}
                        onDefer={() => deferItem(entry, true)}
                        onTouchInteract={() => setInputMode("touch")}
                        onPointerInteract={() => setInputMode("pointer")}
                      />
                    ))}
                  </div>
                </section>
              ))}
            </aside>

            <section className="triage-detail" aria-label="Focused item">
              <div className="triage-detail-scroll">
                <TriageFocusCard
                  key={activeItem.id}
                  item={activeItem}
                  itemCount={visibleItems.length}
                  mobileViewport={false}
                  enterFromSwipe={swipeEnterToken > 0}
                  onOpenDecision={onOpenDecision}
                  onOpenTask={onOpenTask}
                  onMarkDone={(task) => markDone(task, true)}
                  onReopenTask={onReopenTask ? reopenTask : undefined}
                  onDefer={() => deferActive(true)}
                  onStepPrev={() => stepDeck(-1)}
                  onDecisionResolved={() => setClearedCount((count) => count + 1)}
                  onSwipeCommit={() => setSwipeEnterToken((n) => n + 1)}
                  onTouchInteract={() => setInputMode("touch")}
                  onPointerInteract={() => setInputMode("pointer")}
                />
              </div>
              {renderUndoBar()}
              <div className="triage-shortcuts-hint" aria-hidden="true">
                {inputMode === "touch" ? (
                  <>
                    {visibleItems.length > 1 && (
                      <span className="triage-touch-hint-chip">
                        <ArrowLeft size={12} /> Swipe Defer
                      </span>
                    )}
                    {activeItem.kind !== "decision" ? (
                      <span className="triage-touch-hint-chip is-success">
                        Swipe Approve &amp; Done <ArrowRight size={12} />
                      </span>
                    ) : visibleItems.length > 1 ? (
                      <span className="triage-touch-hint-chip">
                        Swipe Previous <ArrowRight size={12} />
                      </span>
                    ) : (
                      <span className="triage-touch-hint-chip">Tap an option to answer</span>
                    )}
                    <span className="triage-touch-hint-muted">Swipe rail rows too</span>
                  </>
                ) : (
                  <>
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
                  </>
                )}
              </div>
            </section>
          </div>
        )}

        {!empty && mobileViewport && (
          <div className="triage-accordion-wrap">
            {orderedItems.length >= 5 && hasMultipleKinds && renderFilterPills("triage-filters is-mobile")}
            {renderUndoBar("is-mobile")}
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
                      <TriageFocusCard
                        key={entry.id}
                        item={entry}
                        itemCount={visibleItems.length}
                        mobileViewport
                        enterFromSwipe={swipeEnterToken > 0}
                        onOpenDecision={onOpenDecision}
                        onOpenTask={onOpenTask}
                        onMarkDone={(task) => markDone(task, true)}
                        onReopenTask={onReopenTask ? reopenTask : undefined}
                        onDefer={() => deferActive(true)}
                        onStepPrev={() => stepDeck(-1)}
                        onDecisionResolved={() => setClearedCount((count) => count + 1)}
                        onSwipeCommit={() => setSwipeEnterToken((n) => n + 1)}
                        onTouchInteract={() => setInputMode("touch")}
                        onPointerInteract={() => setInputMode("pointer")}
                      />
                    ) : (
                      <div className={`triage-queue-row is-${entry.kind}`}>
                        <button
                          type="button"
                          className="triage-queue-select"
                          aria-expanded={false}
                          onClick={() => {
                            setSwipeEnterToken(0);
                            setActiveIndex(index);
                          }}
                        >
                          <span className={`triage-queue-icon is-${entry.kind}`} aria-hidden="true">
                            <TriageKindIcon kind={entry.kind} size={14} />
                          </span>
                          <span className="triage-queue-text">
                            <strong>{triageItemTitle(entry)}</strong>
                            <small>
                              {triageItemChannel(entry)} · {triageItemActor(entry)} · {triageKindLabel(entry.kind)}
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
                            onClick={() => markDone(entry.item.task, true)}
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
