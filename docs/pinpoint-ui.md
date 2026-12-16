# Pinpoint UI ("指哪改哪")

Pinpoint UI lets the owner circle, arrow, box, or pin any part of the live Lantor interface—or any image attachment in the lightbox—and send the annotated PNG + structured DOM context straight to a channel, thread, or `@Agent` in one flow.

## Entry Points

1. **Global shortcut (Desktop)**: press `⌘⇧P` (`Ctrl+Shift+P`) from any channel, thread, or open modal (e.g. GitHub Inbox, Needs You, Settings).
2. **Mac touchscreen hands-free triggers (Desktop touch mode)**: 3-finger direct tap anywhere on the built-in touchscreen (via `macos_touch_bridge.m`), or tap the touch-only pen icon button in the channel topbar / workspace switcher bar.
3. **Mobile owner menu**: tap your avatar menu and choose **Pinpoint UI**.
4. **Image Lightbox (`Annotate & reply`)**: open any image attachment in `ImageLightbox` and click the **Annotate** pen button to mark up the image at full natural resolution and reply with the annotated PNG.

## Architecture

### 1. Native Retina Snapshot (macOS Desktop)
- `src-tauri/src/macos_touch_bridge.m` (`lantor_capture_webview_snapshot`) calls public macOS `WKWebView.takeSnapshotWithConfiguration:completionHandler:` (`afterScreenUpdates = YES`, visible viewport bounds inset by `safeAreaInsets` so Tauri's `NSWindowStyleMaskFullSizeContentView` titlebar does not add a dead bottom strip) and encodes the `CGImageRef` to PNG.
- `src-tauri/src/macos_touch.rs` exposes `#[tauri::command] capture_webview_snapshot(window: WebviewWindow) -> Result<String, String>` returning a `data:image/png;base64,...` data URL.
- Needs **zero Screen Recording permissions** because it captures Lantor's own `WKWebView`. Non-macOS targets compile a clean error stub; the frontend falls back automatically to live transparent overlay + schematic PNG export (`renderSchematicLiveUiCanvas`) in browsers and mobile Safari.

### 2. 0ms Direct Touch + Pointer Drawing (`PinpointOverlay.tsx`)
- While Pinpoint Studio is open, it calls `acquireDirectTouchStream()` from `src/touch-bridge.ts` and subscribes to `subscribeDirectTouchEvents()` so macOS 27 touchscreen fingers draw directly from coalesced `NSEventTypeDirectTouch` points at 0ms latency while deduplicating `WKWebView`'s delayed synthesized mouse events.
- Trackpad, mouse, and iPhone/iPad Safari draw via Pointer Events (`getCoalescedEvents()` when available).
- Tools: **Pen** (`1`, quick tap automatically turns into a numbered pin), **Arrow** (`2`), **Box** (`3`), **Pin** (`4`), 4 high-contrast ink colors, **Undo** (`⌘Z`), **Clear**, and per-mark removal chips (`×`) that automatically renumber `① ② ③`.

### 3. Live DOM Inspection & Structured Agent Context (`src/pinpoint.ts`)
- In live UI mode, every completed stroke/pin runs `inspectElementAtViewportPoint()` synchronously through the overlay and `DialogSurface` `inert` layer to capture:
  - Semantic CSS selector (`data-testid`, `#id`, or stable class chain)
  - Visible text / `aria-label` / `title`
  - Lantor surface name (`Sidebar`, `Thread panel`, `GitHub inbox`, `Needs you`, `Composer`, etc.)
  - Rounded viewport bounding box (`x,y W×H`) and truncation diagnostics (`overflow-x`, `overflow-y`)
- `formatPinpointMessage()` produces a compact markdown payload pairing the owner's `@Agent` mention + note with viewport/theme/input-mode metadata and numbered `① ② ③` DOM entries.

### 4. Destination Routing & Live UI Defaults (`Send` vs `To draft`)
- Destination selector defaults to the current thread (when open) or current channel, with `#lantor-dev` surfaced near the top for self-bootstrapping UI feedback from any other channel.
- In Live UI mode (`⌘⇧P`), clicking the **star** button beside the destination and `@agent` pickers (or configuring **Settings → Pinpoint UI**) saves a persistent per-device default channel/DM and `@agent` in `localStorage` (`lantor:pinpoint-live-defaults:v1`). Saved defaults apply only to Live UI captures; Image Lightbox annotations always default to the current thread or channel where the image lives.
- **Send** (`⌘↵` or `Enter` in the note field) uploads the composited PNG directly via `sendMessage()` with optimistic UI settlement.
- **To draft** attaches the composited PNG and formatted note to the destination composer draft without sending.
