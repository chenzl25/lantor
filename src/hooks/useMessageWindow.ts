import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  computeMessageWindow,
  computeWindowAroundVisibleRange,
  estimateMessageRowHeight,
  MESSAGE_WINDOW_THRESHOLD,
  shouldUpdateMessageWindow,
} from "../message-window";
import type { Message } from "../types";

type WindowBounds = { start: number; end: number };

type PendingScrollAnchor = {
  messageId: string;
  topOffset: number;
};

type UseMessageWindowOptions = {
  scopeKey: string | null;
  enabled: boolean;
  messages: readonly Message[];
  viewportRef: RefObject<HTMLDivElement | null>;
  anchorMessageId?: string | null;
  pinnedIds?: readonly (string | null | undefined)[];
  expandedIds?: ReadonlySet<string>;
};

function findVisibleRangeFromNodes(
  messages: readonly Message[],
  nodes: ReadonlyMap<string, HTMLElement>,
  viewport: HTMLElement,
): { start: number; end: number } | null {
  const count = messages.length;
  if (count === 0) return null;
  const vpRect = viewport.getBoundingClientRect();
  if (vpRect.height <= 0) return null;

  const rectAt = (index: number): DOMRect | null => {
    const node = nodes.get(messages[index].id);
    return node ? node.getBoundingClientRect() : null;
  };

  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const rect = rectAt(mid);
    if (!rect) return null;
    if (rect.bottom < vpRect.top) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const visibleStart = lo;

  lo = visibleStart;
  hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    const rect = rectAt(mid);
    if (!rect) return null;
    if (rect.top > vpRect.bottom) {
      hi = mid - 1;
    } else {
      lo = mid;
    }
  }
  return { start: visibleStart, end: lo };
}

/**
 * Windows long message lists (> MESSAGE_WINDOW_THRESHOLD rows) by rendering
 * lightweight `<article data-message-id>` shells for far-offscreen rows while
 * preserving full DOM for the viewport, generous overscan, and pinned rows.
 *
 * Keeps exact row counts and DOM order for scroll-anchor binary searches and
 * caches measured heights passively via ResizeObserver to prevent upward scroll
 * jumps on WebKit and Chromium.
 */
export function useMessageWindow({
  scopeKey,
  enabled,
  messages,
  viewportRef,
  anchorMessageId = null,
  pinnedIds,
  expandedIds,
}: UseMessageWindowOptions) {
  const [printing, setPrinting] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onBeforePrint = () => setPrinting(true);
    const onAfterPrint = () => setPrinting(false);
    window.addEventListener("beforeprint", onBeforePrint);
    window.addEventListener("afterprint", onAfterPrint);
    return () => {
      window.removeEventListener("beforeprint", onBeforePrint);
      window.removeEventListener("afterprint", onAfterPrint);
    };
  }, []);

  const active = enabled && !printing && messages.length > MESSAGE_WINDOW_THRESHOLD;
  // Begin passively caching real row heights slightly before windowing activates
  // so crossing the threshold from <=80 to 81+ collapses offscreen rows to their
  // exact measured heights with zero scrollHeight shift.
  const shouldObserveHeights = enabled && messages.length >= Math.max(1, MESSAGE_WINDOW_THRESHOLD - 20);
  const measuredHeightsRef = useRef(new Map<string, number>());
  const mountedIdsRef = useRef(new Set<string>());
  // WebKit clamps scrollTop inside removeChild if a leaving row's children are
  // removed in the same commit that first adds explicit `style.height`. Locking
  // the row's measured height for one paint before removing children prevents
  // any transient height collapse in WebKit's render tree.
  const heightLockedIdsRef = useRef(new Set<string>());
  const pendingLockIdsRef = useRef(new Set<string>());
  const observedNodesRef = useRef(new Map<string, HTMLElement>());
  const observerRef = useRef<ResizeObserver | null>(null);
  const scopeKeyRef = useRef<string | null>(scopeKey);
  const prevFirstIdRef = useRef<string | null>(messages[0]?.id ?? null);
  const prevLengthRef = useRef<number>(messages.length);
  const scrollStateRef = useRef<{ scrollTop: number; viewportHeight: number; headerOffset: number } | null>(null);
  const boundsRef = useRef<WindowBounds | null>(null);
  const pendingAnchorRef = useRef<PendingScrollAnchor | null>(null);
  const pendingCollapseRef = useRef(false);
  const latestMessagesRef = useRef(messages);
  const latestAnchorIdRef = useRef(anchorMessageId);
  latestMessagesRef.current = messages;
  latestAnchorIdRef.current = anchorMessageId;

  const [bounds, setBounds] = useState<WindowBounds | null>(null);
  const [measureTick, setMeasureTick] = useState(0);

  if (scopeKeyRef.current !== scopeKey) {
    scopeKeyRef.current = scopeKey;
    prevFirstIdRef.current = messages[0]?.id ?? null;
    prevLengthRef.current = messages.length;
    measuredHeightsRef.current.clear();
    mountedIdsRef.current.clear();
    heightLockedIdsRef.current.clear();
    pendingLockIdsRef.current.clear();
    scrollStateRef.current = null;
    boundsRef.current = null;
    pendingAnchorRef.current = null;
    pendingCollapseRef.current = false;
  } else {
    const firstId = messages[0]?.id ?? null;
    const prevLength = prevLengthRef.current;
    if (prevFirstIdRef.current && firstId && firstId !== prevFirstIdRef.current && boundsRef.current) {
      const shiftedBy = messages.findIndex((item) => item.id === prevFirstIdRef.current);
      if (shiftedBy > 0) {
        boundsRef.current = {
          start: Math.min(messages.length, boundsRef.current.start + shiftedBy),
          end: Math.min(messages.length, boundsRef.current.end + shiftedBy),
        };
      }
    } else if (messages.length > prevLength && boundsRef.current && boundsRef.current.end >= prevLength) {
      // Tail-following append: keep newly appended messages immediately hydrated
      // in the same commit so bottom-follow settles without placeholder bounce.
      const span = Math.max(48, boundsRef.current.end - boundsRef.current.start);
      boundsRef.current = {
        start: Math.max(0, messages.length - span),
        end: messages.length,
      };
    }
    prevFirstIdRef.current = firstId;
    prevLengthRef.current = messages.length;
  }

  // Reset tracked bounds when leaving active mode or switching scope.
  const pinnedSet = useMemo(() => {
    const set = new Set<string>();
    if (anchorMessageId) set.add(anchorMessageId);
    if (pinnedIds) {
      for (const id of pinnedIds) {
        if (id) set.add(id);
      }
    }
    if (expandedIds) {
      for (const id of expandedIds) set.add(id);
    }
    return set;
  }, [anchorMessageId, expandedIds, pinnedIds]);
  const latestPinnedSetRef = useRef(pinnedSet);
  latestPinnedSetRef.current = pinnedSet;

  useEffect(() => {
    if (!active) {
      scrollStateRef.current = null;
      boundsRef.current = null;
      pendingAnchorRef.current = null;
      pendingCollapseRef.current = false;
      heightLockedIdsRef.current.clear();
      pendingLockIdsRef.current.clear();
      setBounds(null);
    }
  }, [active, scopeKey]);

  // Passive ResizeObserver records exact pixel heights of hydrated rows without
  // forcing synchronous layout during scrolling or streaming.
  useEffect(() => {
    if (!shouldObserveHeights || typeof ResizeObserver === "undefined") {
      observerRef.current?.disconnect();
      observerRef.current = null;
      return;
    }
    let collapseFrame = 0;
    const observer = new ResizeObserver((entries) => {
      let newlyMeasured = false;
      for (const entry of entries) {
        const target = entry.target as HTMLElement;
        if (target.dataset.deferred === "true") continue;
        const messageId = target.dataset.messageId;
        if (!messageId) continue;
        const borderSize = entry.borderBoxSize?.[0]?.blockSize;
        const rawHeight = borderSize !== undefined && borderSize > 0
          ? borderSize
          : target.getBoundingClientRect().height;
        const height = Math.round(rawHeight * 1000) / 1000;
        if (height > 0) {
          if (!measuredHeightsRef.current.has(messageId)) newlyMeasured = true;
          measuredHeightsRef.current.set(messageId, height);
        }
      }
      if (newlyMeasured && pendingCollapseRef.current && !collapseFrame) {
        pendingCollapseRef.current = false;
        collapseFrame = requestAnimationFrame(() => {
          collapseFrame = 0;
          setMeasureTick((tick) => tick + 1);
        });
      }
    });
    observerRef.current = observer;
    for (const node of observedNodesRef.current.values()) {
      if (node.dataset.deferred !== "true") {
        observer.observe(node);
      }
    }
    return () => {
      if (collapseFrame) cancelAnimationFrame(collapseFrame);
      observer.disconnect();
      observerRef.current = null;
    };
  }, [shouldObserveHeights, scopeKey]);

  const observeRow = useCallback((messageId: string, node: HTMLElement | null) => {
    const previous = observedNodesRef.current.get(messageId);
    if (previous && previous !== node) {
      observerRef.current?.unobserve(previous);
    }
    if (node) {
      observedNodesRef.current.set(messageId, node);
      if (node.dataset.deferred === "true") {
        observerRef.current?.unobserve(node);
      } else {
        mountedIdsRef.current.add(messageId);
        observerRef.current?.observe(node);
      }
    } else {
      observedNodesRef.current.delete(messageId);
    }
  }, []);

  // Recompute window bounds on passive rAF-coalesced scroll & resize events.
  useEffect(() => {
    if (!active) return;
    const viewport = viewportRef.current;
    if (!viewport) return;

    let frame = 0;
    const computeFromViewport = () => {
      frame = 0;
      const listMessages = latestMessagesRef.current;
      if (listMessages.length <= MESSAGE_WINDOW_THRESHOLD) return;
      const viewportHeight = viewport.clientHeight;
      if (viewportHeight <= 0) return;
      const scrollTop = viewport.scrollTop;
      const visibleRange = findVisibleRangeFromNodes(listMessages, observedNodesRef.current, viewport);
      const computed = visibleRange
        ? computeWindowAroundVisibleRange({
          messages: listMessages,
          visibleStart: visibleRange.start,
          visibleEnd: visibleRange.end,
          measuredHeights: measuredHeightsRef.current,
          anchorMessageId: latestAnchorIdRef.current,
          pinnedIds: latestPinnedSetRef.current,
        })
        : (() => {
          const firstRow = viewport.querySelector<HTMLElement>("article[data-message-id]");
          const headerOffset = firstRow
            ? Math.max(0, firstRow.getBoundingClientRect().top - viewport.getBoundingClientRect().top + scrollTop)
            : 0;
          scrollStateRef.current = { scrollTop, viewportHeight, headerOffset };
          return computeMessageWindow({
            messages: listMessages,
            enabled: true,
            scrollTop,
            viewportHeight,
            headerOffset,
            measuredHeights: measuredHeightsRef.current,
            anchorMessageId: latestAnchorIdRef.current,
            pinnedIds: latestPinnedSetRef.current,
          });
        })();
      const next = { start: computed.start, end: computed.end };
      if (!shouldUpdateMessageWindow(boundsRef.current, next, listMessages.length)) return;

      // When expanding upward into unmeasured offscreen history while scrolled
      // away from the bottom, capture a visible hydrated row so we can keep it
      // stationary after newly mounted rows above it take their true height.
      const prevStart = boundsRef.current?.start ?? next.start;
      const distanceFromBottom = viewport.scrollHeight - scrollTop - viewportHeight;
      if (next.start < prevStart && distanceFromBottom > 32) {
        const vpTop = viewport.getBoundingClientRect().top;
        const hydrated = viewport.querySelectorAll<HTMLElement>(
          'article[data-message-id]:not([data-deferred="true"])',
        );
        for (const row of hydrated) {
          const rect = row.getBoundingClientRect();
          if (rect.bottom > vpTop + 4) {
            pendingAnchorRef.current = {
              messageId: row.dataset.messageId!,
              topOffset: rect.top - vpTop,
            };
            break;
          }
        }
      } else {
        pendingAnchorRef.current = null;
      }

      boundsRef.current = next;
      setBounds(next);
    };

    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(computeFromViewport);
    };

    viewport.addEventListener("scroll", schedule, { passive: true });
    const resizeObserver = typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(schedule)
      : null;
    resizeObserver?.observe(viewport);
    schedule();

    return () => {
      if (frame) cancelAnimationFrame(frame);
      viewport.removeEventListener("scroll", schedule);
      resizeObserver?.disconnect();
    };
  }, [active, scopeKey, viewportRef]);

  // Preserve visual position if newly hydrated rows above the viewport differed
  // from their estimated placeholder heights.
  useLayoutEffect(() => {
    const anchor = pendingAnchorRef.current;
    if (!anchor) return;
    pendingAnchorRef.current = null;
    const viewport = viewportRef.current;
    if (!viewport) return;
    const node = observedNodesRef.current.get(anchor.messageId)
      ?? viewport.querySelector<HTMLElement>(`article[data-message-id="${CSS.escape(anchor.messageId)}"]`);
    if (!node) return;
    const nextOffset = node.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
    const delta = nextOffset - anchor.topOffset;
    if (Math.abs(delta) > 0.5) {
      viewport.scrollTop += delta;
    }
  }, [bounds, viewportRef]);

  const effectiveWindow = useMemo(() => {
    if (!active) {
      return { active: false, start: 0, end: messages.length, pinnedIndices: new Set<number>() };
    }
    const scrollState = scrollStateRef.current;
    const computed = computeMessageWindow({
      messages,
      enabled: true,
      scrollTop: bounds ? (scrollState?.scrollTop ?? null) : null,
      viewportHeight: bounds ? (scrollState?.viewportHeight ?? 0) : 0,
      headerOffset: scrollState?.headerOffset ?? 0,
      measuredHeights: measuredHeightsRef.current,
      anchorMessageId,
      pinnedIds: pinnedSet,
    });
    const activeBounds = boundsRef.current ?? bounds;
    if (activeBounds) {
      return {
        active: true,
        start: Math.min(activeBounds.start, messages.length),
        end: Math.min(activeBounds.end, messages.length),
        pinnedIndices: computed.pinnedIndices,
      };
    }
    return computed;
  }, [active, anchorMessageId, bounds, measureTick, messages, pinnedSet]);

  const isOutsideWindow = useCallback(
    (index: number): boolean => {
      if (!effectiveWindow.active) return false;
      if (index >= effectiveWindow.start && index < effectiveWindow.end) return false;
      return !effectiveWindow.pinnedIndices.has(index);
    },
    [effectiveWindow],
  );

  // Commit any newly height-locked rows after one animation frame so WebKit's
  // render tree already holds their explicit pixel height before children unmount.
  useEffect(() => {
    if (pendingLockIdsRef.current.size === 0) return;
    const frame = requestAnimationFrame(() => {
      if (pendingLockIdsRef.current.size === 0) return;
      for (const id of pendingLockIdsRef.current) {
        heightLockedIdsRef.current.add(id);
      }
      pendingLockIdsRef.current.clear();
      setMeasureTick((tick) => tick + 1);
    });
    return () => cancelAnimationFrame(frame);
  });

  const isDeferred = useCallback(
    (index: number): boolean => {
      const message = messages[index];
      if (!isOutsideWindow(index)) {
        if (message) {
          heightLockedIdsRef.current.delete(message.id);
          pendingLockIdsRef.current.delete(message.id);
        }
        return false;
      }
      if (!message) return true;
      // Rows that were never mounted yet can defer immediately on frame 0.
      if (!mountedIdsRef.current.has(message.id)) return true;
      // Already-mounted rows wait for ResizeObserver measurement first.
      if (!measuredHeightsRef.current.has(message.id)) {
        pendingCollapseRef.current = true;
        return false;
      }
      // Already-mounted measured rows lock their explicit height for one paint
      // before dropping their children so WebKit never clamps scrollTop.
      if (!heightLockedIdsRef.current.has(message.id)) {
        pendingLockIdsRef.current.add(message.id);
        return false;
      }
      return true;
    },
    [isOutsideWindow, messages],
  );

  const lockedHeight = useCallback(
    (index: number, message: Message): number | undefined => {
      if (!isOutsideWindow(index)) return undefined;
      if (!mountedIdsRef.current.has(message.id)) return undefined;
      return measuredHeightsRef.current.get(message.id);
    },
    [isOutsideWindow],
  );

  const deferredHeight = useCallback(
    (message: Message): number =>
      measuredHeightsRef.current.get(message.id) ?? estimateMessageRowHeight(message),
    [],
  );

  return {
    active: effectiveWindow.active,
    isDeferred,
    lockedHeight,
    deferredHeight,
    observeRow,
  };
}
