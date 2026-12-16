// Unified macOS 27 native touch bridge + cross-platform adaptive input-mode store.
//
// In the Tauri macOS desktop app, receives 0ms direct-touch events, dual-screen
// touch capability changes (`NSScreen.touchCapabilities` + `CGDisplayIsBuiltin`),
// high-frequency coalesced touch points (on demand), and native multi-finger
// gestures from `src-tauri/src/macos_touch.rs`.
//
// In browsers (and on non-macOS shells), seamlessly falls back to Pointer Events
// and the macOS 27 delayed-`mousedown` probe so desktop touch and mobile Safari
// share the exact same `data-input-mode` / `data-touch-screen` contract.
import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";
import { useSyncExternalStore } from "react";

import { isTauriRuntime } from "./apiClient";
import { isDelayedDirectTouchMouseDown } from "./triage-deck";

export type TouchInputMode = "pointer" | "touch";
export type AdaptiveTouchMode = "auto" | "compact";
export type DirectTouchPhase = "began" | "moved" | "stationary" | "ended" | "cancelled";

export type DirectTouchPoint = {
  id: string;
  x: number;
  y: number;
  phase: DirectTouchPhase;
  coalesced: boolean;
};

export type TouchBridgeState = {
  nativeAvailable: boolean;
  screenTouchCapable: boolean;
  screenBuiltin: boolean;
  screenName: string;
  displayId: number;
  inputMode: TouchInputMode;
  activeTouchCount: number;
  touchSwipeNavigationEnabled: boolean;
  streamMovesEnabled: boolean;
};

export type DirectTouchEventPayload = {
  phase: DirectTouchPhase;
  activeTouchCount: number;
  displayId: number;
  points: DirectTouchPoint[];
  timestampMs: number;
};

export type TouchSwipeDirection = "left" | "right" | "up" | "down";

export type TouchGestureEventPayload =
  | {
      gesture: "two_finger_swipe" | "three_finger_swipe";
      direction: TouchSwipeDirection;
    }
  | {
      gesture: "three_finger_tap";
    };

export type TouchWorkspaceView = "needs" | "activity" | "saved" | "github";
export type TouchChannelTab = "chat" | "tasks" | "github" | "wiki";

export const WORKSPACE_SWIPE_ORDER: readonly TouchWorkspaceView[] = ["needs", "activity", "saved", "github"];
export const CHANNEL_TAB_SWIPE_ORDER: readonly TouchChannelTab[] = ["chat", "tasks", "github", "wiki"];

export type TouchGestureAction =
  | { action: "open_pinpoint" }
  | { action: "open_workspace"; view: TouchWorkspaceView }
  | { action: "close_workspace"; view: TouchWorkspaceView }
  | { action: "switch_workspace"; view: TouchWorkspaceView }
  | { action: "switch_channel_tab"; tab: TouchChannelTab };

export type TouchBridgeEvent =
  | { kind: "state"; state: TouchBridgeState }
  | ({ kind: "direct_touch" } & DirectTouchEventPayload)
  | ({ kind: "gesture" } & TouchGestureEventPayload);

export const ADAPTIVE_TOUCH_MODE_STORAGE_KEY = "lantor.adaptiveTouchMode";
const TOUCH_BRIDGE_EVENT_NAME = "lantor://touch-bridge";
const RECENT_DIRECT_TOUCH_WINDOW_MS = 320;
const WEB_MOUSE_MOVE_RESET_PX = 8;

const DEFAULT_STATE: TouchBridgeState = {
  nativeAvailable: false,
  screenTouchCapable: false,
  screenBuiltin: false,
  screenName: "",
  displayId: 0,
  inputMode: "pointer",
  activeTouchCount: 0,
  touchSwipeNavigationEnabled: true,
  streamMovesEnabled: false,
};

let currentState: TouchBridgeState = DEFAULT_STATE;
let adaptiveTouchMode: AdaptiveTouchMode = loadStoredAdaptiveTouchMode();
let lastDirectTouchPerfMs = -Infinity;
let initialized = false;
let streamRequestCount = 0;

const stateListeners = new Set<() => void>();
const preferenceListeners = new Set<() => void>();
const directTouchListeners = new Set<(event: DirectTouchEventPayload) => void>();
const gestureListeners = new Set<(event: TouchGestureEventPayload) => void>();

export function effectiveInputMode(
  state: Pick<TouchBridgeState, "inputMode">,
  preference: AdaptiveTouchMode,
): TouchInputMode {
  return preference === "auto" && state.inputMode === "touch" ? "touch" : "pointer";
}

export function isRecentDirectTouchTimestamp(
  lastDirectTouchAtMs: number,
  activeTouchCount: number,
  nowMs: number,
  windowMs = RECENT_DIRECT_TOUCH_WINDOW_MS,
): boolean {
  if (activeTouchCount > 0) return true;
  if (!Number.isFinite(lastDirectTouchAtMs)) return false;
  return nowMs - lastDirectTouchAtMs >= 0 && nowMs - lastDirectTouchAtMs <= windowMs;
}

export function touchBridgeStatusSummary(state: TouchBridgeState): {
  headline: string;
  detail: string;
} {
  if (!state.nativeAvailable) {
    return {
      headline: state.inputMode === "touch" ? "Touch input active (web)" : "Pointer input active (web)",
      detail: "Using browser pointer & touch detection.",
    };
  }
  const screen = state.screenName || (state.screenBuiltin ? "Built-in Display" : "External Display");
  const capability = state.screenTouchCapable ? "Touchscreen" : "Non-touch display";
  const mode = state.inputMode === "touch" ? "Touch" : "Pointer";
  return {
    headline: `${screen} · ${capability}`,
    detail: `Active input: ${mode}${state.touchSwipeNavigationEnabled ? " · Multi-finger gestures on" : ""}`,
  };
}

export function nextChannelTabForSwipe<T extends string>(
  currentTab: T,
  direction: "left" | "right",
  tabs: readonly T[],
): T | null {
  const index = tabs.indexOf(currentTab);
  if (index < 0 || tabs.length < 2) return null;
  // Swiping left advances to the next tab; swiping right returns to the previous tab.
  const nextIndex = direction === "left" ? index + 1 : index - 1;
  if (nextIndex < 0 || nextIndex >= tabs.length) return null;
  return tabs[nextIndex];
}

export function resolveTouchGestureAction(params: {
  event: TouchGestureEventPayload;
  activeWorkspaceView: TouchWorkspaceView | null;
  hasSecondaryBlocker: boolean;
  pinpointOpen: boolean;
  activeTab: TouchChannelTab;
  isChannel: boolean;
}): TouchGestureAction | null {
  const { event, activeWorkspaceView, hasSecondaryBlocker, pinpointOpen, activeTab, isChannel } = params;
  if (event.gesture === "three_finger_tap") {
    return pinpointOpen ? null : { action: "open_pinpoint" };
  }
  if (hasSecondaryBlocker) return null;
  if (event.gesture === "three_finger_swipe") {
    if (event.direction === "down" && !activeWorkspaceView) {
      return { action: "open_workspace", view: "needs" };
    }
    if (event.direction === "up" && activeWorkspaceView) {
      return { action: "close_workspace", view: activeWorkspaceView };
    }
    return null;
  }
  if (event.gesture === "two_finger_swipe" && (event.direction === "left" || event.direction === "right")) {
    if (activeWorkspaceView) {
      const next = nextChannelTabForSwipe(activeWorkspaceView, event.direction, WORKSPACE_SWIPE_ORDER);
      return next ? { action: "switch_workspace", view: next } : null;
    }
    if (isChannel) {
      const next = nextChannelTabForSwipe(activeTab, event.direction, CHANNEL_TAB_SWIPE_ORDER);
      return next ? { action: "switch_channel_tab", tab: next } : null;
    }
  }
  return null;
}

function loadStoredAdaptiveTouchMode(): AdaptiveTouchMode {
  if (typeof window === "undefined") return "auto";
  try {
    return window.localStorage.getItem(ADAPTIVE_TOUCH_MODE_STORAGE_KEY) === "compact"
      ? "compact"
      : "auto";
  } catch {
    return "auto";
  }
}

function syncDocumentAttributes() {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.inputMode = effectiveInputMode(currentState, adaptiveTouchMode);
  root.dataset.touchScreen = currentState.screenTouchCapable ? "true" : "false";
}

function emitStateChange() {
  syncDocumentAttributes();
  stateListeners.forEach((listener) => listener());
}

function emitPreferenceChange() {
  syncDocumentAttributes();
  preferenceListeners.forEach((listener) => listener());
}

function statesEqual(left: TouchBridgeState, right: TouchBridgeState): boolean {
  return left.nativeAvailable === right.nativeAvailable
    && left.screenTouchCapable === right.screenTouchCapable
    && left.screenBuiltin === right.screenBuiltin
    && left.screenName === right.screenName
    && left.displayId === right.displayId
    && left.inputMode === right.inputMode
    && left.activeTouchCount === right.activeTouchCount
    && left.touchSwipeNavigationEnabled === right.touchSwipeNavigationEnabled
    && left.streamMovesEnabled === right.streamMovesEnabled;
}

function applyState(next: TouchBridgeState) {
  if (statesEqual(currentState, next)) return;
  currentState = next;
  emitStateChange();
}

export function applyTouchBridgeEvent(event: TouchBridgeEvent, nowMs = performance.now()) {
  if (event.kind === "state") {
    if (event.state.inputMode === "touch" || event.state.activeTouchCount > 0) {
      lastDirectTouchPerfMs = nowMs;
    }
    applyState(event.state);
    return;
  }
  if (event.kind === "direct_touch") {
    lastDirectTouchPerfMs = nowMs;
    if (currentState.inputMode !== "touch" || currentState.activeTouchCount !== event.activeTouchCount) {
      applyState({
        ...currentState,
        inputMode: "touch",
        activeTouchCount: event.activeTouchCount,
        screenTouchCapable: currentState.screenTouchCapable || event.displayId === currentState.displayId,
      });
    }
    const payload: DirectTouchEventPayload = {
      phase: event.phase,
      activeTouchCount: event.activeTouchCount,
      displayId: event.displayId,
      points: event.points,
      timestampMs: event.timestampMs,
    };
    directTouchListeners.forEach((listener) => listener(payload));
    return;
  }
  if (event.kind === "gesture") {
    lastDirectTouchPerfMs = nowMs;
    const payload: TouchGestureEventPayload = event.gesture === "three_finger_tap"
      ? { gesture: "three_finger_tap" }
      : { gesture: event.gesture, direction: event.direction };
    gestureListeners.forEach((listener) => listener(payload));
  }
}

export function reportDirectTouchInteraction(nowMs = performance.now()) {
  lastDirectTouchPerfMs = nowMs;
  if (currentState.inputMode === "touch") return;
  applyState({
    ...currentState,
    inputMode: "touch",
    screenTouchCapable: true,
  });
}

export function reportPointerInteraction() {
  if (currentState.inputMode === "pointer" && currentState.activeTouchCount === 0) return;
  applyState({
    ...currentState,
    inputMode: "pointer",
    activeTouchCount: 0,
  });
}

export function isRecentDirectTouch(nowMs = performance.now()): boolean {
  return isRecentDirectTouchTimestamp(lastDirectTouchPerfMs, currentState.activeTouchCount, nowMs);
}

export function getTouchBridgeState(): TouchBridgeState {
  return currentState;
}

export function subscribeTouchBridgeState(listener: () => void) {
  stateListeners.add(listener);
  return () => {
    stateListeners.delete(listener);
  };
}

export function useTouchBridgeState(): TouchBridgeState {
  return useSyncExternalStore(subscribeTouchBridgeState, getTouchBridgeState, getTouchBridgeState);
}

export function getAdaptiveTouchMode(): AdaptiveTouchMode {
  return adaptiveTouchMode;
}

export function setAdaptiveTouchMode(next: AdaptiveTouchMode) {
  if (adaptiveTouchMode === next) return;
  adaptiveTouchMode = next;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(ADAPTIVE_TOUCH_MODE_STORAGE_KEY, next);
    } catch {
      // Ignore storage quota / privacy mode errors.
    }
  }
  emitPreferenceChange();
}

export function subscribeAdaptiveTouchMode(listener: () => void) {
  preferenceListeners.add(listener);
  return () => {
    preferenceListeners.delete(listener);
  };
}

export function useAdaptiveTouchMode(): AdaptiveTouchMode {
  return useSyncExternalStore(subscribeAdaptiveTouchMode, getAdaptiveTouchMode, getAdaptiveTouchMode);
}

export function subscribeDirectTouchEvents(listener: (event: DirectTouchEventPayload) => void) {
  directTouchListeners.add(listener);
  return () => {
    directTouchListeners.delete(listener);
  };
}

export function subscribeTouchGestures(listener: (event: TouchGestureEventPayload) => void) {
  gestureListeners.add(listener);
  return () => {
    gestureListeners.delete(listener);
  };
}

/**
 * Acquires high-frequency coalesced direct-touch move streaming from the native
 * macOS 27 bridge (used by drawing / Pinpoint UI overlays). Returns a release
 * callback that disables streaming once all callers have released.
 */
export function acquireDirectTouchStream(): () => void {
  streamRequestCount += 1;
  if (streamRequestCount === 1 && isTauriRuntime()) {
    void tauriInvoke<TouchBridgeState>("set_direct_touch_stream", { enabled: true })
      .then((state) => applyState(state))
      .catch(() => {});
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    streamRequestCount = Math.max(0, streamRequestCount - 1);
    if (streamRequestCount === 0 && isTauriRuntime()) {
      void tauriInvoke<TouchBridgeState>("set_direct_touch_stream", { enabled: false })
        .then((state) => applyState(state))
        .catch(() => {});
    }
  };
}

/**
 * Starts the native Tauri touch bridge (when available) and installs the web
 * pointer/touch fallback listeners. Safe to call multiple times.
 */
export function initTouchBridge(): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }
  if (initialized) {
    syncDocumentAttributes();
    return () => {};
  }
  initialized = true;

  const isCoarsePrimary = Boolean(
    window.matchMedia?.("(hover: none), (pointer: coarse)").matches,
  );
  if (isCoarsePrimary && !currentState.nativeAvailable) {
    currentState = {
      ...currentState,
      screenTouchCapable: true,
      inputMode: "touch",
    };
  }
  syncDocumentAttributes();

  let unlistenTauri: (() => void) | null = null;
  let disposed = false;

  if (isTauriRuntime()) {
    void tauriInvoke<TouchBridgeState>("get_touch_bridge_state")
      .then((state) => {
        if (!disposed && state) applyState(state);
      })
      .catch(() => {});

    void tauriListen<TouchBridgeEvent>(TOUCH_BRIDGE_EVENT_NAME, (event) => {
      if (!disposed && event.payload) {
        applyTouchBridgeEvent(event.payload);
      }
    }).then((unlisten) => {
      if (disposed) unlisten();
      else unlistenTauri = unlisten;
    }).catch(() => {});
  }

  let mouseProbeDownAt: number | null = null;
  let pointerOrigin: { x: number; y: number } | null = null;

  function onPointerDown(event: PointerEvent) {
    pointerOrigin = null;
    if (event.pointerType === "touch" || event.pointerType === "pen") {
      mouseProbeDownAt = null;
      reportDirectTouchInteraction();
      return;
    }
    // Keep the macOS 27 delayed-mousedown / pre-mousedown-move probe active even
    // when the native Tauri bridge is present so any touch synthesized by WKWebView
    // still flips into touch mode reliably.
    if (event.pointerType === "mouse" && event.button === 0) {
      mouseProbeDownAt = performance.now();
    }
  }

  function onPointerMove(event: PointerEvent) {
    if (mouseProbeDownAt === null || event.pointerType !== "mouse") return;
    if ((event.buttons & 1) === 0) {
      mouseProbeDownAt = null;
      return;
    }
    // Real mouse/trackpad presses always fire `mousedown` synchronously before
    // `pointermove`; movement arriving first is macOS 27 direct-touch synthesis.
    mouseProbeDownAt = null;
    reportDirectTouchInteraction();
  }

  function onMouseDown() {
    if (mouseProbeDownAt === null) return;
    const delayMs = performance.now() - mouseProbeDownAt;
    mouseProbeDownAt = null;
    if (isDelayedDirectTouchMouseDown(delayMs)) {
      reportDirectTouchInteraction();
    } else if (!isRecentDirectTouch()) {
      reportPointerInteraction();
    }
  }

  function onMouseMove(event: MouseEvent) {
    if (currentState.inputMode !== "touch") return;
    if (currentState.activeTouchCount > 0 || isRecentDirectTouch()) return;
    if (!pointerOrigin) {
      pointerOrigin = { x: event.clientX, y: event.clientY };
      return;
    }
    if (Math.hypot(event.clientX - pointerOrigin.x, event.clientY - pointerOrigin.y) >= WEB_MOUSE_MOVE_RESET_PX) {
      pointerOrigin = null;
      reportPointerInteraction();
    }
  }

  window.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true });
  window.addEventListener("pointermove", onPointerMove, { capture: true, passive: true });
  window.addEventListener("mousedown", onMouseDown, { capture: true, passive: true });
  window.addEventListener("mousemove", onMouseMove, { capture: true, passive: true });

  return () => {
    disposed = true;
    initialized = false;
    unlistenTauri?.();
    window.removeEventListener("pointerdown", onPointerDown, { capture: true });
    window.removeEventListener("pointermove", onPointerMove, { capture: true });
    window.removeEventListener("mousedown", onMouseDown, { capture: true });
    window.removeEventListener("mousemove", onMouseMove, { capture: true });
  };
}

export function resetTouchBridgeForTest() {
  currentState = DEFAULT_STATE;
  adaptiveTouchMode = "auto";
  lastDirectTouchPerfMs = -Infinity;
  streamRequestCount = 0;
  initialized = false;
  stateListeners.clear();
  preferenceListeners.clear();
  directTouchListeners.clear();
  gestureListeners.clear();
}
