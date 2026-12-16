#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <WebKit/WebKit.h>
#import <objc/message.h>
#import <stdatomic.h>
#import <stdint.h>
#import <string.h>

typedef struct {
    uint32_t display_id;
    uint8_t builtin;
    uint8_t os_touch_capabilities;
    uint8_t touch_swipe_navigation_enabled;
    char screen_name[128];
} LantorScreenInfoC;

typedef struct {
    uint64_t identity_hash;
    double x;
    double y;
    uint8_t phase;
    uint8_t coalesced;
} LantorDirectTouchPointC;

typedef void (*LantorScreenChangeFn)(void *ctx, const LantorScreenInfoC *info);
typedef void (*LantorInputModeChangeFn)(void *ctx, uint8_t is_touch, uint32_t display_id);
typedef void (*LantorDirectTouchFn)(
    void *ctx,
    uint8_t phase,
    uint32_t active_count,
    uint32_t display_id,
    const LantorDirectTouchPointC *points,
    uint32_t point_count,
    double timestamp_ms
);
typedef void (*LantorMultiTouchGestureFn)(void *ctx, uint8_t kind, uint8_t direction);

typedef struct {
    LantorScreenChangeFn on_screen_change;
    LantorInputModeChangeFn on_input_mode_change;
    LantorDirectTouchFn on_direct_touch;
    LantorMultiTouchGestureFn on_multi_touch_gesture;
} LantorTouchCallbacksC;

enum {
    LANTOR_TOUCH_PHASE_BEGAN = 1,
    LANTOR_TOUCH_PHASE_MOVED = 2,
    LANTOR_TOUCH_PHASE_STATIONARY = 3,
    LANTOR_TOUCH_PHASE_ENDED = 4,
    LANTOR_TOUCH_PHASE_CANCELLED = 5,
};

enum {
    LANTOR_GESTURE_TWO_FINGER_SWIPE = 1,
    LANTOR_GESTURE_THREE_FINGER_SWIPE = 2,
    LANTOR_GESTURE_THREE_FINGER_TAP = 3,
};

enum {
    LANTOR_DIR_NONE = 0,
    LANTOR_DIR_LEFT = 1,
    LANTOR_DIR_RIGHT = 2,
    LANTOR_DIR_UP = 3,
    LANTOR_DIR_DOWN = 4,
};

// macOS 27 synthesizes mouse/scroll events up to ~130ms after direct touch onset;
// keep a tight 260ms synthesis suppression window so synthesized events never flip
// the UI back to pointer mode while a finger gesture is in flight.
static const double kTouchSynthesisWindowMs = 260.0;
static const double kPointerMoveResetThresholdPt = 8.0;
static const double kTwoFingerSwipeThresholdPt = 78.0;
static const double kThreeFingerSwipeThresholdPt = 72.0;
static const double kGestureAxisRatio = 1.45;
static const double kThreeFingerTapOnsetWindowMs = 220.0;
static const double kThreeFingerTapMaxDurationMs = 420.0;
static const double kThreeFingerTapMaxDriftPt = 26.0;
static const double kThreeFingerTapMaxSpreadDeltaPt = 22.0;
#define LANTOR_MAX_TOUCH_POINTS_PER_CALLBACK 64
#define LANTOR_MAX_TRACKED_ACTIVE_TOUCHES 8

static double lantor_now_ms(void) {
    return NSProcessInfo.processInfo.systemUptime * 1000.0;
}

static uint8_t lantor_map_touch_phase(NSTouchPhase phase) {
    if (phase & NSTouchPhaseBegan) return LANTOR_TOUCH_PHASE_BEGAN;
    if (phase & NSTouchPhaseMoved) return LANTOR_TOUCH_PHASE_MOVED;
    if (phase & NSTouchPhaseStationary) return LANTOR_TOUCH_PHASE_STATIONARY;
    if (phase & NSTouchPhaseEnded) return LANTOR_TOUCH_PHASE_ENDED;
    return LANTOR_TOUCH_PHASE_CANCELLED;
}

static uint32_t lantor_display_id_for_screen(NSScreen *screen) {
    if (!screen) return 0;
    NSNumber *screenNumber = screen.deviceDescription[@"NSScreenNumber"];
    return screenNumber ? (uint32_t)screenNumber.unsignedIntValue : 0;
}

static uint8_t lantor_screen_os_touch_capabilities(NSScreen *screen) {
    if (!screen) return 0;
    SEL sel = NSSelectorFromString(@"touchCapabilities");
    if (![screen respondsToSelector:sel]) return 0;
    NSUInteger caps = ((NSUInteger (*)(id, SEL))objc_msgSend)(screen, sel);
    // Bit 0 is NSScreenTouchCapabilitiesMultiTouch on macOS 27+.
    return (caps & 1UL) ? 1 : 0;
}

static uint8_t lantor_touch_swipe_navigation_enabled(void) {
    SEL sel = NSSelectorFromString(@"isTouchSwipeNavigationEnabled");
    if (![NSEvent respondsToSelector:sel]) return 1;
    BOOL enabled = ((BOOL (*)(id, SEL))objc_msgSend)([NSEvent class], sel);
    return enabled ? 1 : 0;
}

static void lantor_fill_screen_info(NSScreen *screen, LantorScreenInfoC *out) {
    memset(out, 0, sizeof(*out));
    if (!screen) {
        out->touch_swipe_navigation_enabled = lantor_touch_swipe_navigation_enabled();
        return;
    }
    uint32_t displayId = lantor_display_id_for_screen(screen);
    out->display_id = displayId;
    out->builtin = (displayId != 0 && CGDisplayIsBuiltin((CGDirectDisplayID)displayId)) ? 1 : 0;
    out->os_touch_capabilities = lantor_screen_os_touch_capabilities(screen);
    out->touch_swipe_navigation_enabled = lantor_touch_swipe_navigation_enabled();
    NSString *name = screen.localizedName ?: @"Display";
    const char *utf8 = name.UTF8String;
    if (utf8) {
        strlcpy(out->screen_name, utf8, sizeof(out->screen_name));
    }
}

@class LantorTouchBridge;

// Passive direct-touch observer attached directly to WKWebView so macOS 27's
// built-in WKWebView gesture recognizers never starve Lantor of NSTouchTypeDirect
// touches or multi-finger gestures. Leaves `state` untouched and declines to
// prevent or be prevented by any recognizer, keeping clicks/scrolls untouched.
@interface LantorDirectTouchObserver : NSGestureRecognizer <NSGestureRecognizerDelegate> {
    __weak LantorTouchBridge *_bridge;
}
- (instancetype)initWithBridge:(LantorTouchBridge *)bridge;
@end

@interface LantorTouchBridge : NSObject {
    __weak NSWindow *_window;
    __weak NSView *_webView;
    void *_ctx;
    LantorTouchCallbacksC _callbacks;
    id _eventMonitor;
    LantorDirectTouchObserver *_touchObserver;
    id _screenObserver;
    id _screenParamsObserver;
    id _closeObserver;
    _Atomic uint8_t _streamMovesEnabled;

    BOOL _inTouchMode;
    uint32_t _activeDirectTouchCount;
    double _lastDirectTouchMs;
    uintptr_t _lastDirectEventPtr;
    NSTimeInterval _lastDirectEventTimestamp;
    BOOL _hasPointerOrigin;
    NSPoint _pointerOrigin;

    uint32_t _multiGestureFingerCount;
    BOOL _multiGestureFired;
    NSPoint _multiGestureOrigin;
    double _touchSequenceStartMs;
    BOOL _threeTapArmed;
    double _threeTapStartMs;
    NSPoint _threeTapOrigin;
    double _threeTapOriginSpread;
}
- (instancetype)initWithWindow:(NSWindow *)window
                       webView:(NSView *)webView
                           ctx:(void *)ctx
                     callbacks:(LantorTouchCallbacksC)callbacks;
- (void)handleDirectTouchEvent:(NSEvent *)event;
- (void)setStreamMovesEnabled:(BOOL)enabled;
- (void)teardown;
@end

@implementation LantorDirectTouchObserver

- (instancetype)initWithBridge:(LantorTouchBridge *)bridge {
    self = [super initWithTarget:nil action:nil];
    if (!self) return nil;
    _bridge = bridge;
    self.allowedTouchTypes = NSTouchTypeMaskDirect;
    self.delaysPrimaryMouseButtonEvents = NO;
    self.delaysSecondaryMouseButtonEvents = NO;
    self.delaysOtherMouseButtonEvents = NO;
    self.delegate = self;
    SEL cancelSel = NSSelectorFromString(@"setCancellableByScrollGesture:");
    if ([self respondsToSelector:cancelSel]) {
        ((void (*)(id, SEL, BOOL))objc_msgSend)(self, cancelSel, NO);
    }
    return self;
}

- (BOOL)canPreventGestureRecognizer:(__unused NSGestureRecognizer *)preventedGestureRecognizer {
    return NO;
}

- (BOOL)canBePreventedByGestureRecognizer:(__unused NSGestureRecognizer *)preventingGestureRecognizer {
    return NO;
}

- (BOOL)shouldRequireFailureOfGestureRecognizer:(__unused NSGestureRecognizer *)otherGestureRecognizer {
    return NO;
}

- (BOOL)shouldBeRequiredToFailByGestureRecognizer:(__unused NSGestureRecognizer *)otherGestureRecognizer {
    return NO;
}

- (BOOL)gestureRecognizer:(__unused NSGestureRecognizer *)gestureRecognizer
shouldRecognizeSimultaneouslyWithGestureRecognizer:(__unused NSGestureRecognizer *)otherGestureRecognizer {
    return YES;
}

- (void)touchesBeganWithEvent:(NSEvent *)event {
    [super touchesBeganWithEvent:event];
    LantorTouchBridge *bridge = _bridge;
    if (bridge) [bridge handleDirectTouchEvent:event];
}

- (void)touchesMovedWithEvent:(NSEvent *)event {
    [super touchesMovedWithEvent:event];
    LantorTouchBridge *bridge = _bridge;
    if (bridge) [bridge handleDirectTouchEvent:event];
}

- (void)touchesEndedWithEvent:(NSEvent *)event {
    [super touchesEndedWithEvent:event];
    LantorTouchBridge *bridge = _bridge;
    if (bridge) [bridge handleDirectTouchEvent:event];
}

- (void)touchesCancelledWithEvent:(NSEvent *)event {
    [super touchesCancelledWithEvent:event];
    LantorTouchBridge *bridge = _bridge;
    if (bridge) [bridge handleDirectTouchEvent:event];
}

@end

@implementation LantorTouchBridge

- (instancetype)initWithWindow:(NSWindow *)window
                       webView:(NSView *)webView
                           ctx:(void *)ctx
                     callbacks:(LantorTouchCallbacksC)callbacks {
    self = [super init];
    if (!self) return nil;
    _window = window;
    _webView = webView;
    _ctx = ctx;
    _callbacks = callbacks;
    atomic_store(&_streamMovesEnabled, 0);
    _inTouchMode = NO;
    _activeDirectTouchCount = 0;
    _lastDirectTouchMs = -1e9;
    _lastDirectEventPtr = 0;
    _lastDirectEventTimestamp = -1.0;
    _hasPointerOrigin = NO;
    _multiGestureFingerCount = 0;
    _multiGestureFired = NO;
    _touchSequenceStartMs = -1.0;
    _threeTapArmed = NO;
    _threeTapStartMs = -1.0;
    _threeTapOrigin = NSZeroPoint;
    _threeTapOriginSpread = 0.0;

    [self emitCurrentScreenInfo];
    [self installObserversAndMonitor];
    return self;
}

- (void)setStreamMovesEnabled:(BOOL)enabled {
    atomic_store(&_streamMovesEnabled, enabled ? 1 : 0);
}

- (void)emitCurrentScreenInfo {
    NSWindow *window = _window;
    if (!window || !_callbacks.on_screen_change) return;
    NSScreen *screen = window.screen ?: [NSScreen mainScreen];
    LantorScreenInfoC info;
    lantor_fill_screen_info(screen, &info);
    _callbacks.on_screen_change(_ctx, &info);
}

- (void)setTouchMode:(BOOL)isTouch displayId:(uint32_t)displayId {
    if (_inTouchMode == isTouch) return;
    _inTouchMode = isTouch;
    _hasPointerOrigin = NO;
    if (_callbacks.on_input_mode_change) {
        _callbacks.on_input_mode_change(_ctx, isTouch ? 1 : 0, displayId);
    }
}

- (void)installObserversAndMonitor {
    NSWindow *window = _window;
    if (!window) return;

    __weak LantorTouchBridge *weakSelf = self;
    NSNotificationCenter *nc = [NSNotificationCenter defaultCenter];

    _screenObserver = [nc addObserverForName:NSWindowDidChangeScreenNotification
                                      object:window
                                       queue:[NSOperationQueue mainQueue]
                                  usingBlock:^(__unused NSNotification *note) {
        LantorTouchBridge *strongSelf = weakSelf;
        if (!strongSelf) return;
        [strongSelf emitCurrentScreenInfo];
    }];

    _screenParamsObserver = [nc addObserverForName:NSApplicationDidChangeScreenParametersNotification
                                            object:nil
                                             queue:[NSOperationQueue mainQueue]
                                        usingBlock:^(__unused NSNotification *note) {
        LantorTouchBridge *strongSelf = weakSelf;
        if (!strongSelf) return;
        [strongSelf emitCurrentScreenInfo];
    }];

    _closeObserver = [nc addObserverForName:NSWindowWillCloseNotification
                                     object:window
                                      queue:[NSOperationQueue mainQueue]
                                 usingBlock:^(__unused NSNotification *note) {
        LantorTouchBridge *strongSelf = weakSelf;
        if (!strongSelf) return;
        [strongSelf teardown];
    }];

    NSView *targetView = _webView ?: window.contentView;
    if (targetView) {
        _touchObserver = [[LantorDirectTouchObserver alloc] initWithBridge:self];
        [targetView addGestureRecognizer:_touchObserver];
    }

    NSEventMask mask = NSEventMaskDirectTouch
        | NSEventMaskGesture
        | NSEventMaskLeftMouseDown
        | NSEventMaskRightMouseDown
        | NSEventMaskMouseMoved
        | NSEventMaskScrollWheel;

    _eventMonitor = [NSEvent addLocalMonitorForEventsMatchingMask:mask
                                                          handler:^NSEvent *(NSEvent *event) {
        LantorTouchBridge *strongSelf = weakSelf;
        if (strongSelf) {
            [strongSelf handleEvent:event];
        }
        return event;
    }];
}

- (NSPoint)cssPointForTouch:(NSTouch *)touch inView:(NSView *)view {
    if (!view) return NSZeroPoint;
    NSPoint local = [touch locationInView:view];
    CGFloat x = local.x;
    CGFloat y = view.isFlipped ? local.y : (view.bounds.size.height - local.y);
    // Tauri's macOS TitleBarStyle::Visible uses NSWindowStyleMaskFullSizeContentView,
    // so WKWebView.bounds includes the 32pt titlebar while the CSS viewport starts
    // below safeAreaInsets.top. Subtracting safeAreaInsets aligns native touch points
    // 1:1 with DOM clientX / clientY coordinates.
    if (@available(macOS 11.0, *)) {
        NSEdgeInsets insets = view.safeAreaInsets;
        x -= insets.left;
        y -= insets.top;
    }
    return NSMakePoint(x, y);
}

- (void)handleDirectTouchEvent:(NSEvent *)event {
    NSWindow *window = _window;
    NSView *view = _webView ?: window.contentView;
    if (!window || !view || !event) return;

    // Deduplicate when both the NSEvent local monitor and LantorDirectTouchObserver
    // see the exact same NSEvent instance synchronously during sendEvent:.
    uintptr_t eventPtr = (uintptr_t)event;
    NSTimeInterval eventTs = event.timestamp;
    if (eventPtr == _lastDirectEventPtr && eventTs == _lastDirectEventTimestamp) {
        return;
    }

    // Pass `inView:nil` first so multi-finger touches spanning WKWebView subviews
    // (e.g. WKFlippedView) are all returned together rather than filtered to one view.
    NSSet<NSTouch *> *rawTouches = [event touchesMatchingPhase:NSTouchPhaseAny inView:nil];
    if (rawTouches.count == 0) {
        rawTouches = [event allTouches];
    }

    NSMutableArray<NSTouch *> *directTouches = [NSMutableArray arrayWithCapacity:rawTouches.count];
    NSPoint activePoints[LANTOR_MAX_TRACKED_ACTIVE_TOUCHES];
    uint32_t activePointCount = 0;
    uint32_t activeCount = 0;
    BOOL hasBegan = NO;
    BOOL hasMoved = NO;
    BOOL hasEnded = NO;
    BOOL hasCancelled = NO;
    double sumX = 0.0;
    double sumY = 0.0;

    for (NSTouch *touch in rawTouches) {
        if (touch.type != NSTouchTypeDirect) continue;
        [directTouches addObject:touch];
        NSTouchPhase p = touch.phase;
        if (p & NSTouchPhaseTouching) {
            activeCount += 1;
            NSPoint pt = [self cssPointForTouch:touch inView:view];
            if (activePointCount < LANTOR_MAX_TRACKED_ACTIVE_TOUCHES) {
                activePoints[activePointCount] = pt;
                activePointCount += 1;
            }
            sumX += pt.x;
            sumY += pt.y;
        }
        if (p & NSTouchPhaseBegan) hasBegan = YES;
        if (p & NSTouchPhaseMoved) hasMoved = YES;
        if (p & NSTouchPhaseEnded) hasEnded = YES;
        if (p & NSTouchPhaseCancelled) hasCancelled = YES;
    }

    if (directTouches.count == 0) return;

    _lastDirectEventPtr = eventPtr;
    _lastDirectEventTimestamp = eventTs;

    double nowMs = lantor_now_ms();
    uint32_t displayId = lantor_display_id_for_screen(window.screen);
    if (_activeDirectTouchCount == 0 && activeCount > 0) {
        _touchSequenceStartMs = nowMs;
    }
    _activeDirectTouchCount = activeCount;
    _lastDirectTouchMs = nowMs;
    [self setTouchMode:YES displayId:displayId];

    // Multi-finger gesture recognition directly from NSTouchTypeDirect touches.
    if (hasCancelled || activeCount > 3) {
        _threeTapArmed = NO;
    }
    if (activeCount == 2 || activeCount == 3) {
        NSPoint centroid = NSMakePoint(sumX / (double)activeCount, sumY / (double)activeCount);
        if (activeCount == 3 && activePointCount == 3) {
            double spread = 0.0;
            for (uint32_t i = 0; i < 3; i += 1) {
                spread += hypot(activePoints[i].x - centroid.x, activePoints[i].y - centroid.y);
            }
            spread /= 3.0;
            if (_threeTapStartMs < 0.0) {
                if (!_multiGestureFired
                    && !hasCancelled
                    && _touchSequenceStartMs >= 0.0
                    && (nowMs - _touchSequenceStartMs) <= kThreeFingerTapOnsetWindowMs) {
                    _threeTapArmed = YES;
                    _threeTapStartMs = nowMs;
                    _threeTapOrigin = centroid;
                    _threeTapOriginSpread = spread;
                }
            } else if (_threeTapArmed) {
                double drift = hypot(centroid.x - _threeTapOrigin.x, centroid.y - _threeTapOrigin.y);
                if (drift > kThreeFingerTapMaxDriftPt
                    || fabs(spread - _threeTapOriginSpread) > kThreeFingerTapMaxSpreadDeltaPt
                    || _multiGestureFired) {
                    _threeTapArmed = NO;
                }
            }
        }
        if (_multiGestureFingerCount != activeCount) {
            _multiGestureFingerCount = activeCount;
            _multiGestureOrigin = centroid;
            _multiGestureFired = NO;
        } else if (!_multiGestureFired) {
            double dx = centroid.x - _multiGestureOrigin.x;
            double dy = centroid.y - _multiGestureOrigin.y;
            double absDx = fabs(dx);
            double absDy = fabs(dy);
            if (activeCount == 2
                && lantor_touch_swipe_navigation_enabled()
                && absDx >= kTwoFingerSwipeThresholdPt
                && absDx > absDy * kGestureAxisRatio) {
                _multiGestureFired = YES;
                _threeTapArmed = NO;
                if (_callbacks.on_multi_touch_gesture) {
                    _callbacks.on_multi_touch_gesture(
                        _ctx,
                        LANTOR_GESTURE_TWO_FINGER_SWIPE,
                        dx > 0 ? LANTOR_DIR_RIGHT : LANTOR_DIR_LEFT
                    );
                }
            } else if (activeCount == 3
                       && absDy >= kThreeFingerSwipeThresholdPt
                       && absDy > absDx * kGestureAxisRatio) {
                _multiGestureFired = YES;
                _threeTapArmed = NO;
                if (_callbacks.on_multi_touch_gesture) {
                    _callbacks.on_multi_touch_gesture(
                        _ctx,
                        LANTOR_GESTURE_THREE_FINGER_SWIPE,
                        dy > 0 ? LANTOR_DIR_DOWN : LANTOR_DIR_UP
                    );
                }
            }
        }
    } else if (activeCount == 0) {
        if (_threeTapArmed
            && !hasCancelled
            && !_multiGestureFired
            && _threeTapStartMs >= 0.0
            && (nowMs - _threeTapStartMs) <= kThreeFingerTapMaxDurationMs) {
            if (_callbacks.on_multi_touch_gesture) {
                _callbacks.on_multi_touch_gesture(
                    _ctx,
                    LANTOR_GESTURE_THREE_FINGER_TAP,
                    LANTOR_DIR_NONE
                );
            }
        }
        _multiGestureFingerCount = 0;
        _multiGestureFired = NO;
        _touchSequenceStartMs = -1.0;
        _threeTapArmed = NO;
        _threeTapStartMs = -1.0;
    }

    BOOL streamMoves = atomic_load(&_streamMovesEnabled) != 0;
    BOOL isDiscrete = hasBegan || hasEnded || hasCancelled;
    if (!isDiscrete && (!streamMoves || !hasMoved)) {
        return;
    }

    if (!_callbacks.on_direct_touch) return;

    LantorDirectTouchPointC points[LANTOR_MAX_TOUCH_POINTS_PER_CALLBACK];
    uint32_t pointCount = 0;

    for (NSTouch *touch in directTouches) {
        if (pointCount >= LANTOR_MAX_TOUCH_POINTS_PER_CALLBACK) break;
        uint64_t identityHash = (uint64_t)[(id<NSObject>)touch.identity hash];
        if (streamMoves && [event respondsToSelector:@selector(coalescedTouchesForTouch:)]) {
            NSArray<NSTouch *> *coalesced = [event coalescedTouchesForTouch:touch];
            if (coalesced.count > 0) {
                NSUInteger total = coalesced.count;
                for (NSUInteger i = 0; i < total && pointCount < LANTOR_MAX_TOUCH_POINTS_PER_CALLBACK; i += 1) {
                    NSTouch *sample = coalesced[i];
                    NSPoint pt = [self cssPointForTouch:sample inView:view];
                    points[pointCount].identity_hash = identityHash;
                    points[pointCount].x = pt.x;
                    points[pointCount].y = pt.y;
                    points[pointCount].phase = lantor_map_touch_phase(sample.phase);
                    points[pointCount].coalesced = (i + 1 < total) ? 1 : 0;
                    pointCount += 1;
                }
                continue;
            }
        }
        NSPoint pt = [self cssPointForTouch:touch inView:view];
        points[pointCount].identity_hash = identityHash;
        points[pointCount].x = pt.x;
        points[pointCount].y = pt.y;
        points[pointCount].phase = lantor_map_touch_phase(touch.phase);
        points[pointCount].coalesced = 0;
        pointCount += 1;
    }

    uint8_t summaryPhase = hasBegan
        ? LANTOR_TOUCH_PHASE_BEGAN
        : hasCancelled
            ? LANTOR_TOUCH_PHASE_CANCELLED
            : hasEnded
                ? LANTOR_TOUCH_PHASE_ENDED
                : LANTOR_TOUCH_PHASE_MOVED;

    _callbacks.on_direct_touch(
        _ctx,
        summaryPhase,
        activeCount,
        displayId,
        points,
        pointCount,
        nowMs
    );
}

- (void)handleEvent:(NSEvent *)event {
    NSWindow *window = _window;
    if (!window) return;

    if (event.type == NSEventTypeDirectTouch || event.type == NSEventTypeGesture) {
        if (event.window && event.window != window) return;
        if (!event.window && !window.isKeyWindow) return;
        [self handleDirectTouchEvent:event];
        return;
    }

    if (event.window != window) return;

    // Touch-synthesized mouse/scroll events carry NSEventSubtypeTouch or arrive
    // while fingers are touching or right after a direct touch ended.
    if (event.subtype == NSEventSubtypeTouch) return;
    double nowMs = lantor_now_ms();
    if (_activeDirectTouchCount > 0 || (nowMs - _lastDirectTouchMs) < kTouchSynthesisWindowMs) {
        return;
    }

    if (!_inTouchMode) return;

    if (event.type == NSEventTypeMouseMoved) {
        NSPoint loc = event.locationInWindow;
        if (!_hasPointerOrigin) {
            _hasPointerOrigin = YES;
            _pointerOrigin = loc;
            return;
        }
        double dist = hypot(loc.x - _pointerOrigin.x, loc.y - _pointerOrigin.y);
        if (dist < kPointerMoveResetThresholdPt) return;
    }

    uint32_t displayId = lantor_display_id_for_screen(window.screen);
    [self setTouchMode:NO displayId:displayId];
}

- (void)teardown {
    if (_touchObserver) {
        NSView *targetView = _webView ?: _window.contentView;
        if (targetView) {
            [targetView removeGestureRecognizer:_touchObserver];
        }
        _touchObserver = nil;
    }
    if (_eventMonitor) {
        [NSEvent removeMonitor:_eventMonitor];
        _eventMonitor = nil;
    }
    NSNotificationCenter *nc = [NSNotificationCenter defaultCenter];
    if (_screenObserver) {
        [nc removeObserver:_screenObserver];
        _screenObserver = nil;
    }
    if (_screenParamsObserver) {
        [nc removeObserver:_screenParamsObserver];
        _screenParamsObserver = nil;
    }
    if (_closeObserver) {
        [nc removeObserver:_closeObserver];
        _closeObserver = nil;
    }
}

- (void)dealloc {
    [self teardown];
}

@end

void *lantor_touch_bridge_install(
    void *ns_window_ptr,
    void *wk_webview_ptr,
    void *ctx,
    LantorTouchCallbacksC callbacks
) {
    if (!ns_window_ptr) return NULL;
    NSWindow *window = (__bridge NSWindow *)ns_window_ptr;
    NSView *webView = wk_webview_ptr ? (__bridge NSView *)wk_webview_ptr : window.contentView;
    LantorTouchBridge *bridge = [[LantorTouchBridge alloc] initWithWindow:window
                                                                  webView:webView
                                                                      ctx:ctx
                                                                callbacks:callbacks];
    if (!bridge) return NULL;
    return (void *)CFBridgingRetain(bridge);
}

void lantor_touch_bridge_set_stream_moves(void *handle, uint8_t enabled) {
    if (!handle) return;
    LantorTouchBridge *bridge = (__bridge LantorTouchBridge *)handle;
    [bridge setStreamMovesEnabled:(enabled != 0)];
}

void lantor_touch_bridge_uninstall(void *handle) {
    if (!handle) return;
    LantorTouchBridge *bridge = (LantorTouchBridge *)CFBridgingRelease(handle);
    [bridge teardown];
}

typedef void (*LantorSnapshotCompletionFn)(
    void *ctx,
    const uint8_t *png_bytes,
    size_t png_len,
    const char *error_utf8
);

void lantor_capture_webview_snapshot(
    void *wk_webview_ptr,
    void *ctx,
    LantorSnapshotCompletionFn completion
) {
    if (!completion) return;
    if (!wk_webview_ptr) {
        completion(ctx, NULL, 0, "WKWebView pointer is null");
        return;
    }
    WKWebView *webView = (__bridge WKWebView *)wk_webview_ptr;
    CGRect bounds = webView.bounds;
    CGFloat visibleWidth = bounds.size.width;
    CGFloat visibleHeight = bounds.size.height;
    if (@available(macOS 11.0, *)) {
        NSEdgeInsets insets = webView.safeAreaInsets;
        visibleWidth -= (insets.left + insets.right);
        visibleHeight -= (insets.top + insets.bottom);
    }
    WKSnapshotConfiguration *config = [[WKSnapshotConfiguration alloc] init];
    // Under Tauri's default macOS TitleBarStyle::Visible (NSWindowStyleMaskFullSizeContentView),
    // WKWebView.bounds includes the titlebar while the CSS viewport is inset by safeAreaInsets.
    // Capturing CGRectNull returns the full bounds with a dead bottom strip equal to the titlebar
    // height, which squashes the backdrop upward; (0, 0, visibleWidth, visibleHeight) captures
    // the exact 1:1 CSS viewport.
    if (visibleWidth > 0.0 && visibleHeight > 0.0) {
        config.rect = CGRectMake(0.0, 0.0, visibleWidth, visibleHeight);
    } else {
        config.rect = CGRectNull;
    }
    if ([config respondsToSelector:@selector(setAfterScreenUpdates:)]) {
        config.afterScreenUpdates = YES;
    }
    [webView takeSnapshotWithConfiguration:config
                         completionHandler:^(NSImage * _Nullable image, NSError * _Nullable error) {
        if (error || !image) {
            const char *msg = error.localizedDescription.UTF8String ?: "Failed to capture WebView snapshot";
            completion(ctx, NULL, 0, msg);
            return;
        }
        CGImageRef cgImage = [image CGImageForProposedRect:NULL context:nil hints:nil];
        if (!cgImage) {
            completion(ctx, NULL, 0, "Failed to extract CGImage from WebView snapshot");
            return;
        }
        NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithCGImage:cgImage];
        NSData *png = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
        if (!png || png.length == 0) {
            completion(ctx, NULL, 0, "Failed to encode WebView snapshot as PNG");
            return;
        }
        completion(ctx, (const uint8_t *)png.bytes, (size_t)png.length, NULL);
    }];
}
