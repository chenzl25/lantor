# macOS 27 Touch Bridge & Adaptive Touch UI

Touchscreen MacBook Pro models running macOS 27 present a hybrid desktop
environment: the user switches fluidly between direct finger touches on the
built-in PROLED display, the trackpad/keyboard, and external non-touch
monitors, while desktop `WKWebView` reports touch drags as `pointerType:
"mouse"` and keeps `@media (hover: hover) and (pointer: fine)` true.

Lantor bridges native AppKit direct-touch events directly from Tauri into one
shared frontend store (`src/touch-bridge.ts`) so touch features work with 0 ms
finger detection in the desktop app and fall back cleanly in browsers.

## Native macOS bridge (`src-tauri/src/macos_touch.rs` + `macos_touch_bridge.m`)

- Compiled only on `target_os = "macos"` (`cc` in `src-tauri/build.rs`); Linux
  builds compile a no-op stub while still running unit tests on
  `TouchBridgeReducer`.
- All macOS 27 selectors (`NSScreen.touchCapabilities`,
  `NSEvent.isTouchSwipeNavigationEnabled`) are resolved dynamically via
  `NSSelectorFromString` + `respondsToSelector:` so the binary stays compatible
  with older macOS releases.
- **Dual-screen awareness**: `NSWindowDidChangeScreenNotification` and
  `NSApplicationDidChangeScreenParametersNotification` inspect the active
  `NSScreen`. Because macOS 27 can report `NSScreenTouchCapabilitiesMultiTouch`
  on attached external monitors, external (`!CGDisplayIsBuiltin`) monitors are
  treated as pointer-only until an actual `NSEventTypeDirectTouch` lands on
  that display. Dragging Lantor onto a non-touch external monitor resets
  `inputMode` back to `"pointer"`.
- **Zero-delay direct touch**: attaches a passive `NSGestureRecognizer`
  (`LantorDirectTouchObserver`, with `allowedTouchTypes = NSTouchTypeMaskDirect`,
  `cancellableByScrollGesture = NO`, and simultaneous recognition enabled)
  directly onto `WKWebView` alongside a deduplicated read-only `NSEvent` local
  monitor (`NSEventMaskDirectTouch | NSEventMaskGesture` plus mouse/scroll
  events). Coordinates subtract `WKWebView.safeAreaInsets` (`32 pt` titlebar
  inset) so native touch points align 1:1 with DOM `clientX`/`clientY`,
  flipping `inputMode` to `"touch"` immediately on finger contact and flipping
  back to `"pointer"` on genuine non-touch mouse movement (`>= 8 pt`) outside
  macOS 27's 260 ms touch-synthesis window.
- **On-demand coalesced streaming & snapshots**: `set_direct_touch_stream(enabled)`
  toggles high-frequency `moved` + `coalescedTouchesForTouch:` point streaming for
  drawing/annotation overlays (off during normal browsing so scrolling incurs
  zero extra IPC), and `capture_webview_snapshot` captures Retina PNG snapshots
  via `WKWebView.takeSnapshotWithConfiguration:completionHandler:` for
  [Pinpoint UI](pinpoint-ui.md).
- **Native multi-finger gestures**:
  - 2-finger horizontal swipe on screen (respecting
    `NSEvent.isTouchSwipeNavigationEnabled`) switches channel tabs
    (`Chat ↔ Tasks ↔ GitHub ↔ Wiki`), or—when a full-viewport desktop workspace
    view is active—switches across `Needs you ↔ Activity ↔ Saved ↔ GitHub`.
  - 3-finger vertical swipe down opens **Needs you** from the channel; 3-finger
    swipe up dismisses any active full-viewport workspace view back to the
    channel.
  - 3-finger direct tap launches **Pinpoint UI** hands-free without reaching for
    `⌘⇧P`.

## Frontend contract (`src/touch-bridge.ts`)

- Mirrors state to `document.documentElement.dataset.inputMode` (`"touch"` |
  `"pointer"`) and `dataset.touchScreen` (`"true"` | `"false"`).
- Persists user preference `"lantor.adaptiveTouchMode"` (`"auto"` |
  `"compact"`), configurable under **Settings → Appearance → Touchscreen
  layout**, alongside a live **Mac touch bridge** status readout when running
  in the macOS desktop app.
- Desktop adaptive rules (`@media (min-width: 761px)` +
  `:root[data-input-mode="touch"]`) reveal hover-only controls (`.github-inbox-done`
  side-by-side with timestamps, floating `.code-block-copy`, tapped channel &
  thread message actions, and a touch-only topbar/workspace **Pinpoint UI**
  trigger) and expand high-frequency targets (including `.github-lantor-btn`,
  `.workspace-switcher-tab`, and `.thread-resize-handle`) without altering
  pointer-mode density.
- Desktop segmented bars (`WorkspaceSwitcher` and channel `.tabs`) use
  `useLiquidTabScrub` for a GPU-accelerated Liquid Glass sliding active pill and
  direct-touch press-and-drag scrubbing across variable-width tabs (driving
  directly from scoped native `direct_touch` streaming when touching the bar in
  Tauri, with macOS 27 pre-`mousedown` `pointermove` promotion as fallback).
- `NeedsYouModal` consults `isRecentDirectTouch()` for 0 ms swipe promotion on
  macOS 27 Tauri while keeping the delayed-`mousedown` probe for web browsers.
- `useTouchPullToRefresh` adds touch-only elastic pull-to-refresh inside inner
  scroll containers (`GithubInboxModal`, `GithubPanel`) without affecting mouse
  drag or text selection.
