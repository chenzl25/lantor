import assert from "node:assert/strict";
import test from "node:test";
import {
  computeMessageWindow,
  computeWindowAroundVisibleRange,
  estimateMessageRowHeight,
  shouldUpdateMessageWindow,
  type WindowableMessage,
} from "../src/message-window";

function makeMessages(count: number, overrides: Record<number, Partial<WindowableMessage>> = {}): WindowableMessage[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `msg-${index}`,
    body: `Message number ${index} with ordinary chat text.`,
    attachments: [],
    artifacts: [],
    is_task: false,
    sender_role: "agent",
    delivery_state: "complete",
    ...overrides[index],
  }));
}

test("windowing stays inactive at or below the threshold", () => {
  const messages = makeMessages(80);
  const win = computeMessageWindow({
    messages,
    enabled: true,
    scrollTop: 0,
    viewportHeight: 800,
    measuredHeights: new Map(),
  });
  assert.equal(win.active, false);
  assert.equal(win.start, 0);
  assert.equal(win.end, 80);
});

test("initial unmeasured render anchors at the bottom by default", () => {
  const messages = makeMessages(200);
  const win = computeMessageWindow({
    messages,
    enabled: true,
    scrollTop: null,
    viewportHeight: 0,
    measuredHeights: new Map(),
    minItems: 48,
  });
  assert.equal(win.active, true);
  assert.equal(win.start, 152);
  assert.equal(win.end, 200);
});

test("initial render centers around a requested anchor message", () => {
  const messages = makeMessages(200);
  const win = computeMessageWindow({
    messages,
    enabled: true,
    scrollTop: null,
    viewportHeight: 0,
    measuredHeights: new Map(),
    anchorMessageId: "msg-50",
    minItems: 48,
  });
  assert.equal(win.active, true);
  assert.equal(win.start, 26);
  assert.equal(win.end, 74);
  assert.ok(win.pinnedIndices.has(50));
});

test("scroll position computes viewport slice plus overscan using measured heights", () => {
  const messages = makeMessages(250);
  const measured = new Map<string, number>();
  for (const m of messages) measured.set(m.id, 100);

  // Scrolled to item 100 (10,000px), viewport 800px, overscan 1000px -> [90, 118]
  // expanded to at least 48 items centered on the visible range.
  const win = computeMessageWindow({
    messages,
    enabled: true,
    scrollTop: 10_000,
    viewportHeight: 800,
    measuredHeights: measured,
    overscanPx: 1000,
    minItems: 48,
  });
  assert.equal(win.active, true);
  assert.ok(win.start <= 90, `expected start <= 90, got ${win.start}`);
  assert.ok(win.end >= 118, `expected end >= 118, got ${win.end}`);
  assert.ok(win.end - win.start >= 48);
  assert.ok(win.start > 0 && win.end < 250, "far-offscreen head and tail are deferred");
});

test("pinned, streaming, and anchor rows are never deferred", () => {
  const messages = makeMessages(200, {
    5: { delivery_state: "streaming" },
  });
  const measured = new Map<string, number>(messages.map((m) => [m.id, 100]));
  const win = computeMessageWindow({
    messages,
    enabled: true,
    scrollTop: 18_000,
    viewportHeight: 800,
    measuredHeights: measured,
    anchorMessageId: "msg-12",
    pinnedIds: new Set(["msg-42"]),
  });
  assert.equal(win.active, true);
  assert.ok(win.pinnedIndices.has(5), "streaming row pinned");
  assert.ok(win.pinnedIndices.has(12), "anchor row pinned");
  assert.ok(win.pinnedIndices.has(42), "explicitly pinned row kept");
});

test("hysteresis suppresses churn on tiny window shifts but updates on boundary hits", () => {
  assert.equal(shouldUpdateMessageWindow({ start: 50, end: 100 }, { start: 52, end: 102 }, 200), false);
  assert.equal(shouldUpdateMessageWindow({ start: 50, end: 100 }, { start: 44, end: 94 }, 200), true);
  assert.equal(shouldUpdateMessageWindow({ start: 2, end: 52 }, { start: 0, end: 50 }, 200), true);
  assert.equal(shouldUpdateMessageWindow({ start: 148, end: 198 }, { start: 150, end: 200 }, 200), true);
});

test("height estimator scales reasonably with body length and attachments", () => {
  const shortRow = estimateMessageRowHeight(makeMessages(1)[0]);
  const longRow = estimateMessageRowHeight(
    makeMessages(1, { 0: { body: "line\n".repeat(30), attachments: [{} as never] } })[0],
  );
  assert.ok(shortRow >= 64 && shortRow <= 140);
  assert.ok(longRow > shortRow + 200);
});

test("computeWindowAroundVisibleRange centers overscan around DOM-observed rows regardless of unmeasured heights above", () => {
  const messages = makeMessages(240, { 10: { delivery_state: "streaming" } });
  const measured = new Map<string, number>();
  for (let i = 200; i < 240; i += 1) measured.set(messages[i].id, 120);

  const win = computeWindowAroundVisibleRange({
    messages,
    visibleStart: 232,
    visibleEnd: 239,
    measuredHeights: measured,
    overscanPx: 1200,
    minItems: 48,
    pinnedIds: new Set(["msg-4"]),
  });
  assert.equal(win.active, true);
  assert.equal(win.end, 240);
  assert.equal(win.start, 192);
  assert.ok(win.pinnedIndices.has(4));
  assert.ok(win.pinnedIndices.has(10));
});
