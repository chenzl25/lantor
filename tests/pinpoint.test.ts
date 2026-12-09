import assert from "node:assert/strict";
import test from "node:test";
import {
  PINPOINT_LIVE_DEFAULTS_STORAGE_KEY,
  annotationBadgeAnchor,
  annotationBounds,
  annotationInspectPoint,
  computeSnapshotCompositeRect,
  formatPinpointMessage,
  isCursorWarpJump,
  loadPinpointLiveDefaults,
  pinpointNumberBadge,
  resolveInitialPinpointTarget,
  savePinpointLiveDefaults,
  simplifyStrokePoints,
  type PinpointAnnotation,
  type PinpointContextSnapshot,
} from "../src/pinpoint.ts";
import { isImeComposing } from "../src/input-utils.ts";

test("simplifyStrokePoints preserves endpoints and filters dense jitter", () => {
  const simplified = simplifyStrokePoints(
    [
      { x: 10, y: 10 },
      { x: 10.5, y: 10.5 },
      { x: 11, y: 11 },
      { x: 20, y: 10 },
      { x: 20.4, y: 10.2 },
      { x: 35, y: 25 },
    ],
    3,
  );
  assert.deepEqual(simplified, [
    { x: 10, y: 10 },
    { x: 20, y: 10 },
    { x: 35, y: 25 },
  ]);
});

test("annotation anchors and inspect points match tool semantics", () => {
  const arrow: PinpointAnnotation = {
    id: "a1",
    tool: "arrow",
    color: "#ff3b30",
    points: [{ x: 100, y: 200 }, { x: 260, y: 140 }],
  };
  assert.deepEqual(annotationInspectPoint(arrow), { x: 260, y: 140 });
  assert.deepEqual(annotationBadgeAnchor(arrow), { x: 100, y: 200 });

  const rect: PinpointAnnotation = {
    id: "r1",
    tool: "rect",
    color: "#0a84ff",
    points: [{ x: 300, y: 180 }, { x: 120, y: 80 }],
  };
  assert.deepEqual(annotationBounds(rect), { x: 120, y: 80, width: 180, height: 100 });
  assert.deepEqual(annotationInspectPoint(rect), { x: 210, y: 130 });
  assert.deepEqual(annotationBadgeAnchor(rect), { x: 120, y: 80 });

  const pen: PinpointAnnotation = {
    id: "p1",
    tool: "pen",
    color: "#ff9f0a",
    points: [{ x: 50, y: 90 }, { x: 75, y: 40 }, { x: 95, y: 85 }],
  };
  assert.deepEqual(annotationBadgeAnchor(pen), { x: 75, y: 40 });
  assert.equal(pinpointNumberBadge(0), "①");
  assert.equal(pinpointNumberBadge(20), "#21");
});

test("formatPinpointMessage formats live-ui metadata, DOM overflow diagnostics, and deduplicates @agent", () => {
  const context: PinpointContextSnapshot = {
    mode: "live-ui",
    channelName: "lantor-dev",
    channelId: "ch-1",
    threadRootId: null,
    activeTab: "chat",
    theme: "dark",
    inputMode: "touch",
    viewport: { width: 1440, height: 900, dpr: 2 },
    snapshotKind: "native",
  };
  const annotations: PinpointAnnotation[] = [
    {
      id: "m1",
      tool: "pen",
      color: "#ff3b30",
      points: [{ x: 300, y: 110 }, { x: 380, y: 145 }],
      target: {
        selector: "button.github-inbox-open-toggle",
        tag: "button",
        label: "Open only",
        rect: { x: 312, y: 118, width: 88, height: 32 },
        surface: "GitHub inbox",
        overflowX: true,
      },
    },
    {
      id: "m2",
      tool: "pin",
      color: "#0a84ff",
      points: [{ x: 600, y: 420 }],
      target: null,
    },
  ];

  const withAddedMention = formatPinpointMessage({
    note: "Increase horizontal padding here",
    mentionHandle: "Pedro",
    annotations,
    context,
  });
  assert.equal(
    withAddedMention,
    [
      "@Pedro Increase horizontal padding here",
      "",
      "**Pinpoint UI** · `#lantor-dev` · `chat` · `1440×900@2x` · `dark` · `touch`",
      '- **①** `button.github-inbox-open-toggle` · "Open only" · `GitHub inbox` · `312,118 88×32` · `overflow-x`',
      "- **②** `pin` at `600,420`",
    ].join("\n"),
  );

  // If the note already mentions @Pedro, do not duplicate it.
  const deduplicated = formatPinpointMessage({
    note: "Hey @pedro fix this spacing",
    mentionHandle: "@Pedro",
    annotations: [],
    context,
  });
  assert.ok(deduplicated.startsWith("Hey @pedro fix this spacing\n"));
});

test("isCursorWarpJump detects macOS 27 pre-warp mouse jumps without flagging normal drags", () => {
  // Stale cursor at (665, 195) jumping to finger at (1140, 140) 14ms after pointerdown -> warp jump!
  assert.equal(isCursorWarpJump({ x: 665, y: 195 }, { x: 1140, y: 140 }, 14), true);
  // Smaller 89px warp right after touch onset -> warp jump!
  assert.equal(isCursorWarpJump({ x: 415, y: 240 }, { x: 485, y: 295 }, 24), true);
  // Normal mouse drag step (18px in 12ms) -> NOT a warp jump.
  assert.equal(isCursorWarpJump({ x: 400, y: 300 }, { x: 418, y: 302 }, 12), false);
  // Slow drag after 220ms pause -> NOT a warp jump.
  assert.equal(isCursorWarpJump({ x: 400, y: 300 }, { x: 520, y: 300 }, 220), false);
});

test("formatPinpointMessage formats image annotation mode concisely", () => {
  const msg = formatPinpointMessage({
    note: "",
    mentionHandle: "arch",
    annotations: [
      { id: "i1", tool: "arrow", color: "#ff3b30", points: [{ x: 20, y: 30 }, { x: 100, y: 90 }] },
      { id: "i2", tool: "rect", color: "#30d158", points: [{ x: 150, y: 150 }, { x: 260, y: 240 }] },
    ],
    context: {
      mode: "image",
      theme: "light",
      inputMode: "pointer",
      viewport: { width: 1280, height: 800, dpr: 1 },
      imageName: "preview-card.png",
      snapshotKind: "image",
    },
  });
  assert.equal(
    msg,
    "@arch Annotated image feedback\n\n**Pinpoint Image** · `preview-card.png` · 2 annotations · `1280×800`",
  );
});

test("computeSnapshotCompositeRect stays 1:1 on exact snapshots and crops extra bottom strip without squashing", () => {
  const exact = computeSnapshotCompositeRect(3024, 1832, 1512, 916);
  assert.deepEqual(exact, {
    srcWidth: 3024,
    srcHeight: 1832,
    scaleX: 2,
    scaleY: 2,
  });

  // Simulates macOS FullSizeContentView returning 32pt extra height (64px @2x) below the 916pt viewport.
  const extraBottom = computeSnapshotCompositeRect(3024, 1896, 1512, 916);
  assert.deepEqual(extraBottom, {
    srcWidth: 3024,
    srcHeight: 1832,
    scaleX: 2,
    scaleY: 2,
  });

  // Simulates window narrowing while Pinpoint is open: crops right edge cleanly instead of stretching.
  const narrowed = computeSnapshotCompositeRect(3024, 1832, 1200, 916);
  assert.deepEqual(narrowed, {
    srcWidth: 2400,
    srcHeight: 1832,
    scaleX: 2,
    scaleY: 2,
  });
});

test("formatPinpointMessage formats DM surfaces without leaking raw dm:<uuid> names", () => {
  const withLabel = formatPinpointMessage({
    note: "Fix avatar alignment",
    annotations: [],
    context: {
      mode: "live-ui",
      channelName: "dm:00000000-0000-4000-8000-000000000800",
      channelLabel: "DM · Pro-Neon (@Neon)",
      activeTab: "chat",
      theme: "light",
      inputMode: "pointer",
      viewport: { width: 1512, height: 916, dpr: 2 },
      snapshotKind: "native",
    },
  });
  assert.ok(withLabel.includes("`DM · Pro-Neon (@Neon)`"));
  assert.ok(!withLabel.includes("dm:0000"));

  const fallbackLabel = formatPinpointMessage({
    note: "Check DM spacing",
    annotations: [],
    context: {
      mode: "live-ui",
      channelName: "dm:00000000-0000-4000-8000-000000000800",
      activeTab: "chat",
      theme: "dark",
      inputMode: "pointer",
      viewport: { width: 1512, height: 916, dpr: 2 },
      snapshotKind: "native",
    },
  });
  assert.ok(fallbackLabel.includes("`DM`"));
  assert.ok(!fallbackLabel.includes("#dm:"));
});

test("isImeComposing catches WebKit Pinyin Enter confirmation (keyCode 229) and Process events", () => {
  assert.equal(isImeComposing({ key: "Enter", keyCode: 229, nativeEvent: { isComposing: false } }), true);
  assert.equal(isImeComposing({ key: "Enter", nativeEvent: { isComposing: false, keyCode: 229 } }), true);
  assert.equal(isImeComposing({ key: "Enter", keyCode: 13, nativeEvent: { isComposing: true } }), true);
  assert.equal(isImeComposing({ key: "Process", keyCode: 229, nativeEvent: { isComposing: false } }), true);
  assert.equal(isImeComposing({ key: "Enter", keyCode: 13, nativeEvent: { isComposing: false } }), false);
});

test("Pinpoint live defaults normalize, persist, clear, and survive malformed storage", () => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  };

  assert.deepEqual(loadPinpointLiveDefaults(storage), { channelId: null, mentionHandle: null });

  const saved = savePinpointLiveDefaults({ channelId: " ch-dev ", mentionHandle: "@Pedro " }, storage);
  assert.deepEqual(saved, { channelId: "ch-dev", mentionHandle: "Pedro" });
  assert.deepEqual(loadPinpointLiveDefaults(storage), { channelId: "ch-dev", mentionHandle: "Pedro" });

  // Clearing both values removes the storage key completely.
  savePinpointLiveDefaults({ channelId: null, mentionHandle: "" }, storage);
  assert.equal(store.has(PINPOINT_LIVE_DEFAULTS_STORAGE_KEY), false);
  assert.deepEqual(loadPinpointLiveDefaults(storage), { channelId: null, mentionHandle: null });

  // Corrupted JSON falls back cleanly.
  store.set(PINPOINT_LIVE_DEFAULTS_STORAGE_KEY, "{not-valid-json");
  assert.deepEqual(loadPinpointLiveDefaults(storage), { channelId: null, mentionHandle: null });
});

test("resolveInitialPinpointTarget applies saved defaults to live-ui only and falls back safely", () => {
  const channels = [{ id: "ch-vllm" }, { id: "ch-lantor" }];
  const agents = [{ handle: "Pedro" }, { handle: "arch" }];
  const saved = { channelId: "ch-lantor", mentionHandle: "pedro" };

  // Live UI from #vllm-dev thread applies saved #lantor-dev + @Pedro (canonical casing).
  assert.deepEqual(
    resolveInitialPinpointTarget({
      mode: "live-ui",
      activeChannel: { id: "ch-vllm" },
      activeThreadRootId: "thread-1",
      channels,
      agents,
      defaults: saved,
    }),
    { destinationKey: "channel:ch-lantor", mentionHandle: "Pedro" },
  );

  // Image Lightbox ignores Live UI defaults and stays anchored to the current thread.
  assert.deepEqual(
    resolveInitialPinpointTarget({
      mode: "image",
      activeChannel: { id: "ch-vllm" },
      activeThreadRootId: "thread-1",
      channels,
      agents,
      defaults: saved,
    }),
    { destinationKey: "thread:ch-vllm:thread-1", mentionHandle: "" },
  );

  // Deleted default channel / agent falls back cleanly to active surface + no mention.
  assert.deepEqual(
    resolveInitialPinpointTarget({
      mode: "live-ui",
      activeChannel: { id: "ch-vllm" },
      activeThreadRootId: null,
      channels,
      agents,
      defaults: { channelId: "ch-deleted", mentionHandle: "deleted" },
    }),
    { destinationKey: "channel:ch-vllm", mentionHandle: "" },
  );
});
