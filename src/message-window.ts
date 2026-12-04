import type { Message } from "./types";

export const MESSAGE_WINDOW_THRESHOLD = 80;
export const MESSAGE_WINDOW_OVERSCAN_PX = 1400;
export const MESSAGE_WINDOW_MIN_ITEMS = 48;

export type WindowableMessage = Pick<
  Message,
  "id" | "body" | "attachments" | "artifacts" | "is_task" | "sender_role" | "delivery_state"
>;

export type MessageWindowResult = {
  active: boolean;
  start: number;
  end: number;
  pinnedIndices: Set<number>;
};

/**
 * Deterministic fallback height estimate for messages that have never been
 * measured yet. Once a row mounts, ResizeObserver caches its exact pixel box.
 */
export function estimateMessageRowHeight(message: WindowableMessage): number {
  if (message.sender_role === "system") return 56;
  const body = message.body ?? "";
  const newlineCount = body ? body.split("\n").length - 1 : 0;
  const wrappedLines = Math.max(1, Math.ceil(body.length / 76) + newlineCount);
  const textHeight = Math.min(340, wrappedLines * 22);
  const attachmentHeight = (message.attachments?.length ?? 0) > 0 ? 180 : 0;
  const artifactHeight = (message.artifacts?.length ?? 0) > 0 ? 72 : 0;
  const taskHeight = message.is_task ? 28 : 0;
  return Math.max(64, Math.min(540, 48 + textHeight + attachmentHeight + artifactHeight + taskHeight));
}

export type ComputeMessageWindowOptions = {
  messages: readonly WindowableMessage[];
  enabled: boolean;
  scrollTop: number | null;
  viewportHeight: number;
  headerOffset?: number;
  measuredHeights: ReadonlyMap<string, number>;
  anchorMessageId?: string | null;
  pinnedIds?: ReadonlySet<string>;
  threshold?: number;
  overscanPx?: number;
  minItems?: number;
};

export function computeMessageWindow({
  messages,
  enabled,
  scrollTop,
  viewportHeight,
  headerOffset = 0,
  measuredHeights,
  anchorMessageId = null,
  pinnedIds,
  threshold = MESSAGE_WINDOW_THRESHOLD,
  overscanPx = MESSAGE_WINDOW_OVERSCAN_PX,
  minItems = MESSAGE_WINDOW_MIN_ITEMS,
}: ComputeMessageWindowOptions): MessageWindowResult {
  const count = messages.length;
  const pinnedIndices = new Set<number>();

  if (!enabled || count <= threshold) {
    return { active: false, start: 0, end: count, pinnedIndices };
  }

  let anchorIndex = -1;
  for (let i = 0; i < count; i += 1) {
    const message = messages[i];
    if (anchorMessageId && message.id === anchorMessageId) {
      anchorIndex = i;
      pinnedIndices.add(i);
    }
    if (message.delivery_state === "streaming" || pinnedIds?.has(message.id)) {
      pinnedIndices.add(i);
    }
  }

  const effectiveMin = Math.min(count, Math.max(1, minItems));

  // Before the scroll viewport has reported a position, anchor around the
  // target message (jump / unread divider) or the newest messages at the bottom.
  if (scrollTop === null || viewportHeight <= 0) {
    if (anchorIndex >= 0) {
      const halfBefore = Math.floor(effectiveMin / 2);
      const start = Math.max(0, Math.min(count - effectiveMin, anchorIndex - halfBefore));
      return { active: true, start, end: Math.min(count, start + effectiveMin), pinnedIndices };
    }
    return { active: true, start: Math.max(0, count - effectiveMin), end: count, pinnedIndices };
  }

  const viewTop = Math.max(0, scrollTop - headerOffset);
  const viewBottom = viewTop + viewportHeight;
  const minTop = Math.max(0, viewTop - overscanPx);
  const maxBottom = viewBottom + overscanPx;

  let offset = 0;
  let start = count;
  let end = count;
  let visibleMidIndex = count - 1;
  let foundMid = false;
  const viewMid = (viewTop + viewBottom) / 2;

  for (let i = 0; i < count; i += 1) {
    const message = messages[i];
    const height = measuredHeights.get(message.id) ?? estimateMessageRowHeight(message);
    const nextOffset = offset + height;

    if (!foundMid && nextOffset >= viewMid) {
      visibleMidIndex = i;
      foundMid = true;
    }
    if (start === count && nextOffset >= minTop) {
      start = i;
    }
    if (offset > maxBottom) {
      end = i;
      break;
    }
    offset = nextOffset;
  }

  if (start === count) {
    start = Math.max(0, count - effectiveMin);
    end = count;
  }

  if (end - start < effectiveMin) {
    const needed = effectiveMin - (end - start);
    const expandBefore = Math.floor(needed / 2);
    start = Math.max(0, start - expandBefore);
    end = Math.min(count, start + effectiveMin);
    if (end - start < effectiveMin) {
      start = Math.max(0, end - effectiveMin);
    }
  }

  // Ensure the visible midpoint always stays well inside the window even if
  // scrollTop jumped past stale estimated heights.
  if (visibleMidIndex < start || visibleMidIndex >= end) {
    const half = Math.floor(effectiveMin / 2);
    start = Math.max(0, Math.min(count - effectiveMin, visibleMidIndex - half));
    end = Math.min(count, start + effectiveMin);
  }

  return { active: true, start, end, pinnedIndices };
}

export type ComputeWindowAroundVisibleRangeOptions = {
  messages: readonly WindowableMessage[];
  visibleStart: number;
  visibleEnd: number;
  measuredHeights: ReadonlyMap<string, number>;
  anchorMessageId?: string | null;
  pinnedIds?: ReadonlySet<string>;
  threshold?: number;
  overscanPx?: number;
  minItems?: number;
};

/**
 * Computes window bounds around an exact DOM-observed visible index range
 * `[visibleStart, visibleEnd]`, avoiding cumulative height-estimate drift when
 * many unmeasured rows sit above the viewport.
 */
export function computeWindowAroundVisibleRange({
  messages,
  visibleStart,
  visibleEnd,
  measuredHeights,
  anchorMessageId = null,
  pinnedIds,
  threshold = MESSAGE_WINDOW_THRESHOLD,
  overscanPx = MESSAGE_WINDOW_OVERSCAN_PX,
  minItems = MESSAGE_WINDOW_MIN_ITEMS,
}: ComputeWindowAroundVisibleRangeOptions): MessageWindowResult {
  const count = messages.length;
  const pinnedIndices = new Set<number>();

  if (count <= threshold) {
    return { active: false, start: 0, end: count, pinnedIndices };
  }

  for (let i = 0; i < count; i += 1) {
    const message = messages[i];
    if ((anchorMessageId && message.id === anchorMessageId)
      || message.delivery_state === "streaming"
      || pinnedIds?.has(message.id)) {
      pinnedIndices.add(i);
    }
  }

  const clampedStart = Math.max(0, Math.min(count - 1, visibleStart));
  const clampedEnd = Math.max(clampedStart, Math.min(count - 1, visibleEnd));

  let start = clampedStart;
  let beforePx = 0;
  while (start > 0 && beforePx < overscanPx) {
    start -= 1;
    const message = messages[start];
    beforePx += measuredHeights.get(message.id) ?? estimateMessageRowHeight(message);
  }

  let end = clampedEnd + 1;
  let afterPx = 0;
  while (end < count && afterPx < overscanPx) {
    const message = messages[end];
    afterPx += measuredHeights.get(message.id) ?? estimateMessageRowHeight(message);
    end += 1;
  }

  const effectiveMin = Math.min(count, Math.max(1, minItems));
  if (end - start < effectiveMin) {
    const needed = effectiveMin - (end - start);
    const expandBefore = Math.floor(needed / 2);
    start = Math.max(0, start - expandBefore);
    end = Math.min(count, start + effectiveMin);
    if (end - start < effectiveMin) {
      start = Math.max(0, end - effectiveMin);
    }
  }

  return { active: true, start, end, pinnedIndices };
}

/**
 * Hysteresis check so small scrolls within the overscan runway do not force
 * unnecessary React re-renders.
 */
export function shouldUpdateMessageWindow(
  prev: { start: number; end: number } | null,
  next: { start: number; end: number },
  totalCount: number,
  hysteresisItems = 6,
): boolean {
  if (!prev) return true;
  if (prev.start === next.start && prev.end === next.end) return false;
  if ((next.start === 0 && prev.start !== 0) || (next.end === totalCount && prev.end !== totalCount)) {
    return true;
  }
  return Math.abs(next.start - prev.start) >= hysteresisItems
    || Math.abs(next.end - prev.end) >= hysteresisItems;
}
