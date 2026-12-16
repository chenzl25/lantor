//! Native macOS 27 direct-touch bridge and dual-screen touch capability state.
//!
//! On macOS, attaches a read-only `NSEvent` local monitor and `NSWindow` screen
//! observer via `macos_touch_bridge.m` so Lantor gets 0ms direct-touch identity
//! (`NSEventTypeDirectTouch`), multi-finger gestures, high-frequency coalesced
//! touch points (on demand), and real-time Built-in vs external display touch
//! detection (`NSScreen.touchCapabilities` + `CGDisplayIsBuiltin`).
//!
//! On non-macOS targets (such as Linux CI), provides a clean no-op stub while
//! keeping the state reducer and serialization logic fully compiled and tested.

use std::{
    collections::HashSet,
    sync::{Arc, Mutex},
};

use serde::Serialize;
use tauri::{Emitter, State, WebviewWindow};

pub(crate) const TOUCH_BRIDGE_EVENT: &str = "lantor://touch-bridge";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum TouchInputMode {
    Pointer,
    Touch,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TouchBridgeState {
    pub(crate) native_available: bool,
    pub(crate) screen_touch_capable: bool,
    pub(crate) screen_builtin: bool,
    pub(crate) screen_name: String,
    pub(crate) display_id: u32,
    pub(crate) input_mode: TouchInputMode,
    pub(crate) active_touch_count: u32,
    pub(crate) touch_swipe_navigation_enabled: bool,
    pub(crate) stream_moves_enabled: bool,
}

impl Default for TouchBridgeState {
    fn default() -> Self {
        Self {
            native_available: false,
            screen_touch_capable: false,
            screen_builtin: false,
            screen_name: String::new(),
            display_id: 0,
            input_mode: TouchInputMode::Pointer,
            active_touch_count: 0,
            touch_swipe_navigation_enabled: true,
            stream_moves_enabled: false,
        }
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DirectTouchPoint {
    pub(crate) id: String,
    pub(crate) x: f64,
    pub(crate) y: f64,
    pub(crate) phase: &'static str,
    pub(crate) coalesced: bool,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum TouchBridgeEvent {
    State {
        state: TouchBridgeState,
    },
    DirectTouch {
        phase: &'static str,
        #[serde(rename = "activeTouchCount")]
        active_touch_count: u32,
        #[serde(rename = "displayId")]
        display_id: u32,
        points: Vec<DirectTouchPoint>,
        #[serde(rename = "timestampMs")]
        timestamp_ms: f64,
    },
    Gesture {
        gesture: &'static str,
        #[serde(skip_serializing_if = "Option::is_none")]
        direction: Option<&'static str>,
    },
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn decode_multi_touch_gesture(
    kind: u8,
    direction: u8,
) -> Option<(&'static str, Option<&'static str>)> {
    let dir = match direction {
        1 => Some("left"),
        2 => Some("right"),
        3 => Some("up"),
        4 => Some("down"),
        _ => None,
    };
    match kind {
        1 => Some(("two_finger_swipe", Some(dir?))),
        2 => Some(("three_finger_swipe", Some(dir?))),
        3 => Some(("three_finger_tap", None)),
        _ => None,
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, Clone)]
pub(crate) struct ScreenObservation {
    pub(crate) display_id: u32,
    pub(crate) builtin: bool,
    pub(crate) os_touch_capabilities: bool,
    pub(crate) touch_swipe_navigation_enabled: bool,
    pub(crate) screen_name: String,
}

/// Pure reducer tracking per-display touch capability and active input mode.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, Default)]
pub(crate) struct TouchBridgeReducer {
    state: TouchBridgeState,
    seen_direct_touch_displays: HashSet<u32>,
}

impl TouchBridgeReducer {
    pub(crate) fn new(native_available: bool) -> Self {
        Self {
            state: TouchBridgeState {
                native_available,
                ..TouchBridgeState::default()
            },
            seen_direct_touch_displays: HashSet::new(),
        }
    }

    pub(crate) fn state(&self) -> TouchBridgeState {
        self.state.clone()
    }

    /// Updates state when the window opens or moves onto another display.
    /// Returns `true` when the observable snapshot changed.
    ///
    /// On macOS 27, `NSScreen.touchCapabilities` can report multi-touch on
    /// attached external monitors as well as the built-in display; treating
    /// external displays as pointer-only until an actual `NSEventTypeDirectTouch`
    /// arrives on that display prevents false touch-mode activation on non-touch
    /// external monitors while still supporting external touchscreens.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub(crate) fn apply_screen(&mut self, observation: ScreenObservation) -> bool {
        let prev = self.state.clone();
        let touch_capable = observation.os_touch_capabilities
            && (observation.builtin
                || (observation.display_id != 0
                    && self
                        .seen_direct_touch_displays
                        .contains(&observation.display_id)));

        self.state.display_id = observation.display_id;
        self.state.screen_builtin = observation.builtin;
        self.state.screen_name = observation.screen_name;
        self.state.screen_touch_capable = touch_capable;
        self.state.touch_swipe_navigation_enabled = observation.touch_swipe_navigation_enabled;

        // Moving onto a non-touch monitor immediately drops back to compact pointer mode.
        if !touch_capable && self.state.input_mode == TouchInputMode::Touch {
            self.state.input_mode = TouchInputMode::Pointer;
            self.state.active_touch_count = 0;
        }
        self.state != prev
    }

    /// Applies an input-mode transition observed by the native event monitor.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub(crate) fn apply_input_mode(&mut self, is_touch: bool, display_id: u32) -> bool {
        let prev = self.state.clone();
        if is_touch {
            if display_id != 0 {
                self.seen_direct_touch_displays.insert(display_id);
                if self.state.display_id == display_id {
                    self.state.screen_touch_capable = true;
                }
            }
            self.state.input_mode = TouchInputMode::Touch;
        } else {
            self.state.input_mode = TouchInputMode::Pointer;
            self.state.active_touch_count = 0;
        }
        self.state != prev
    }

    /// Updates active direct-touch finger count and records the touched display.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub(crate) fn apply_direct_touch_activity(
        &mut self,
        active_touch_count: u32,
        display_id: u32,
    ) -> bool {
        let prev = self.state.clone();
        if display_id != 0 {
            self.seen_direct_touch_displays.insert(display_id);
            if self.state.display_id == display_id {
                self.state.screen_touch_capable = true;
            }
        }
        self.state.input_mode = TouchInputMode::Touch;
        self.state.active_touch_count = active_touch_count;
        self.state != prev
    }

    pub(crate) fn set_stream_moves_enabled(&mut self, enabled: bool) -> bool {
        if self.state.stream_moves_enabled == enabled {
            return false;
        }
        self.state.stream_moves_enabled = enabled;
        true
    }
}

pub(crate) struct TouchBridgeHandle {
    reducer: Arc<Mutex<TouchBridgeReducer>>,
    #[cfg(target_os = "macos")]
    native_handle: Arc<Mutex<usize>>,
}

impl TouchBridgeHandle {
    pub(crate) fn new() -> Self {
        Self {
            reducer: Arc::new(Mutex::new(TouchBridgeReducer::new(cfg!(
                target_os = "macos"
            )))),
            #[cfg(target_os = "macos")]
            native_handle: Arc::new(Mutex::new(0)),
        }
    }

    pub(crate) fn state(&self) -> TouchBridgeState {
        self.reducer
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .state()
    }

    pub(crate) fn set_stream_moves_enabled(&self, enabled: bool) -> TouchBridgeState {
        #[cfg(target_os = "macos")]
        {
            let raw = *self
                .native_handle
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if raw != 0 {
                // SAFETY: `raw` is a retained `LantorTouchBridge` pointer installed on startup.
                unsafe {
                    macos_ffi::lantor_touch_bridge_set_stream_moves(
                        raw as *mut std::ffi::c_void,
                        u8::from(enabled),
                    );
                }
            }
        }

        let mut reducer = self
            .reducer
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        reducer.set_stream_moves_enabled(enabled);
        reducer.state()
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn install(&self, window: &WebviewWindow) {
        let reducer = Arc::clone(&self.reducer);
        let native_handle = Arc::clone(&self.native_handle);
        let window_for_events = window.clone();

        let _ = window.with_webview(move |platform_webview| {
            let ns_window = platform_webview.ns_window();
            let wk_webview = platform_webview.inner();
            let ctx = Box::new(macos_ffi::CallbackContext {
                reducer,
                window: window_for_events,
            });
            let ctx_ptr = Box::into_raw(ctx) as *mut std::ffi::c_void;
            let callbacks = macos_ffi::LantorTouchCallbacksC {
                on_screen_change: macos_ffi::on_screen_change,
                on_input_mode_change: macos_ffi::on_input_mode_change,
                on_direct_touch: macos_ffi::on_direct_touch,
                on_multi_touch_gesture: macos_ffi::on_multi_touch_gesture,
            };
            // SAFETY: Called on the main AppKit thread inside `with_webview` with
            // valid `NSWindow*` and `WKWebView*` pointers; `ctx_ptr` lives for the
            // lifetime of the main application window.
            let raw = unsafe {
                macos_ffi::lantor_touch_bridge_install(ns_window, wk_webview, ctx_ptr, callbacks)
            };
            if raw.is_null() {
                // Reclaim context if installation failed.
                // SAFETY: `ctx_ptr` was allocated with `Box::into_raw` above and not stored.
                unsafe {
                    drop(Box::from_raw(ctx_ptr as *mut macos_ffi::CallbackContext));
                }
            } else if let Ok(mut guard) = native_handle.lock() {
                *guard = raw as usize;
            }
        });
    }

    #[cfg(not(target_os = "macos"))]
    pub(crate) fn install(&self, _window: &WebviewWindow) {}
}

#[tauri::command]
pub(crate) fn get_touch_bridge_state(state: State<'_, TouchBridgeHandle>) -> TouchBridgeState {
    state.state()
}

#[tauri::command]
pub(crate) fn set_direct_touch_stream(
    enabled: bool,
    window: WebviewWindow,
    state: State<'_, TouchBridgeHandle>,
) -> TouchBridgeState {
    let snapshot = state.set_stream_moves_enabled(enabled);
    let _ = window.emit(
        TOUCH_BRIDGE_EVENT,
        TouchBridgeEvent::State {
            state: snapshot.clone(),
        },
    );
    snapshot
}

/// Captures a pixel-exact Retina PNG snapshot of the active `WKWebView` without
/// requiring macOS Screen Recording permission, used by Pinpoint UI.
#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn capture_webview_snapshot(window: WebviewWindow) -> Result<String, String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};

    let (tx, rx) = tokio::sync::oneshot::channel::<Result<Vec<u8>, String>>();
    let tx_ptr = Box::into_raw(Box::new(tx)) as *mut std::ffi::c_void;
    let tx_addr = tx_ptr as usize;

    if let Err(err) = window.with_webview(move |platform_webview| {
        let wk_webview = platform_webview.inner();
        // SAFETY: Runs on the AppKit main thread with a live `WKWebView*`.
        // Ownership of `tx_ptr` transfers to `on_snapshot_complete`, which
        // always runs exactly once and reclaims the boxed `Sender`.
        unsafe {
            macos_ffi::lantor_capture_webview_snapshot(
                wk_webview,
                tx_addr as *mut std::ffi::c_void,
                macos_ffi::on_snapshot_complete,
            );
        }
    }) {
        // SAFETY: Closure never ran because `with_webview` returned `Err`.
        unsafe {
            drop(Box::from_raw(
                tx_ptr as *mut tokio::sync::oneshot::Sender<Result<Vec<u8>, String>>,
            ));
        }
        return Err(err.to_string());
    }

    let png = rx
        .await
        .map_err(|_| "WebView snapshot request was cancelled".to_owned())??;
    Ok(format!("data:image/png;base64,{}", STANDARD.encode(png)))
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
pub(crate) async fn capture_webview_snapshot(_window: WebviewWindow) -> Result<String, String> {
    Err("native webview snapshot is only available on macOS".to_owned())
}

#[cfg(target_os = "macos")]
mod macos_ffi {
    use std::{
        ffi::{c_char, c_void, CStr},
        sync::{Arc, Mutex},
    };

    use tauri::{Emitter, WebviewWindow};

    use super::{
        decode_multi_touch_gesture, DirectTouchPoint, ScreenObservation, TouchBridgeEvent,
        TouchBridgeReducer, TOUCH_BRIDGE_EVENT,
    };

    #[repr(C)]
    pub(super) struct LantorScreenInfoC {
        pub(super) display_id: u32,
        pub(super) builtin: u8,
        pub(super) os_touch_capabilities: u8,
        pub(super) touch_swipe_navigation_enabled: u8,
        pub(super) screen_name: [c_char; 128],
    }

    #[repr(C)]
    pub(super) struct LantorDirectTouchPointC {
        pub(super) identity_hash: u64,
        pub(super) x: f64,
        pub(super) y: f64,
        pub(super) phase: u8,
        pub(super) coalesced: u8,
    }

    pub(super) type ScreenChangeFn =
        unsafe extern "C" fn(ctx: *mut c_void, info: *const LantorScreenInfoC);
    pub(super) type InputModeChangeFn =
        unsafe extern "C" fn(ctx: *mut c_void, is_touch: u8, display_id: u32);
    pub(super) type DirectTouchFn = unsafe extern "C" fn(
        ctx: *mut c_void,
        phase: u8,
        active_count: u32,
        display_id: u32,
        points: *const LantorDirectTouchPointC,
        point_count: u32,
        timestamp_ms: f64,
    );
    pub(super) type MultiTouchGestureFn =
        unsafe extern "C" fn(ctx: *mut c_void, kind: u8, direction: u8);

    #[repr(C)]
    pub(super) struct LantorTouchCallbacksC {
        pub(super) on_screen_change: ScreenChangeFn,
        pub(super) on_input_mode_change: InputModeChangeFn,
        pub(super) on_direct_touch: DirectTouchFn,
        pub(super) on_multi_touch_gesture: MultiTouchGestureFn,
    }

    pub(super) struct CallbackContext {
        pub(super) reducer: Arc<Mutex<TouchBridgeReducer>>,
        pub(super) window: WebviewWindow,
    }

    pub(super) type SnapshotCompletionFn = unsafe extern "C" fn(
        ctx: *mut c_void,
        png_bytes: *const u8,
        png_len: usize,
        error_utf8: *const c_char,
    );

    extern "C" {
        pub(super) fn lantor_touch_bridge_install(
            ns_window_ptr: *mut c_void,
            wk_webview_ptr: *mut c_void,
            ctx: *mut c_void,
            callbacks: LantorTouchCallbacksC,
        ) -> *mut c_void;
        pub(super) fn lantor_touch_bridge_set_stream_moves(handle: *mut c_void, enabled: u8);
        pub(super) fn lantor_capture_webview_snapshot(
            wk_webview_ptr: *mut c_void,
            ctx: *mut c_void,
            completion: SnapshotCompletionFn,
        );
    }

    pub(super) unsafe extern "C" fn on_snapshot_complete(
        ctx: *mut c_void,
        png_bytes: *const u8,
        png_len: usize,
        error_utf8: *const c_char,
    ) {
        if ctx.is_null() {
            return;
        }
        let tx = Box::from_raw(ctx as *mut tokio::sync::oneshot::Sender<Result<Vec<u8>, String>>);
        let result = if !png_bytes.is_null() && png_len > 0 {
            Ok(std::slice::from_raw_parts(png_bytes, png_len).to_vec())
        } else if !error_utf8.is_null() {
            Err(CStr::from_ptr(error_utf8).to_string_lossy().into_owned())
        } else {
            Err("Empty WebView snapshot".to_owned())
        };
        let _ = tx.send(result);
    }

    fn phase_label(code: u8) -> &'static str {
        match code {
            1 => "began",
            2 => "moved",
            3 => "stationary",
            4 => "ended",
            _ => "cancelled",
        }
    }

    pub(super) unsafe extern "C" fn on_screen_change(
        ctx: *mut c_void,
        info: *const LantorScreenInfoC,
    ) {
        if ctx.is_null() || info.is_null() {
            return;
        }
        let context = &*(ctx as *const CallbackContext);
        let raw = &*info;
        let name = CStr::from_ptr(raw.screen_name.as_ptr())
            .to_string_lossy()
            .into_owned();
        let observation = ScreenObservation {
            display_id: raw.display_id,
            builtin: raw.builtin != 0,
            os_touch_capabilities: raw.os_touch_capabilities != 0,
            touch_swipe_navigation_enabled: raw.touch_swipe_navigation_enabled != 0,
            screen_name: name,
        };
        let next_state = {
            let mut reducer = context
                .reducer
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if reducer.apply_screen(observation) {
                Some(reducer.state())
            } else {
                None
            }
        };
        if let Some(state) = next_state {
            let _ = context
                .window
                .emit(TOUCH_BRIDGE_EVENT, TouchBridgeEvent::State { state });
        }
    }

    pub(super) unsafe extern "C" fn on_input_mode_change(
        ctx: *mut c_void,
        is_touch: u8,
        display_id: u32,
    ) {
        if ctx.is_null() {
            return;
        }
        let context = &*(ctx as *const CallbackContext);
        let next_state = {
            let mut reducer = context
                .reducer
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if reducer.apply_input_mode(is_touch != 0, display_id) {
                Some(reducer.state())
            } else {
                None
            }
        };
        if let Some(state) = next_state {
            let _ = context
                .window
                .emit(TOUCH_BRIDGE_EVENT, TouchBridgeEvent::State { state });
        }
    }

    pub(super) unsafe extern "C" fn on_direct_touch(
        ctx: *mut c_void,
        phase: u8,
        active_count: u32,
        display_id: u32,
        points: *const LantorDirectTouchPointC,
        point_count: u32,
        timestamp_ms: f64,
    ) {
        if ctx.is_null() {
            return;
        }
        let context = &*(ctx as *const CallbackContext);
        let state_update = {
            let mut reducer = context
                .reducer
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if reducer.apply_direct_touch_activity(active_count, display_id) {
                Some(reducer.state())
            } else {
                None
            }
        };
        if let Some(state) = state_update {
            let _ = context
                .window
                .emit(TOUCH_BRIDGE_EVENT, TouchBridgeEvent::State { state });
        }

        let mut converted = Vec::with_capacity(point_count as usize);
        if !points.is_null() && point_count > 0 {
            let slice = std::slice::from_raw_parts(points, point_count as usize);
            for pt in slice {
                converted.push(DirectTouchPoint {
                    id: format!("{:x}", pt.identity_hash),
                    x: pt.x,
                    y: pt.y,
                    phase: phase_label(pt.phase),
                    coalesced: pt.coalesced != 0,
                });
            }
        }
        let _ = context.window.emit(
            TOUCH_BRIDGE_EVENT,
            TouchBridgeEvent::DirectTouch {
                phase: phase_label(phase),
                active_touch_count: active_count,
                display_id,
                points: converted,
                timestamp_ms,
            },
        );
    }

    pub(super) unsafe extern "C" fn on_multi_touch_gesture(
        ctx: *mut c_void,
        kind: u8,
        direction: u8,
    ) {
        if ctx.is_null() {
            return;
        }
        let context = &*(ctx as *const CallbackContext);
        let Some((gesture, direction)) = decode_multi_touch_gesture(kind, direction) else {
            return;
        };
        let _ = context.window.emit(
            TOUCH_BRIDGE_EVENT,
            TouchBridgeEvent::Gesture { gesture, direction },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::{
        decode_multi_touch_gesture, ScreenObservation, TouchBridgeEvent, TouchBridgeReducer,
        TouchInputMode,
    };

    fn builtin_touch_screen() -> ScreenObservation {
        ScreenObservation {
            display_id: 1,
            builtin: true,
            os_touch_capabilities: true,
            touch_swipe_navigation_enabled: true,
            screen_name: "Built-in Retina Display".to_owned(),
        }
    }

    fn external_monitor() -> ScreenObservation {
        ScreenObservation {
            display_id: 5,
            builtin: false,
            os_touch_capabilities: true, // macOS 27 may report capabilities on attached external monitors
            touch_swipe_navigation_enabled: true,
            screen_name: "DELL P3225QE".to_owned(),
        }
    }

    #[test]
    fn dual_screen_transitions_distinguish_builtin_touch_from_external_monitor() {
        let mut reducer = TouchBridgeReducer::new(true);
        assert!(reducer.apply_screen(builtin_touch_screen()));
        assert!(reducer.state().screen_touch_capable);
        assert!(reducer.state().screen_builtin);

        // Touching the built-in display enters touch mode immediately.
        assert!(reducer.apply_direct_touch_activity(1, 1));
        assert_eq!(reducer.state().input_mode, TouchInputMode::Touch);
        assert_eq!(reducer.state().active_touch_count, 1);

        // Dragging the window onto a non-touch external monitor resets to compact pointer mode.
        assert!(reducer.apply_screen(external_monitor()));
        assert!(!reducer.state().screen_touch_capable);
        assert!(!reducer.state().screen_builtin);
        assert_eq!(reducer.state().input_mode, TouchInputMode::Pointer);
        assert_eq!(reducer.state().active_touch_count, 0);

        // If a real direct touch ever lands on an external touch display, learn it dynamically.
        assert!(reducer.apply_direct_touch_activity(1, 5));
        assert!(reducer.state().screen_touch_capable);
        assert_eq!(reducer.state().input_mode, TouchInputMode::Touch);

        // Moving back and forth remembers that display 5 saw direct touch.
        assert!(reducer.apply_screen(builtin_touch_screen()));
        assert!(reducer.apply_screen(external_monitor()));
        assert!(reducer.state().screen_touch_capable);
    }

    #[test]
    fn duplicate_input_mode_events_do_not_emit_redundant_updates() {
        let mut reducer = TouchBridgeReducer::new(true);
        assert!(reducer.apply_screen(builtin_touch_screen()));
        assert!(!reducer.apply_input_mode(false, 1));
        assert!(reducer.apply_input_mode(true, 1));
        assert!(!reducer.apply_input_mode(true, 1));
        assert!(reducer.apply_input_mode(false, 1));
        assert_eq!(reducer.state().input_mode, TouchInputMode::Pointer);
    }

    #[test]
    fn stream_moves_toggle_tracks_state_cleanly() {
        let mut reducer = TouchBridgeReducer::new(true);
        assert!(!reducer.state().stream_moves_enabled);
        assert!(reducer.set_stream_moves_enabled(true));
        assert!(reducer.state().stream_moves_enabled);
        assert!(!reducer.set_stream_moves_enabled(true));
        assert!(reducer.set_stream_moves_enabled(false));
        assert!(!reducer.state().stream_moves_enabled);
    }

    #[test]
    fn decodes_and_serializes_swipe_and_three_finger_tap_gestures() {
        assert_eq!(
            decode_multi_touch_gesture(1, 1),
            Some(("two_finger_swipe", Some("left")))
        );
        assert_eq!(
            decode_multi_touch_gesture(2, 4),
            Some(("three_finger_swipe", Some("down")))
        );
        assert_eq!(
            decode_multi_touch_gesture(3, 0),
            Some(("three_finger_tap", None))
        );
        assert_eq!(decode_multi_touch_gesture(1, 0), None);
        assert_eq!(decode_multi_touch_gesture(99, 1), None);

        let tap_json = serde_json::to_value(TouchBridgeEvent::Gesture {
            gesture: "three_finger_tap",
            direction: None,
        })
        .expect("serialize three_finger_tap");
        assert_eq!(
            tap_json,
            serde_json::json!({
                "kind": "gesture",
                "gesture": "three_finger_tap"
            })
        );

        let swipe_json = serde_json::to_value(TouchBridgeEvent::Gesture {
            gesture: "two_finger_swipe",
            direction: Some("right"),
        })
        .expect("serialize two_finger_swipe");
        assert_eq!(
            swipe_json,
            serde_json::json!({
                "kind": "gesture",
                "gesture": "two_finger_swipe",
                "direction": "right"
            })
        );
    }
}
