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
- **Zero-delay direct touch**: a read-only `NSEvent` local monitor listens to
  `NSEventMaskDirectTouch` (`NSTouchTypeDirect`) plus mouse/scroll events,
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
    (`Chat ↔ Tasks ↔ GitHub ↔ Wiki`).
  - 3-finger vertical swipe down/up opens/closes **Needs you**.

## Frontend contract (`src/touch-bridge.ts`)

- Mirrors state to `document.documentElement.dataset.inputMode` (`"touch"` |
  `"pointer"`) and `dataset.touchScreen` (`"true"` | `"false"`).
- Persists user preference `"lantor.adaptiveTouchMode"` (`"auto"` |
  `"compact"`), configurable under **Settings → Appearance → Touchscreen
  layout**, alongside a live **Mac touch bridge** status readout when running
  in the macOS desktop app.
- Desktop adaptive rules (`@media (min-width: 761px)` +
  `:root[data-input-mode="touch"]`) reveal hover-only controls (`.github-inbox-done`
  side-by-side with timestamps, `.code-line-annotate-btn`, tapped message
  actions) and expand high-frequency targets without altering pointer-mode
  density.
- `NeedsYouModal` consults `isRecentDirectTouch()` for 0 ms swipe promotion on
  macOS 27 Tauri while keeping the delayed-`mousedown` probe for web browsers.
- `useTouchPullToRefresh` adds touch-only elastic pull-to-refresh inside inner
  scroll containers (`GithubInboxModal`, `GithubPanel`) without affecting mouse
  drag or text selection.
