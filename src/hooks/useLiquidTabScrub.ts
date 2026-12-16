import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  NAV_DROPLET_BASE_SCALE_X,
  NAV_DROPLET_BASE_SCALE_Y,
  NAV_SCRUB_DRAG_PX,
  NAV_SCRUB_HOLD_MS,
  dropletFrameForPointerX,
  indexForPointerX,
  liquidStretchForVelocity,
  type NavTabSlot,
} from "../mobile-nav-scrub";
import {
  acquireDirectTouchStream,
  isRecentDirectTouch,
  reportDirectTouchInteraction,
  subscribeDirectTouchEvents,
  type DirectTouchEventPayload,
} from "../touch-bridge";
import { isDelayedDirectTouchMouseDown } from "../triage-deck";

type PersistedPillState = {
  index: number;
  left: number;
  width: number;
  fromScrub: boolean;
};

type DragState = {
  pointerId: number;
  startClientX: number;
  lastClientX: number;
  lastTime: number;
  downAt: number;
  sawMouseDown: boolean;
  confirmedTouch: boolean;
  navLeft: number;
  slots: NavTabSlot[];
  scrubbing: boolean;
  targetIndex: number;
  lastLeft: number;
  lastWidth: number;
  holdTimer: number | null;
  relaxTimer: number | null;
};

type NativeDragState = {
  touchId: string;
  startClientX: number;
  lastClientX: number;
  lastTime: number;
  navLeft: number;
  slots: NavTabSlot[];
  scrubbing: boolean;
  targetIndex: number;
  lastLeft: number;
  lastWidth: number;
  holdTimer: number | null;
  relaxTimer: number | null;
  releaseStream: () => void;
};

const NATIVE_HIT_SLOP_Y_PX = 8;
const lastPillByKey = new Map<string, PersistedPillState>();

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export type UseLiquidTabScrubOptions = {
  activeIndex: number;
  count: number;
  onSelect: (index: number) => void;
  /** Shared key so remounted bars (e.g. WorkspaceSwitcher across modals) glide continuously. */
  persistKey: string;
  /** Change token (e.g. badge counts) to re-measure variable-width tab pills. */
  layoutKey?: string;
  /** When true, only direct touch / pen activates hold-and-drag scrubbing; mouse uses instant clicks. */
  touchOnlyDrag?: boolean;
};

/**
 * Adds an iOS/macOS 27 Liquid Glass sliding active pill + touch-scrub drag
 * indicator to any horizontal tab bar or segmented control, supporting
 * variable-width slots, native macOS 27 direct-touch streaming (immune to
 * WKWebView gesture arbitration), and seamless cross-portal transitions.
 */
export function useLiquidTabScrub<TContainer extends HTMLElement = HTMLElement>({
  activeIndex,
  count,
  onSelect,
  persistKey,
  layoutKey = "",
  touchOnlyDrag = true,
}: UseLiquidTabScrubOptions) {
  const containerRef = useRef<TContainer | null>(null);
  const pillRef = useRef<HTMLSpanElement | null>(null);
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const dragRef = useRef<DragState | null>(null);
  const nativeDragRef = useRef<NativeDragState | null>(null);
  const scrubbingRef = useRef(false);
  const suppressClickRef = useRef(false);
  const suppressClickTimerRef = useRef<number | null>(null);
  const activeIndexRef = useRef(activeIndex);
  activeIndexRef.current = activeIndex;
  const countRef = useRef(count);
  countRef.current = count;
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const [scrubIndex, setScrubIndex] = useState<number | null>(null);

  function measureSlots(): NavTabSlot[] {
    const slots: NavTabSlot[] = [];
    const total = countRef.current;
    for (let i = 0; i < total; i += 1) {
      const button = buttonRefs.current[i];
      if (!button) {
        slots.push({ left: 0, width: 0 });
      } else {
        slots.push({ left: button.offsetLeft, width: button.offsetWidth });
      }
    }
    return slots;
  }

  function applyRestingPill(index: number, animate: boolean, settleFromDroplet = false) {
    const pill = pillRef.current;
    if (!pill) return;
    const slots = measureSlots();
    if (index < 0 || !slots[index] || slots[index].width <= 0) {
      pill.style.opacity = "0";
      return;
    }
    const target = slots[index];
    pill.style.width = `${target.width}px`;
    pill.style.opacity = "1";

    const reduced = prefersReducedMotion();
    if (!animate || reduced) {
      pill.style.transition = "none";
      pill.style.transform = `translate3d(${target.left}px, 0, 0) scale(1, 1)`;
      void pill.offsetWidth;
      pill.style.removeProperty("transition");
      return;
    }

    if (settleFromDroplet) {
      pill.style.transition = "none";
      pill.style.transform = `translate3d(${target.left}px, 0, 0) scale(${NAV_DROPLET_BASE_SCALE_X}, ${NAV_DROPLET_BASE_SCALE_Y})`;
      void pill.offsetWidth;
      pill.style.removeProperty("transition");
      pill.style.transform = `translate3d(${target.left}px, 0, 0) scale(1, 1)`;
      return;
    }

    const prev = lastPillByKey.get(persistKey);
    const fromSlot = prev && prev.index >= 0 && prev.index !== index
      ? (slots[prev.index]?.width ? slots[prev.index] : (prev.width > 0 ? { left: prev.left, width: prev.width } : null))
      : null;
    if (fromSlot && fromSlot.width > 0) {
      pill.style.transition = "none";
      pill.style.width = `${fromSlot.width}px`;
      pill.style.transform = `translate3d(${fromSlot.left}px, 0, 0) scale(1, 1)`;
      void pill.offsetWidth;
      pill.style.removeProperty("transition");
      pill.style.width = `${target.width}px`;
      pill.style.transform = `translate3d(${target.left}px, 0, 0) scale(1, 1)`;
      return;
    }

    pill.style.transform = `translate3d(${target.left}px, 0, 0) scale(1, 1)`;
  }

  function writeDropletTransform(left: number, scaleX: number, scaleY: number, width: number) {
    const pill = pillRef.current;
    if (!pill) return;
    pill.style.width = `${width}px`;
    pill.style.opacity = "1";
    pill.style.transform = `translate3d(${left}px, 0, 0) scale(${scaleX}, ${scaleY})`;
  }

  function armClickSuppression() {
    suppressClickRef.current = true;
    if (suppressClickTimerRef.current !== null) window.clearTimeout(suppressClickTimerRef.current);
    suppressClickTimerRef.current = window.setTimeout(() => {
      suppressClickRef.current = false;
      suppressClickTimerRef.current = null;
    }, 350);
  }

  function clearTimers(state: { holdTimer: number | null; relaxTimer: number | null }) {
    if (state.holdTimer !== null) {
      window.clearTimeout(state.holdTimer);
      state.holdTimer = null;
    }
    if (state.relaxTimer !== null) {
      window.clearTimeout(state.relaxTimer);
      state.relaxTimer = null;
    }
  }

  function scheduleStretchRelax<T extends { relaxTimer: number | null; scrubbing: boolean; lastLeft: number; lastWidth: number }>(
    drag: T,
    isCurrent: () => boolean,
  ) {
    if (drag.relaxTimer !== null) window.clearTimeout(drag.relaxTimer);
    drag.relaxTimer = window.setTimeout(() => {
      drag.relaxTimer = null;
      if (!isCurrent() || !drag.scrubbing) return;
      if (drag.lastWidth > 0) {
        writeDropletTransform(drag.lastLeft, NAV_DROPLET_BASE_SCALE_X, NAV_DROPLET_BASE_SCALE_Y, drag.lastWidth);
      }
    }, 80);
  }

  function updateScrubFrame<T extends {
    slots: NavTabSlot[];
    scrubbing: boolean;
    targetIndex: number;
    lastLeft: number;
    lastWidth: number;
    relaxTimer: number | null;
  }>(drag: T, pointerX: number, vx: number, isCurrent: () => boolean) {
    const frame = dropletFrameForPointerX(pointerX, drag.slots);
    const { scaleX, scaleY } = liquidStretchForVelocity(vx);
    drag.lastLeft = frame.left;
    drag.lastWidth = frame.width;
    if (frame.width > 0) {
      writeDropletTransform(frame.left, scaleX, scaleY, frame.width);
      scheduleStretchRelax(drag, isCurrent);
    }
    const nextIndex = indexForPointerX(pointerX, drag.slots);
    if (nextIndex !== drag.targetIndex) {
      drag.targetIndex = nextIndex;
      setScrubIndex(nextIndex);
      if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
        try { navigator.vibrate(6); } catch {}
      }
    }
  }

  function finishScrubVisual(chosen: number, slots: NavTabSlot[], commit: boolean) {
    scrubbingRef.current = false;
    armClickSuppression();
    setScrubIndex(null);

    if (commit && chosen >= 0 && chosen < countRef.current && chosen !== activeIndexRef.current) {
      const targetSlot = slots[chosen];
      lastPillByKey.set(persistKey, {
        index: chosen,
        left: targetSlot?.left ?? 0,
        width: targetSlot?.width ?? 0,
        fromScrub: true,
      });
      applyRestingPill(chosen, true, false);
      onSelectRef.current(chosen);
      return;
    }

    applyRestingPill(activeIndexRef.current, true, false);
  }

  useLayoutEffect(() => {
    if (scrubbingRef.current) return;
    const prev = lastPillByKey.get(persistKey);
    const shouldSettle = Boolean(prev?.fromScrub && prev.index === activeIndex);
    const shouldGlide = Boolean(prev && !prev.fromScrub && prev.index >= 0 && prev.index !== activeIndex);
    applyRestingPill(activeIndex, shouldSettle || shouldGlide, shouldSettle);
    const slots = measureSlots();
    const target = slots[activeIndex];
    if (target && target.width > 0) {
      lastPillByKey.set(persistKey, {
        index: activeIndex,
        left: target.left,
        width: target.width,
        fromScrub: false,
      });
    }
  }, [activeIndex, count, layoutKey, persistKey]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (!scrubbingRef.current) applyRestingPill(activeIndex, false);
    });
    observer.observe(container);
    for (let i = 0; i < count; i += 1) {
      const btn = buttonRefs.current[i];
      if (btn) observer.observe(btn);
    }
    return () => observer.disconnect();
  }, [activeIndex, count, layoutKey]);

  // Native macOS 27 direct-touch fast-path: acquires coalesced move streaming ONLY
  // while a single finger is touching inside this tab bar, driving the Liquid Glass
  // droplet at 0ms / 120fps even when WKWebView arbitrates or cancels DOM pointermove.
  useEffect(() => {
    function endNativeDrag(commit: boolean) {
      const nativeDrag = nativeDragRef.current;
      if (!nativeDrag) return;
      nativeDragRef.current = null;
      clearTimers(nativeDrag);
      nativeDrag.releaseStream();
      if (!nativeDrag.scrubbing) return;
      finishScrubVisual(nativeDrag.targetIndex, nativeDrag.slots, commit);
    }

    function enterNativeScrubbing(nativeDrag: NativeDragState, pointerX: number, vx: number) {
      if (nativeDrag.holdTimer !== null) {
        window.clearTimeout(nativeDrag.holdTimer);
        nativeDrag.holdTimer = null;
      }
      // Cancel any concurrent synthesized DOM pointer drag.
      if (dragRef.current) {
        clearTimers(dragRef.current);
        dragRef.current = null;
      }
      nativeDrag.scrubbing = true;
      scrubbingRef.current = true;
      const frame = dropletFrameForPointerX(pointerX, nativeDrag.slots);
      const { scaleX, scaleY } = liquidStretchForVelocity(vx);
      nativeDrag.lastLeft = frame.left;
      nativeDrag.lastWidth = frame.width;
      nativeDrag.targetIndex = indexForPointerX(pointerX, nativeDrag.slots);
      setScrubIndex(nativeDrag.targetIndex);
      if (frame.width > 0) {
        writeDropletTransform(frame.left, scaleX, scaleY, frame.width);
        scheduleStretchRelax(nativeDrag, () => nativeDragRef.current === nativeDrag);
      }
    }

    const unsubscribe = subscribeDirectTouchEvents((event: DirectTouchEventPayload) => {
      const container = containerRef.current;
      if (!container) return;

      const current = nativeDragRef.current;
      if (!current) {
        if (event.phase !== "began" || event.activeTouchCount !== 1) return;
        const first = event.points.find((pt) => pt.phase === "began") ?? event.points[0];
        if (!first) return;
        const rect = container.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        if (
          first.x < rect.left
          || first.x > rect.right
          || first.y < rect.top - NATIVE_HIT_SLOP_Y_PX
          || first.y > rect.bottom + NATIVE_HIT_SLOP_Y_PX
        ) {
          return;
        }
        // Ignore hits when this bar is covered by an inert background layer.
        if (container.closest("[inert]")) return;
        const slots = measureSlots();
        if (slots.length === 0 || slots[0].width <= 0) return;
        const pointerX = first.x - rect.left;
        const initialIndex = indexForPointerX(pointerX, slots);
        const releaseStream = acquireDirectTouchStream();
        const nativeDrag: NativeDragState = {
          touchId: first.id,
          startClientX: first.x,
          lastClientX: first.x,
          lastTime: event.timestampMs,
          navLeft: rect.left,
          slots,
          scrubbing: false,
          targetIndex: initialIndex,
          lastLeft: slots[Math.max(0, initialIndex)]?.left ?? 0,
          lastWidth: slots[Math.max(0, initialIndex)]?.width ?? slots[0].width,
          holdTimer: null,
          relaxTimer: null,
          releaseStream,
        };
        nativeDrag.holdTimer = window.setTimeout(() => {
          nativeDrag.holdTimer = null;
          if (nativeDragRef.current !== nativeDrag || nativeDrag.scrubbing) return;
          enterNativeScrubbing(nativeDrag, nativeDrag.lastClientX - nativeDrag.navLeft, 0);
        }, NAV_SCRUB_HOLD_MS);
        nativeDragRef.current = nativeDrag;
        return;
      }

      // Multi-finger gesture started: yield cleanly so 2/3-finger global gestures win.
      if (event.activeTouchCount > 1 || event.phase === "cancelled") {
        endNativeDrag(false);
        return;
      }

      const matching = event.points.filter((pt) => pt.id === current.touchId);
      const latest = matching[matching.length - 1];
      if (latest) {
        const dt = Math.max(1, event.timestampMs - current.lastTime);
        const vx = (latest.x - current.lastClientX) / dt;
        current.lastClientX = latest.x;
        current.lastTime = event.timestampMs;
        const pointerX = latest.x - current.navLeft;
        if (!current.scrubbing) {
          if (Math.abs(latest.x - current.startClientX) >= NAV_SCRUB_DRAG_PX) {
            enterNativeScrubbing(current, pointerX, vx);
          }
        } else {
          updateScrubFrame(current, pointerX, vx, () => nativeDragRef.current === current);
        }
      }

      const finished = event.phase === "ended"
        || event.activeTouchCount === 0
        || matching.some((pt) => pt.phase === "ended" || pt.phase === "cancelled");
      if (finished) {
        endNativeDrag(!matching.some((pt) => pt.phase === "cancelled"));
      }
    });

    return () => {
      unsubscribe();
      endNativeDrag(false);
    };
  }, [persistKey]);

  useEffect(() => {
    return () => {
      const drag = dragRef.current;
      if (drag) clearTimers(drag);
      if (suppressClickTimerRef.current !== null) window.clearTimeout(suppressClickTimerRef.current);
    };
  }, []);

  function armHoldTimer(drag: DragState) {
    if (drag.holdTimer !== null || drag.scrubbing) return;
    drag.holdTimer = window.setTimeout(() => {
      drag.holdTimer = null;
      if (dragRef.current !== drag || drag.scrubbing || !drag.confirmedTouch) return;
      enterScrubbing(drag, drag.lastClientX - drag.navLeft, 0);
    }, NAV_SCRUB_HOLD_MS);
  }

  function enterScrubbing(drag: DragState, pointerX: number, vx: number) {
    if (drag.holdTimer !== null) {
      window.clearTimeout(drag.holdTimer);
      drag.holdTimer = null;
    }
    drag.scrubbing = true;
    scrubbingRef.current = true;
    const container = containerRef.current;
    if (container) {
      try {
        container.setPointerCapture(drag.pointerId);
      } catch {
        // Synthetic pointer events in tests may not have an active OS pointer id.
      }
    }
    const frame = dropletFrameForPointerX(pointerX, drag.slots);
    const { scaleX, scaleY } = liquidStretchForVelocity(vx);
    drag.lastLeft = frame.left;
    drag.lastWidth = frame.width;
    drag.targetIndex = indexForPointerX(pointerX, drag.slots);
    setScrubIndex(drag.targetIndex);
    if (frame.width > 0) {
      writeDropletTransform(frame.left, scaleX, scaleY, frame.width);
      scheduleStretchRelax(drag, () => dragRef.current === drag);
    }
  }

  function releaseCapture(pointerId: number) {
    const container = containerRef.current;
    if (!container) return;
    try {
      if (container.hasPointerCapture(pointerId)) container.releasePointerCapture(pointerId);
    } catch {
      // Ignore if capture was already released.
    }
  }

  function handlePointerDown(event: ReactPointerEvent<TContainer>) {
    if (nativeDragRef.current) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    suppressClickRef.current = false;
    if (suppressClickTimerRef.current !== null) {
      window.clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = null;
    }
    const container = containerRef.current;
    if (!container) return;
    const slots = measureSlots();
    if (slots.length === 0 || slots[0].width <= 0) return;
    const isDirect = !touchOnlyDrag
      || event.pointerType === "touch"
      || event.pointerType === "pen"
      || isRecentDirectTouch();
    if (!isDirect && event.pointerType !== "mouse") return;

    const rect = container.getBoundingClientRect();
    const pointerX = event.clientX - rect.left;
    const initialIndex = indexForPointerX(pointerX, slots);
    if (dragRef.current) clearTimers(dragRef.current);

    const drag: DragState = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      lastClientX: event.clientX,
      lastTime: event.timeStamp,
      downAt: performance.now(),
      sawMouseDown: false,
      confirmedTouch: isDirect,
      navLeft: rect.left,
      slots,
      scrubbing: false,
      targetIndex: initialIndex,
      lastLeft: slots[Math.max(0, initialIndex)]?.left ?? 0,
      lastWidth: slots[Math.max(0, initialIndex)]?.width ?? slots[0].width,
      holdTimer: null,
      relaxTimer: null,
    };
    dragRef.current = drag;
    if (drag.confirmedTouch) {
      armHoldTimer(drag);
    }
  }

  function handleMouseDown() {
    const drag = dragRef.current;
    if (!drag) return;
    drag.sawMouseDown = true;
    if (drag.confirmedTouch) return;
    const delayMs = performance.now() - drag.downAt;
    if (isDelayedDirectTouchMouseDown(delayMs) || isRecentDirectTouch()) {
      drag.confirmedTouch = true;
      reportDirectTouchInteraction();
      armHoldTimer(drag);
    } else {
      clearTimers(drag);
      dragRef.current = null;
    }
  }

  function handlePointerMove(event: ReactPointerEvent<TContainer>) {
    if (nativeDragRef.current) return;
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (!drag.confirmedTouch) {
      if (isRecentDirectTouch() || (!drag.sawMouseDown && (event.buttons & 1) !== 0)) {
        drag.confirmedTouch = true;
        reportDirectTouchInteraction();
        armHoldTimer(drag);
      } else {
        return;
      }
    }
    const pointerX = event.clientX - drag.navLeft;
    const dt = Math.max(1, event.timeStamp - drag.lastTime);
    const vx = (event.clientX - drag.lastClientX) / dt;
    drag.lastClientX = event.clientX;
    drag.lastTime = event.timeStamp;

    if (!drag.scrubbing) {
      if (Math.abs(event.clientX - drag.startClientX) < NAV_SCRUB_DRAG_PX) return;
      enterScrubbing(drag, pointerX, vx);
      return;
    }

    updateScrubFrame(drag, pointerX, vx, () => dragRef.current === drag);
  }

  function finishDrag(event: ReactPointerEvent<TContainer>, commit: boolean) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    clearTimers(drag);
    dragRef.current = null;
    releaseCapture(event.pointerId);

    if (!drag.scrubbing) return;
    finishScrubVisual(drag.targetIndex, drag.slots, commit);
  }

  function handleClickCapture(event: ReactMouseEvent<TContainer>) {
    if (!suppressClickRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    suppressClickRef.current = false;
  }

  function registerButton(index: number) {
    return (node: HTMLButtonElement | null) => {
      buttonRefs.current[index] = node;
    };
  }

  const isScrubbing = scrubIndex !== null;

  return {
    containerRef,
    pillRef,
    scrubIndex,
    isScrubbing,
    registerButton,
    containerProps: {
      "data-scrubbing": isScrubbing ? "true" : undefined,
      onPointerDown: handlePointerDown,
      onMouseDown: handleMouseDown,
      onPointerMove: handlePointerMove,
      onPointerUp: (event: ReactPointerEvent<TContainer>) => finishDrag(event, true),
      onPointerCancel: (event: ReactPointerEvent<TContainer>) => finishDrag(event, false),
      onClickCapture: handleClickCapture,
    },
  };
}

export function resetLiquidTabScrubForTest() {
  lastPillByKey.clear();
}
