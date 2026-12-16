export type NavTabSlot = {
  left: number;
  width: number;
};

/** Horizontal movement before a touch becomes a tab-bar scrub drag. */
export const NAV_SCRUB_DRAG_PX = 8;
/** Press-and-hold duration that lifts the Liquid Glass droplet ready to slide. */
export const NAV_SCRUB_HOLD_MS = 180;
/** Base scale of the lifted Liquid Glass droplet while scrubbing. */
export const NAV_DROPLET_BASE_SCALE_X = 1.06;
export const NAV_DROPLET_BASE_SCALE_Y = 1.09;

const MAX_OVERSCROLL_PX = 10;
const OVERSCROLL_DECAY_PX = 28;

/** Clamps a droplet X offset to the bar's first..last tab slots with soft iOS rubber-banding past the edges. */
export function clampWithRubberBand(rawX: number, minX: number, maxX: number): number {
  if (rawX < minX) {
    const overshoot = minX - rawX;
    return minX - MAX_OVERSCROLL_PX * (1 - Math.exp(-overshoot / OVERSCROLL_DECAY_PX));
  }
  if (rawX > maxX) {
    const overshoot = rawX - maxX;
    return maxX + MAX_OVERSCROLL_PX * (1 - Math.exp(-overshoot / OVERSCROLL_DECAY_PX));
  }
  return rawX;
}

/** Returns the index of the tab slot whose center is closest to pointerX (relative to the nav bar's left edge). */
export function indexForPointerX(pointerX: number, slots: ReadonlyArray<NavTabSlot>): number {
  if (slots.length === 0) return -1;
  let bestIndex = 0;
  let bestDistance = Infinity;
  for (let i = 0; i < slots.length; i += 1) {
    const center = slots[i].left + slots[i].width / 2;
    const distance = Math.abs(pointerX - center);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestIndex = i;
    }
  }
  return bestIndex;
}

/** Computes the droplet's horizontal position centered under pointerX, rubber-banded to the slot bounds. */
export function dropletOffsetForPointerX(pointerX: number, slots: ReadonlyArray<NavTabSlot>): number {
  if (slots.length === 0) return 0;
  const first = slots[0];
  const last = slots[slots.length - 1];
  const rawX = pointerX - first.width / 2;
  return clampWithRubberBand(rawX, first.left, last.left);
}

/**
 * Computes the droplet's horizontal offset and smoothly interpolated width for
 * variable-width segmented bars (such as desktop WorkspaceSwitcher or channel tabs).
 */
export function dropletFrameForPointerX(
  pointerX: number,
  slots: ReadonlyArray<NavTabSlot>,
): { left: number; width: number } {
  if (slots.length === 0) return { left: 0, width: 0 };
  if (slots.length === 1) {
    const only = slots[0];
    return {
      left: clampWithRubberBand(pointerX - only.width / 2, only.left, only.left),
      width: only.width,
    };
  }
  const first = slots[0];
  const last = slots[slots.length - 1];
  const firstCenter = first.left + first.width / 2;
  const lastCenter = last.left + last.width / 2;

  let width = first.width;
  if (pointerX <= firstCenter) {
    width = first.width;
  } else if (pointerX >= lastCenter) {
    width = last.width;
  } else {
    for (let i = 0; i < slots.length - 1; i += 1) {
      const curr = slots[i];
      const next = slots[i + 1];
      const currCenter = curr.left + curr.width / 2;
      const nextCenter = next.left + next.width / 2;
      if (pointerX >= currCenter && pointerX <= nextCenter) {
        const span = Math.max(1, nextCenter - currCenter);
        const t = (pointerX - currCenter) / span;
        width = curr.width + (next.width - curr.width) * t;
        break;
      }
    }
  }

  const minLeft = first.left;
  const maxLeft = Math.max(minLeft, last.left + last.width - width);
  const rawLeft = pointerX - width / 2;
  return {
    left: clampWithRubberBand(rawLeft, minLeft, maxLeft),
    width: Number(width.toFixed(2)),
  };
}

/** Volume-preserving liquid stretch along the drag axis proportional to horizontal pointer speed (px/ms). */
export function liquidStretchForVelocity(vxPxPerMs: number): { scaleX: number; scaleY: number } {
  const speed = Math.min(1.6, Math.abs(Number.isFinite(vxPxPerMs) ? vxPxPerMs : 0));
  const stretch = Math.max(0, speed - 0.12) * 0.075;
  const clamped = Math.min(0.11, stretch);
  return {
    scaleX: Number((NAV_DROPLET_BASE_SCALE_X + clamped).toFixed(4)),
    scaleY: Number((NAV_DROPLET_BASE_SCALE_Y - clamped * 0.48).toFixed(4)),
  };
}
