import test from "node:test";
import assert from "node:assert/strict";
import {
  NAV_DROPLET_BASE_SCALE_X,
  NAV_DROPLET_BASE_SCALE_Y,
  clampWithRubberBand,
  dropletFrameForPointerX,
  dropletOffsetForPointerX,
  indexForPointerX,
  liquidStretchForVelocity,
  type NavTabSlot,
} from "../src/mobile-nav-scrub.ts";

const fiveSlots: NavTabSlot[] = [
  { left: 6, width: 66 },
  { left: 74, width: 66 },
  { left: 142, width: 66 },
  { left: 210, width: 66 },
  { left: 278, width: 66 },
];

test("indexForPointerX picks the nearest tab center and clamps out-of-bounds pointers", () => {
  assert.equal(indexForPointerX(-40, fiveSlots), 0);
  assert.equal(indexForPointerX(39, fiveSlots), 0);
  assert.equal(indexForPointerX(107, fiveSlots), 1);
  assert.equal(indexForPointerX(175, fiveSlots), 2);
  assert.equal(indexForPointerX(243, fiveSlots), 3);
  assert.equal(indexForPointerX(311, fiveSlots), 4);
  assert.equal(indexForPointerX(500, fiveSlots), 4);
  assert.equal(indexForPointerX(100, []), -1);
});

test("clampWithRubberBand tracks 1:1 inside bounds and asymptotically damps overscroll", () => {
  assert.equal(clampWithRubberBand(100, 6, 278), 100);
  const leftEdge = clampWithRubberBand(-20, 6, 278);
  assert.ok(leftEdge < 6 && leftEdge > 6 - 10, `left overscroll damped: ${leftEdge}`);
  const farLeft = clampWithRubberBand(-500, 6, 278);
  assert.ok(farLeft < leftEdge && farLeft >= 6 - 10, `far left stays bounded: ${farLeft}`);
  const rightEdge = clampWithRubberBand(320, 6, 278);
  assert.ok(rightEdge > 278 && rightEdge < 278 + 10, `right overscroll damped: ${rightEdge}`);
});

test("dropletOffsetForPointerX centers the droplet under the thumb within slot bounds", () => {
  // Center of slot 2 is 142 + 33 = 175 -> offset should be 142
  assert.equal(dropletOffsetForPointerX(175, fiveSlots), 142);
  assert.equal(dropletOffsetForPointerX(39, fiveSlots), 6);
  assert.equal(dropletOffsetForPointerX(311, fiveSlots), 278);
});

test("liquidStretchForVelocity returns resting lifted droplet at rest and stretches along drag axis at speed", () => {
  assert.deepEqual(liquidStretchForVelocity(0), {
    scaleX: NAV_DROPLET_BASE_SCALE_X,
    scaleY: NAV_DROPLET_BASE_SCALE_Y,
  });
  const fast = liquidStretchForVelocity(1.2);
  assert.ok(fast.scaleX > NAV_DROPLET_BASE_SCALE_X && fast.scaleX <= NAV_DROPLET_BASE_SCALE_X + 0.11);
  assert.ok(fast.scaleY < NAV_DROPLET_BASE_SCALE_Y && fast.scaleY >= 1.0);
  // Symmetric for left and right swipes.
  assert.deepEqual(liquidStretchForVelocity(-1.2), fast);
});

test("dropletFrameForPointerX smoothly interpolates width across variable-width workspace tabs", () => {
  const variableSlots: NavTabSlot[] = [
    { left: 4, width: 120 },  // center 64
    { left: 126, width: 84 }, // center 168
    { left: 212, width: 72 }, // center 248
    { left: 286, width: 100 }, // center 336
  ];
  // Centered on first and last slots matches slot geometry exactly.
  assert.deepEqual(dropletFrameForPointerX(64, variableSlots), { left: 4, width: 120 });
  assert.deepEqual(dropletFrameForPointerX(336, variableSlots), { left: 286, width: 100 });

  // Halfway between slot 0 (w=120, c=64) and slot 1 (w=84, c=168) -> width = 102, left = 116 - 51 = 65.
  assert.deepEqual(dropletFrameForPointerX(116, variableSlots), { left: 65, width: 102 });

  // Overscrolling past left/right bounds damps within 10px rubber-band limit.
  const overscrollLeft = dropletFrameForPointerX(-100, variableSlots);
  assert.equal(overscrollLeft.width, 120);
  assert.ok(overscrollLeft.left < 4 && overscrollLeft.left >= 4 - 10);
  const overscrollRight = dropletFrameForPointerX(600, variableSlots);
  assert.equal(overscrollRight.width, 100);
  assert.ok(overscrollRight.left > 286 && overscrollRight.left <= 286 + 10);
});
