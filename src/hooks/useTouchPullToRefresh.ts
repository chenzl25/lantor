import { type RefObject, useEffect, useRef, useState } from "react";

import { isRecentDirectTouch } from "../touch-bridge";
import { isDelayedDirectTouchMouseDown } from "../triage-deck";

export const PULL_TO_REFRESH_ARM_PX = 52;
const PULL_TO_REFRESH_MAX_PX = 76;
const PULL_LOCK_PX = 10;
const PULL_VERTICAL_RATIO = 1.35;

/** Damped elastic displacement for touch pull-to-refresh. */
export function computePullToRefreshDistance(rawDy: number): number {
  if (!Number.isFinite(rawDy) || rawDy <= 0) return 0;
  return Math.min(PULL_TO_REFRESH_MAX_PX, Math.round(Math.pow(rawDy, 0.78) * 2.1));
}

type UseTouchPullToRefreshOptions = {
  containerRef: RefObject<HTMLElement | null>;
  enabled?: boolean;
  refreshing: boolean;
  onRefresh: () => void | Promise<void>;
};

/**
 * Touch-only elastic pull-to-refresh for inner scrollable views (such as the
 * GitHub inbox or channel GitHub tab). Ignores mouse/trackpad drag so normal
 * desktop text selection and scrolling stay untouched.
 */
export function useTouchPullToRefresh({
  containerRef,
  enabled = true,
  refreshing,
  onRefresh,
}: UseTouchPullToRefreshOptions) {
  const [pullPx, setPullPx] = useState(0);
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  const refreshingRef = useRef(refreshing);
  refreshingRef.current = refreshing;

  useEffect(() => {
    const node = containerRef.current;
    if (!node || !enabled) {
      setPullPx(0);
      return;
    }

    let gesture: {
      pointerId: number;
      startX: number;
      startY: number;
      downAt: number;
      confirmedTouch: boolean;
      locked: "pull" | "ignored" | null;
      pull: number;
    } | null = null;

    function reset() {
      gesture = null;
      setPullPx(0);
    }

    function onPointerDown(event: PointerEvent) {
      if (refreshingRef.current || node!.scrollTop > 0) return;
      const isDirect = event.pointerType === "touch" || event.pointerType === "pen" || isRecentDirectTouch();
      if (!isDirect && (event.pointerType !== "mouse" || event.button !== 0)) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
      gesture = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        downAt: performance.now(),
        confirmedTouch: isDirect,
        locked: null,
        pull: 0,
      };
    }

    function onMouseDown() {
      if (!gesture || gesture.confirmedTouch) return;
      const delayMs = performance.now() - gesture.downAt;
      if (isDelayedDirectTouchMouseDown(delayMs)) {
        gesture.confirmedTouch = true;
      } else {
        reset();
      }
    }

    function onPointerMove(event: PointerEvent) {
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      if (node!.scrollTop > 0) {
        reset();
        return;
      }
      if (!gesture.confirmedTouch && isRecentDirectTouch()) {
        gesture.confirmedTouch = true;
      }
      const dx = event.clientX - gesture.startX;
      const dy = event.clientY - gesture.startY;
      if (gesture.locked === null) {
        if (Math.abs(dx) < PULL_LOCK_PX && Math.abs(dy) < PULL_LOCK_PX) return;
        if (!gesture.confirmedTouch) {
          gesture.locked = "ignored";
          return;
        }
        if (dy > 0 && dy > Math.abs(dx) * PULL_VERTICAL_RATIO) {
          gesture.locked = "pull";
        } else {
          gesture.locked = "ignored";
          return;
        }
      }
      if (gesture.locked !== "pull") return;
      const nextPull = computePullToRefreshDistance(dy);
      gesture.pull = nextPull;
      setPullPx(nextPull);
    }

    function finish(cancelled: boolean) {
      if (!gesture) return;
      const shouldRefresh = !cancelled && gesture.locked === "pull" && gesture.pull >= PULL_TO_REFRESH_ARM_PX;
      reset();
      if (shouldRefresh && !refreshingRef.current) {
        void onRefreshRef.current();
      }
    }

    function onPointerUp(event: PointerEvent) {
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      finish(false);
    }

    function onPointerCancel(event: PointerEvent) {
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      finish(true);
    }

    node.addEventListener("pointerdown", onPointerDown, { passive: true });
    node.addEventListener("mousedown", onMouseDown, { passive: true });
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("pointerup", onPointerUp, { passive: true });
    window.addEventListener("pointercancel", onPointerCancel, { passive: true });
    return () => {
      node.removeEventListener("pointerdown", onPointerDown);
      node.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
    };
  }, [containerRef, enabled]);

  return {
    pullPx,
    armed: pullPx >= PULL_TO_REFRESH_ARM_PX,
  };
}
