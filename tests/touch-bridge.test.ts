import assert from "node:assert/strict";
import test from "node:test";

import {
  applyTouchBridgeEvent,
  effectiveInputMode,
  getTouchBridgeState,
  isRecentDirectTouch,
  isRecentDirectTouchTimestamp,
  nextChannelTabForSwipe,
  reportDirectTouchInteraction,
  reportPointerInteraction,
  resetTouchBridgeForTest,
  resolveTouchGestureAction,
  subscribeDirectTouchEvents,
  subscribeTouchGestures,
  touchBridgeStatusSummary,
  type DirectTouchEventPayload,
  type TouchBridgeState,
  type TouchGestureEventPayload,
} from "../src/touch-bridge";
import { computePullToRefreshDistance, PULL_TO_REFRESH_ARM_PX } from "../src/hooks/useTouchPullToRefresh";

function stateFixture(extra: Partial<TouchBridgeState> = {}): TouchBridgeState {
  return {
    nativeAvailable: true,
    screenTouchCapable: true,
    screenBuiltin: true,
    screenName: "Built-in Retina Display",
    displayId: 1,
    inputMode: "pointer",
    activeTouchCount: 0,
    touchSwipeNavigationEnabled: true,
    streamMovesEnabled: false,
    ...extra,
  };
}

test("effectiveInputMode respects user compact preference over live touch state", () => {
  assert.equal(effectiveInputMode({ inputMode: "touch" }, "auto"), "touch");
  assert.equal(effectiveInputMode({ inputMode: "pointer" }, "auto"), "pointer");
  assert.equal(effectiveInputMode({ inputMode: "touch" }, "compact"), "pointer");
});

test("isRecentDirectTouchTimestamp tracks active fingers and post-touch window", () => {
  assert.equal(isRecentDirectTouchTimestamp(-Infinity, 0, 1_000), false);
  assert.equal(isRecentDirectTouchTimestamp(-Infinity, 1, 1_000), true);
  assert.equal(isRecentDirectTouchTimestamp(900, 0, 1_000, 320), true);
  assert.equal(isRecentDirectTouchTimestamp(500, 0, 1_000, 320), false);
});

test("touchBridgeStatusSummary summarizes native dual-screen states and web fallback", () => {
  assert.deepEqual(touchBridgeStatusSummary(stateFixture({ inputMode: "touch" })), {
    headline: "Built-in Retina Display · Touchscreen",
    detail: "Active input: Touch · Multi-finger gestures on",
  });
  assert.deepEqual(
    touchBridgeStatusSummary(stateFixture({
      screenName: "DELL P3225QE",
      screenBuiltin: false,
      screenTouchCapable: false,
      inputMode: "pointer",
      touchSwipeNavigationEnabled: false,
    })),
    {
      headline: "DELL P3225QE · Non-touch display",
      detail: "Active input: Pointer",
    },
  );
  assert.deepEqual(
    touchBridgeStatusSummary(stateFixture({ nativeAvailable: false, inputMode: "touch" })),
    {
      headline: "Touch input active (web)",
      detail: "Using browser pointer & touch detection.",
    },
  );
});

test("nextChannelTabForSwipe steps cleanly across channel tabs without wrapping", () => {
  const tabs = ["chat", "tasks", "github", "wiki"] as const;
  assert.equal(nextChannelTabForSwipe("chat", "left", tabs), "tasks");
  assert.equal(nextChannelTabForSwipe("tasks", "left", tabs), "github");
  assert.equal(nextChannelTabForSwipe("wiki", "left", tabs), null);
  assert.equal(nextChannelTabForSwipe("github", "right", tabs), "tasks");
  assert.equal(nextChannelTabForSwipe("chat", "right", tabs), null);
});

test("applyTouchBridgeEvent updates state, direct-touch recency, and dispatches gestures", () => {
  resetTouchBridgeForTest();
  const touches: DirectTouchEventPayload[] = [];
  const gestures: TouchGestureEventPayload[] = [];
  const unsubTouch = subscribeDirectTouchEvents((event) => touches.push(event));
  const unsubGesture = subscribeTouchGestures((event) => gestures.push(event));

  applyTouchBridgeEvent({ kind: "state", state: stateFixture() }, 100);
  assert.equal(getTouchBridgeState().screenName, "Built-in Retina Display");
  assert.equal(getTouchBridgeState().inputMode, "pointer");

  applyTouchBridgeEvent({
    kind: "direct_touch",
    phase: "began",
    activeTouchCount: 1,
    displayId: 1,
    points: [{ id: "a1", x: 120, y: 240, phase: "began", coalesced: false }],
    timestampMs: 200,
  }, 200);
  assert.equal(getTouchBridgeState().inputMode, "touch");
  assert.equal(getTouchBridgeState().activeTouchCount, 1);
  assert.equal(isRecentDirectTouch(250), true);
  assert.equal(touches.length, 1);

  applyTouchBridgeEvent({
    kind: "gesture",
    gesture: "two_finger_swipe",
    direction: "left",
  }, 260);
  applyTouchBridgeEvent({
    kind: "gesture",
    gesture: "three_finger_tap",
  }, 280);
  assert.deepEqual(gestures, [
    { gesture: "two_finger_swipe", direction: "left" },
    { gesture: "three_finger_tap" },
  ]);

  // Moving to non-touch external display resets inputMode to pointer.
  applyTouchBridgeEvent({
    kind: "state",
    state: stateFixture({
      displayId: 5,
      screenBuiltin: false,
      screenTouchCapable: false,
      screenName: "DELL P3225QE",
      inputMode: "pointer",
      activeTouchCount: 0,
    }),
  }, 400);
  assert.equal(getTouchBridgeState().screenTouchCapable, false);
  assert.equal(getTouchBridgeState().inputMode, "pointer");

  reportDirectTouchInteraction(1_000);
  assert.equal(getTouchBridgeState().inputMode, "touch");
  reportPointerInteraction();
  assert.equal(getTouchBridgeState().inputMode, "pointer");

  unsubTouch();
  unsubGesture();
  resetTouchBridgeForTest();
});

test("computePullToRefreshDistance damps pull smoothly and arms past threshold", () => {
  assert.equal(computePullToRefreshDistance(0), 0);
  assert.equal(computePullToRefreshDistance(-20), 0);
  const mid = computePullToRefreshDistance(30);
  const armed = computePullToRefreshDistance(80);
  const huge = computePullToRefreshDistance(400);
  assert.ok(mid > 0 && mid < PULL_TO_REFRESH_ARM_PX);
  assert.ok(armed >= PULL_TO_REFRESH_ARM_PX);
  assert.equal(huge, 76);
});

test("resolveTouchGestureAction routes workspace swipes, channel tabs, and three-finger tap Pinpoint", () => {
  // Channel view: 2-finger swipes cycle channel tabs; 3-finger down opens Needs you.
  assert.deepEqual(
    resolveTouchGestureAction({
      event: { gesture: "two_finger_swipe", direction: "left" },
      activeWorkspaceView: null,
      hasSecondaryBlocker: false,
      pinpointOpen: false,
      activeTab: "chat",
      isChannel: true,
    }),
    { action: "switch_channel_tab", tab: "tasks" },
  );
  assert.deepEqual(
    resolveTouchGestureAction({
      event: { gesture: "three_finger_swipe", direction: "down" },
      activeWorkspaceView: null,
      hasSecondaryBlocker: false,
      pinpointOpen: false,
      activeTab: "chat",
      isChannel: true,
    }),
    { action: "open_workspace", view: "needs" },
  );

  // Full-viewport workspace shell: 2-finger swipes switch Needs you <-> Activity <-> Saved <-> GitHub.
  assert.deepEqual(
    resolveTouchGestureAction({
      event: { gesture: "two_finger_swipe", direction: "left" },
      activeWorkspaceView: "needs",
      hasSecondaryBlocker: false,
      pinpointOpen: false,
      activeTab: "chat",
      isChannel: true,
    }),
    { action: "switch_workspace", view: "activity" },
  );
  assert.deepEqual(
    resolveTouchGestureAction({
      event: { gesture: "two_finger_swipe", direction: "right" },
      activeWorkspaceView: "github",
      hasSecondaryBlocker: false,
      pinpointOpen: false,
      activeTab: "chat",
      isChannel: true,
    }),
    { action: "switch_workspace", view: "saved" },
  );
  // 3-finger swipe up closes any active workspace view back to the channel.
  assert.deepEqual(
    resolveTouchGestureAction({
      event: { gesture: "three_finger_swipe", direction: "up" },
      activeWorkspaceView: "github",
      hasSecondaryBlocker: false,
      pinpointOpen: false,
      activeTab: "chat",
      isChannel: true,
    }),
    { action: "close_workspace", view: "github" },
  );

  // Secondary overlays suppress swipe gestures so background tabs never move.
  assert.equal(
    resolveTouchGestureAction({
      event: { gesture: "two_finger_swipe", direction: "left" },
      activeWorkspaceView: "needs",
      hasSecondaryBlocker: true,
      pinpointOpen: false,
      activeTab: "chat",
      isChannel: true,
    }),
    null,
  );

  // 3-finger tap launches Pinpoint from anywhere unless Pinpoint is already open.
  assert.deepEqual(
    resolveTouchGestureAction({
      event: { gesture: "three_finger_tap" },
      activeWorkspaceView: "github",
      hasSecondaryBlocker: false,
      pinpointOpen: false,
      activeTab: "chat",
      isChannel: true,
    }),
    { action: "open_pinpoint" },
  );
  assert.equal(
    resolveTouchGestureAction({
      event: { gesture: "three_finger_tap" },
      activeWorkspaceView: null,
      hasSecondaryBlocker: true,
      pinpointOpen: true,
      activeTab: "chat",
      isChannel: true,
    }),
    null,
  );
});
