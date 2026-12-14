import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import {
  NAV_DROPLET_BASE_SCALE_X,
  NAV_DROPLET_BASE_SCALE_Y,
  NAV_SCRUB_DRAG_PX,
  NAV_SCRUB_HOLD_MS,
  dropletOffsetForPointerX,
  indexForPointerX,
  liquidStretchForVelocity,
  type NavTabSlot,
} from "../mobile-nav-scrub";
import { UnreadBadge } from "./UnreadBadge";

export type MobileNavItem = {
  key: string;
  label: string;
  icon: ReactNode;
  active: boolean;
  unreadCount?: number;
  hasUnread?: boolean;
  onSelect: () => void;
};

type MobileBottomNavProps = {
  items: ReadonlyArray<MobileNavItem>;
};

type DragState = {
  pointerId: number;
  startClientX: number;
  lastClientX: number;
  lastTime: number;
  navLeft: number;
  slots: NavTabSlot[];
  scrubbing: boolean;
  targetIndex: number;
  lastOffset: number;
  holdTimer: number | null;
  relaxTimer: number | null;
};

// Persists pill position across modal portal mounts so tab transitions glide continuously.
let lastPillState: { index: number; fromScrub: boolean } = { index: -1, fromScrub: false };

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function MobileBottomNav({ items }: MobileBottomNavProps) {
  const navRef = useRef<HTMLElement | null>(null);
  const pillRef = useRef<HTMLSpanElement | null>(null);
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const dragRef = useRef<DragState | null>(null);
  const scrubbingRef = useRef(false);
  const suppressClickRef = useRef(false);
  const suppressClickTimerRef = useRef<number | null>(null);
  const [scrubIndex, setScrubIndex] = useState<number | null>(null);

  const activeIndex = items.findIndex((item) => item.active);

  function measureSlots(): NavTabSlot[] {
    return items.map((_, index) => {
      const button = buttonRefs.current[index];
      if (!button) return { left: 0, width: 0 };
      return { left: button.offsetLeft, width: button.offsetWidth };
    });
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

    const fromSlot = lastPillState.index >= 0 && lastPillState.index !== index ? slots[lastPillState.index] : null;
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

  useLayoutEffect(() => {
    if (scrubbingRef.current) return;
    const shouldSettle = lastPillState.fromScrub && lastPillState.index === activeIndex;
    const shouldGlide = !lastPillState.fromScrub && lastPillState.index >= 0 && lastPillState.index !== activeIndex;
    applyRestingPill(activeIndex, shouldSettle || shouldGlide, shouldSettle);
    lastPillState = { index: activeIndex, fromScrub: false };
  }, [activeIndex, items.length]);

  useEffect(() => {
    const nav = navRef.current;
    if (!nav || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (!scrubbingRef.current) applyRestingPill(activeIndex, false);
    });
    observer.observe(nav);
    return () => observer.disconnect();
  }, [activeIndex, items.length]);

  useEffect(() => {
    return () => {
      const drag = dragRef.current;
      if (drag?.holdTimer !== null && drag?.holdTimer !== undefined) window.clearTimeout(drag.holdTimer);
      if (drag?.relaxTimer !== null && drag?.relaxTimer !== undefined) window.clearTimeout(drag.relaxTimer);
      if (suppressClickTimerRef.current !== null) window.clearTimeout(suppressClickTimerRef.current);
    };
  }, []);

  function writeDropletTransform(offset: number, scaleX: number, scaleY: number, slotWidth: number) {
    const pill = pillRef.current;
    if (!pill) return;
    pill.style.width = `${slotWidth}px`;
    pill.style.opacity = "1";
    pill.style.transform = `translate3d(${offset}px, 0, 0) scale(${scaleX}, ${scaleY})`;
  }

  function scheduleStretchRelax(drag: DragState) {
    if (drag.relaxTimer !== null) window.clearTimeout(drag.relaxTimer);
    drag.relaxTimer = window.setTimeout(() => {
      drag.relaxTimer = null;
      if (dragRef.current !== drag || !drag.scrubbing) return;
      const slotWidth = drag.slots[0]?.width ?? 0;
      if (slotWidth > 0) {
        writeDropletTransform(drag.lastOffset, NAV_DROPLET_BASE_SCALE_X, NAV_DROPLET_BASE_SCALE_Y, slotWidth);
      }
    }, 80);
  }

  function enterScrubbing(drag: DragState, pointerX: number, vx: number) {
    if (drag.holdTimer !== null) {
      window.clearTimeout(drag.holdTimer);
      drag.holdTimer = null;
    }
    drag.scrubbing = true;
    scrubbingRef.current = true;
    const nav = navRef.current;
    if (nav) {
      try {
        nav.setPointerCapture(drag.pointerId);
      } catch {
        // Synthetic pointer events in tests may not have an active OS pointer id.
      }
    }
    const offset = dropletOffsetForPointerX(pointerX, drag.slots);
    const { scaleX, scaleY } = liquidStretchForVelocity(vx);
    drag.lastOffset = offset;
    drag.targetIndex = indexForPointerX(pointerX, drag.slots);
    setScrubIndex(drag.targetIndex);
    const slotWidth = drag.slots[0]?.width ?? 0;
    if (slotWidth > 0) {
      writeDropletTransform(offset, scaleX, scaleY, slotWidth);
      scheduleStretchRelax(drag);
    }
  }

  function clearDragTimers(drag: DragState) {
    if (drag.holdTimer !== null) {
      window.clearTimeout(drag.holdTimer);
      drag.holdTimer = null;
    }
    if (drag.relaxTimer !== null) {
      window.clearTimeout(drag.relaxTimer);
      drag.relaxTimer = null;
    }
  }

  function releaseCapture(pointerId: number) {
    const nav = navRef.current;
    if (!nav) return;
    try {
      if (nav.hasPointerCapture(pointerId)) nav.releasePointerCapture(pointerId);
    } catch {
      // Ignore if capture was already released.
    }
  }

  function handlePointerDown(event: PointerEvent<HTMLElement>) {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    suppressClickRef.current = false;
    if (suppressClickTimerRef.current !== null) {
      window.clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = null;
    }
    const nav = navRef.current;
    if (!nav) return;
    const slots = measureSlots();
    if (slots.length === 0 || slots[0].width <= 0) return;
    const navRect = nav.getBoundingClientRect();
    const pointerX = event.clientX - navRect.left;
    const initialIndex = indexForPointerX(pointerX, slots);
    if (dragRef.current) clearDragTimers(dragRef.current);

    const drag: DragState = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      lastClientX: event.clientX,
      lastTime: event.timeStamp,
      navLeft: navRect.left,
      slots,
      scrubbing: false,
      targetIndex: initialIndex,
      lastOffset: slots[Math.max(0, initialIndex)]?.left ?? 0,
      holdTimer: null,
      relaxTimer: null,
    };
    drag.holdTimer = window.setTimeout(() => {
      drag.holdTimer = null;
      if (dragRef.current !== drag || drag.scrubbing) return;
      enterScrubbing(drag, drag.lastClientX - drag.navLeft, 0);
    }, NAV_SCRUB_HOLD_MS);
    dragRef.current = drag;
  }

  function handlePointerMove(event: PointerEvent<HTMLElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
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

    const offset = dropletOffsetForPointerX(pointerX, drag.slots);
    const { scaleX, scaleY } = liquidStretchForVelocity(vx);
    drag.lastOffset = offset;
    const slotWidth = drag.slots[0]?.width ?? 0;
    if (slotWidth > 0) {
      writeDropletTransform(offset, scaleX, scaleY, slotWidth);
      scheduleStretchRelax(drag);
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

  function finishDrag(event: PointerEvent<HTMLElement>, commit: boolean) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    clearDragTimers(drag);
    dragRef.current = null;
    releaseCapture(event.pointerId);

    if (!drag.scrubbing) return;

    scrubbingRef.current = false;
    suppressClickRef.current = true;
    if (suppressClickTimerRef.current !== null) window.clearTimeout(suppressClickTimerRef.current);
    suppressClickTimerRef.current = window.setTimeout(() => {
      suppressClickRef.current = false;
      suppressClickTimerRef.current = null;
    }, 350);

    const chosen = drag.targetIndex;
    setScrubIndex(null);

    if (commit && chosen >= 0 && chosen < items.length && chosen !== activeIndex) {
      lastPillState = { index: chosen, fromScrub: true };
      applyRestingPill(chosen, true, false);
      items[chosen].onSelect();
      return;
    }

    // Released on the current active tab or cancelled: spring smoothly back to resting slot.
    applyRestingPill(activeIndex, true, false);
  }

  const isScrubbing = scrubIndex !== null;

  return (
    <nav
      ref={navRef}
      className="mobile-bottom-nav"
      aria-label="Primary mobile navigation"
      data-scrubbing={isScrubbing ? "true" : undefined}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(event) => finishDrag(event, true)}
      onPointerCancel={(event) => finishDrag(event, false)}
      onClickCapture={(event) => {
        if (!suppressClickRef.current) return;
        event.preventDefault();
        event.stopPropagation();
        suppressClickRef.current = false;
      }}
    >
      <span ref={pillRef} className="mobile-bottom-nav-pill" aria-hidden="true" />
      {items.map((item, index) => {
        const unread = Boolean(item.hasUnread || (item.unreadCount && item.unreadCount > 0));
        const highlighted = isScrubbing ? scrubIndex === index : item.active;
        const classes = [
          item.active ? "active" : "",
          isScrubbing && scrubIndex === index ? "scrub-target" : "",
          highlighted ? "is-highlighted" : "",
          unread ? "has-unread" : "",
        ].filter(Boolean).join(" ");
        return (
          <button
            key={item.key}
            ref={(node) => { buttonRefs.current[index] = node; }}
            type="button"
            className={classes}
            onClick={() => item.onSelect()}
          >
            <span className="mobile-bottom-nav-icon">
              {item.icon}
              {item.unreadCount !== undefined && item.unreadCount > 0 && <UnreadBadge value={item.unreadCount} />}
            </span>
            <span>{item.label}</span>
          </button>
        );
      })}
    </nav>
  );
}
