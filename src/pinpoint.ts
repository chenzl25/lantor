// Pinpoint UI ("指哪改哪") pure annotation engine, DOM inspector, Retina canvas
// compositor, and structured message formatter.
import { createContext, useContext, useSyncExternalStore } from "react";
import { formatChannelNameLabel } from "./ui-utils";

export type PinpointTool = "pen" | "arrow" | "rect" | "pin";
export type PinpointMode = "live-ui" | "image";

export type PinpointColorOption = {
  id: string;
  label: string;
  hex: string;
};

export const PINPOINT_COLORS: readonly PinpointColorOption[] = [
  { id: "crimson", label: "Red", hex: "#ff3b30" },
  { id: "amber", label: "Amber", hex: "#ff9f0a" },
  { id: "azure", label: "Blue", hex: "#0a84ff" },
  { id: "emerald", label: "Green", hex: "#30d158" },
] as const;

export const DEFAULT_PINPOINT_COLOR = PINPOINT_COLORS[0].hex;

export type PinpointPoint = {
  x: number;
  y: number;
};

export type PinpointRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type PinpointTargetInfo = {
  selector: string;
  tag: string;
  label: string;
  rect: PinpointRect;
  surface?: string;
  overflowX?: boolean;
  overflowY?: boolean;
};

export type PinpointAnnotation = {
  id: string;
  tool: PinpointTool;
  color: string;
  points: PinpointPoint[];
  target?: PinpointTargetInfo | null;
};

export type PinpointContextSnapshot = {
  mode: PinpointMode;
  channelName?: string;
  /** Human-readable channel or DM label (e.g. `#lantor-dev` or `DM · Pro-Neon (@Neon)`). */
  channelLabel?: string;
  channelId?: string | null;
  threadRootId?: string | null;
  activeTab?: string;
  theme: "light" | "dark";
  inputMode: string;
  viewport: {
    width: number;
    height: number;
    dpr: number;
  };
  imageName?: string;
  snapshotKind: "native" | "schematic" | "image";
};

export type SnapshotCompositeRect = {
  srcWidth: number;
  srcHeight: number;
  scaleX: number;
  scaleY: number;
};

/**
 * Mirrors `.pinpoint-snapshot-backdrop` (`object-fit: cover; object-position: left top`)
 * when compositing a native WebView snapshot onto an export canvas so any extra
 * bottom/right strip is cropped cleanly instead of vertically squashing the UI.
 */
export function computeSnapshotCompositeRect(
  naturalWidth: number,
  naturalHeight: number,
  viewportWidth: number,
  viewportHeight: number,
): SnapshotCompositeRect {
  const safeNatW = Math.max(1, naturalWidth);
  const safeNatH = Math.max(1, naturalHeight);
  const safeVpW = Math.max(1, viewportWidth);
  const safeVpH = Math.max(1, viewportHeight);
  const coverScale = Math.max(safeVpW / safeNatW, safeVpH / safeNatH);
  const srcWidth = Math.max(1, Math.min(safeNatW, Math.round(safeVpW / coverScale)));
  const srcHeight = Math.max(1, Math.min(safeNatH, Math.round(safeVpH / coverScale)));
  return {
    srcWidth,
    srcHeight,
    scaleX: srcWidth / safeVpW,
    scaleY: srcHeight / safeVpH,
  };
}

export type PinpointTriggerValue = {
  openPinpointLive: () => void;
  openPinpointImage: (src: string, alt: string) => void;
};

export const PinpointContext = createContext<PinpointTriggerValue | null>(null);

export function usePinpointTrigger(): PinpointTriggerValue | null {
  return useContext(PinpointContext);
}

export const PINPOINT_LIVE_DEFAULTS_STORAGE_KEY = "lantor:pinpoint-live-defaults:v1";

export type PinpointLiveDefaults = {
  /** Saved default channel or DM ID for Live UI (`⌘⇧P`), or `null` to follow the active surface. */
  channelId: string | null;
  /** Saved default `@agent` handle for Live UI (`⌘⇧P`), or `null` for no default mention. */
  mentionHandle: string | null;
};

const EMPTY_PINPOINT_LIVE_DEFAULTS: PinpointLiveDefaults = Object.freeze({
  channelId: null,
  mentionHandle: null,
});

function normalizePinpointLiveDefaults(input: Partial<PinpointLiveDefaults> | null | undefined): PinpointLiveDefaults {
  const channelId = typeof input?.channelId === "string" ? input.channelId.trim() || null : null;
  const rawHandle = typeof input?.mentionHandle === "string"
    ? input.mentionHandle.trim().replace(/^@+/, "")
    : "";
  const mentionHandle = rawHandle || null;
  if (!channelId && !mentionHandle) return EMPTY_PINPOINT_LIVE_DEFAULTS;
  return { channelId, mentionHandle };
}

function parsePinpointLiveDefaults(raw: string | null): PinpointLiveDefaults {
  if (!raw) return EMPTY_PINPOINT_LIVE_DEFAULTS;
  try {
    const parsed = JSON.parse(raw) as Partial<PinpointLiveDefaults> | null;
    if (!parsed || typeof parsed !== "object") return EMPTY_PINPOINT_LIVE_DEFAULTS;
    return normalizePinpointLiveDefaults(parsed);
  } catch {
    return EMPTY_PINPOINT_LIVE_DEFAULTS;
  }
}

let cachedRawDefaults: string | null = null;
let cachedParsedDefaults: PinpointLiveDefaults = EMPTY_PINPOINT_LIVE_DEFAULTS;
const pinpointDefaultsListeners = new Set<() => void>();

function notifyPinpointDefaultsListeners() {
  for (const listener of pinpointDefaultsListeners) {
    listener();
  }
}

export function loadPinpointLiveDefaults(storage?: Pick<Storage, "getItem"> | null): PinpointLiveDefaults {
  const target = storage === undefined
    ? (typeof window !== "undefined" ? window.localStorage : null)
    : storage;
  if (!target) return EMPTY_PINPOINT_LIVE_DEFAULTS;
  let raw: string | null = null;
  try {
    raw = target.getItem(PINPOINT_LIVE_DEFAULTS_STORAGE_KEY);
  } catch {
    return EMPTY_PINPOINT_LIVE_DEFAULTS;
  }
  if (storage !== undefined) {
    return parsePinpointLiveDefaults(raw);
  }
  if (raw !== cachedRawDefaults) {
    cachedRawDefaults = raw;
    cachedParsedDefaults = parsePinpointLiveDefaults(raw);
  }
  return cachedParsedDefaults;
}

export function savePinpointLiveDefaults(
  next: Partial<PinpointLiveDefaults>,
  storage?: Pick<Storage, "setItem" | "removeItem"> | null,
): PinpointLiveDefaults {
  const normalized = normalizePinpointLiveDefaults(next);
  const target = storage === undefined
    ? (typeof window !== "undefined" ? window.localStorage : null)
    : storage;
  const serialized = normalized.channelId || normalized.mentionHandle
    ? JSON.stringify(normalized)
    : null;
  if (target) {
    try {
      if (serialized) {
        target.setItem(PINPOINT_LIVE_DEFAULTS_STORAGE_KEY, serialized);
      } else {
        target.removeItem(PINPOINT_LIVE_DEFAULTS_STORAGE_KEY);
      }
    } catch {
      // Session state still updates even if localStorage is unavailable.
    }
  }
  if (storage === undefined) {
    cachedRawDefaults = serialized;
    cachedParsedDefaults = normalized;
    notifyPinpointDefaultsListeners();
  }
  return normalized;
}

function subscribePinpointLiveDefaults(listener: () => void): () => void {
  pinpointDefaultsListeners.add(listener);
  if (typeof window === "undefined") {
    return () => {
      pinpointDefaultsListeners.delete(listener);
    };
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== PINPOINT_LIVE_DEFAULTS_STORAGE_KEY) return;
    listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    pinpointDefaultsListeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function usePinpointLiveDefaults(): PinpointLiveDefaults {
  return useSyncExternalStore(
    subscribePinpointLiveDefaults,
    () => loadPinpointLiveDefaults(),
    () => EMPTY_PINPOINT_LIVE_DEFAULTS,
  );
}

export type ResolveInitialPinpointTargetInput = {
  mode: PinpointMode;
  activeChannel: { id: string } | null;
  activeThreadRootId: string | null;
  channels: readonly { id: string }[];
  agents: readonly { handle: string }[];
  defaults: PinpointLiveDefaults;
  fallbackDestinationKey?: string;
};

/**
 * Resolves the initial destination key and `@agent` handle when Pinpoint opens.
 * Saved defaults apply exclusively to Live UI (`⌘⇧P`) captures so Image Lightbox
 * annotations stay anchored to the thread/channel where the image lives.
 */
export function resolveInitialPinpointTarget({
  mode,
  activeChannel,
  activeThreadRootId,
  channels,
  agents,
  defaults,
  fallbackDestinationKey = "",
}: ResolveInitialPinpointTargetInput): { destinationKey: string; mentionHandle: string } {
  const activeKey = activeChannel && activeThreadRootId
    ? `thread:${activeChannel.id}:${activeThreadRootId}`
    : activeChannel
      ? `channel:${activeChannel.id}`
      : (channels[0] ? `channel:${channels[0].id}` : fallbackDestinationKey);

  if (mode !== "live-ui") {
    return { destinationKey: activeKey, mentionHandle: "" };
  }

  const savedChannel = defaults.channelId
    ? channels.find((ch) => ch.id === defaults.channelId) ?? null
    : null;
  const destinationKey = savedChannel ? `channel:${savedChannel.id}` : activeKey;

  const savedHandle = defaults.mentionHandle?.toLowerCase() ?? "";
  const matchedAgent = savedHandle
    ? agents.find((agent) => agent.handle.toLowerCase() === savedHandle) ?? null
    : null;

  return {
    destinationKey,
    mentionHandle: matchedAgent?.handle ?? "",
  };
}

const CIRCLED_NUMBERS = ["①", "②", "③", "④", "⑤", "⑥", "⑦", "⑧", "⑨", "⑩", "⑪", "⑫", "⑬", "⑭", "⑮", "⑯", "⑰", "⑱", "⑲", "⑳"];

export function pinpointNumberBadge(index: number): string {
  return CIRCLED_NUMBERS[index] ?? `#${index + 1}`;
}

/**
 * Detects macOS 27 WKWebView's touch-to-mouse pre-warp jump where a synthesized
 * `pointerdown` (`pointerType === "mouse"`) lands at the previous cursor location
 * and the very first move/up sample teleports straight to the finger contact point.
 */
export function isCursorWarpJump(
  start: PinpointPoint,
  next: PinpointPoint,
  elapsedMs: number,
  minDistancePx = 42,
  maxWindowMs = 140,
): boolean {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs > maxWindowMs) return false;
  return Math.hypot(next.x - start.x, next.y - start.y) >= minDistancePx;
}

export function simplifyStrokePoints(
  points: readonly PinpointPoint[],
  minDistance = 2.2,
): PinpointPoint[] {
  if (points.length <= 2) return points.map((point) => ({ x: point.x, y: point.y }));
  const result: PinpointPoint[] = [{ x: points[0].x, y: points[0].y }];
  const minDistSq = minDistance * minDistance;
  for (let i = 1; i < points.length - 1; i++) {
    const prev = result[result.length - 1];
    const curr = points[i];
    const dx = curr.x - prev.x;
    const dy = curr.y - prev.y;
    if (dx * dx + dy * dy >= minDistSq) {
      result.push({ x: curr.x, y: curr.y });
    }
  }
  const last = points[points.length - 1];
  const prev = result[result.length - 1];
  if (last.x !== prev.x || last.y !== prev.y) {
    result.push({ x: last.x, y: last.y });
  }
  return result;
}

export function annotationBounds(annotation: Pick<PinpointAnnotation, "points">): PinpointRect {
  if (annotation.points.length === 0) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const point of annotation.points) {
    if (point.x < minX) minX = point.x;
    if (point.y < minY) minY = point.y;
    if (point.x > maxX) maxX = point.x;
    if (point.y > maxY) maxY = point.y;
  }
  return {
    x: minX,
    y: minY,
    width: Math.max(0, maxX - minX),
    height: Math.max(0, maxY - minY),
  };
}

/**
 * Returns the representative viewport point used to inspect the underlying DOM
 * element for an annotation: center of a circle/rect, tip of an arrow, or exact pin.
 */
export function annotationInspectPoint(annotation: Pick<PinpointAnnotation, "tool" | "points">): PinpointPoint | null {
  const { points, tool } = annotation;
  if (points.length === 0) return null;
  if (tool === "pin") return points[0];
  if (tool === "arrow") return points[points.length - 1];
  const bounds = annotationBounds(annotation);
  return {
    x: bounds.x + bounds.width / 2,
    y: bounds.y + bounds.height / 2,
  };
}

/**
 * Returns the visual anchor point where the numbered badge (`1`, `2`, ...) is drawn.
 */
export function annotationBadgeAnchor(annotation: Pick<PinpointAnnotation, "tool" | "points">): PinpointPoint {
  const { points, tool } = annotation;
  if (points.length === 0) return { x: 0, y: 0 };
  if (tool === "pin") return points[0];
  if (tool === "arrow") return points[0];
  if (tool === "rect") {
    const bounds = annotationBounds(annotation);
    return { x: bounds.x, y: bounds.y };
  }
  // For freehand pen strokes, place badge near the highest point (minimum y) so
  // it sits neatly at the top rim of a circle/underline without hiding the target.
  let best = points[0];
  for (const point of points) {
    if (point.y < best.y || (point.y === best.y && point.x < best.x)) {
      best = point;
    }
  }
  return best;
}

const TRANSIENT_CLASS_NAMES = new Set([
  "active",
  "selected",
  "focused",
  "hover",
  "open",
  "pending",
  "dragging",
  "tap-focused",
  "has-unread",
  "collapsed",
  "expanded",
  "visible",
  "hidden",
]);

const SURFACE_MATCHERS: readonly [string, string][] = [
  [".github-inbox-modal", "GitHub inbox"],
  [".needs-you-modal", "Needs you"],
  [".activity-feed-modal", "Activity feed"],
  [".saved-messages-modal", "Saved messages"],
  [".search-modal", "Search"],
  [".settings-modal", "Settings"],
  [".artifact-reader", "Artifact reader"],
  [".agent-detail-drawer", "Agent drawer"],
  [".thread-panel", "Thread panel"],
  [".sidebar", "Sidebar"],
  [".composer", "Composer"],
  [".conversation-head", "Channel header"],
  [".conversation", "Conversation"],
  [".mobile-bottom-nav", "Mobile nav"],
];

const INTERACTIVE_TAGS = new Set(["button", "a", "input", "textarea", "select", "summary", "label"]);
const SVG_DECORATIVE_TAGS = new Set(["svg", "path", "circle", "rect", "line", "polyline", "polygon", "g", "defs", "use"]);

function cleanTextSnippet(raw: string | null | undefined, maxLen = 48): string {
  if (!raw) return "";
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  return collapsed.length > maxLen ? `${collapsed.slice(0, maxLen - 1)}…` : collapsed;
}

function stableClassList(element: Element): string[] {
  return Array.from(element.classList)
    .filter((name) => name && !TRANSIENT_CLASS_NAMES.has(name) && !name.startsWith("lucide"))
    .slice(0, 2);
}

function selectorSegment(element: Element): string {
  const testId = element.getAttribute("data-testid");
  if (testId) return `[data-testid="${testId}"]`;
  const tag = element.tagName.toLowerCase();
  const id = element.getAttribute("id");
  if (id && !/^:r[0-9a-z]+:$/i.test(id) && id !== "root") {
    return `${tag}#${id}`;
  }
  const classes = stableClassList(element);
  return classes.length > 0 ? `${tag}.${classes.join(".")}` : tag;
}

function resolveSemanticElement(element: Element): Element {
  let current: Element | null = element;
  while (current && SVG_DECORATIVE_TAGS.has(current.tagName.toLowerCase())) {
    current = current.parentElement;
  }
  if (!current) return element;
  const interactive = current.closest("button, a[href], input, textarea, select, summary, [role='button'], [role='tab'], [role='menuitem']");
  if (interactive && !interactive.closest("[data-pinpoint-overlay]")) {
    return interactive;
  }
  return current;
}

function detectLantorSurface(element: Element): string | undefined {
  for (const [selector, name] of SURFACE_MATCHERS) {
    if (element.closest(selector)) return name;
  }
  return undefined;
}

/**
 * Inspects the real underlying DOM element at `(clientX, clientY)` beneath the
 * Pinpoint overlay. Temporarily lifts `inert` on underlying `document.body`
 * children and hides the overlay only for the synchronous `elementsFromPoint`
 * hit-test so Chromium and WebKit both inspect through modal backdrops cleanly.
 */
export function inspectElementAtViewportPoint(
  clientX: number,
  clientY: number,
): PinpointTargetInfo | null {
  if (typeof document === "undefined") return null;

  const overlayRoots = new Set<HTMLElement>();
  for (const node of Array.from(document.querySelectorAll<HTMLElement>("[data-pinpoint-overlay]"))) {
    overlayRoots.add(node.closest<HTMLElement>("[data-dialog-layer]") ?? node);
  }
  const savedVisibility = Array.from(overlayRoots, (node) => ({ node, value: node.style.visibility }));
  const savedInert: Array<{ node: HTMLElement; value: boolean }> = [];

  try {
    for (const node of overlayRoots) {
      node.style.visibility = "hidden";
    }
    for (const child of Array.from(document.body.children)) {
      if (!(child instanceof HTMLElement)) continue;
      if (overlayRoots.has(child) || child.querySelector("[data-pinpoint-overlay]")) continue;
      if (child.inert) {
        savedInert.push({ node: child, value: true });
        child.inert = false;
      }
    }

    const stack = document.elementsFromPoint(clientX, clientY);
    for (const raw of stack) {
      if (raw.closest(".pinpoint-backdrop, .pinpoint-panel, [data-pinpoint-overlay]")) continue;
      const tag = raw.tagName.toLowerCase();
      if (tag === "html" || tag === "body" || raw.id === "root") continue;
      const target = resolveSemanticElement(raw);
      const resolvedTag = target.tagName.toLowerCase();
      if (resolvedTag === "html" || resolvedTag === "body" || target.id === "root") continue;

      const rect = target.getBoundingClientRect();
      if (rect.width < 1 && rect.height < 1) continue;

      const ownSegment = selectorSegment(target);
      const parent = target.parentElement;
      const parentSegment = parent && !["html", "body", "main"].includes(parent.tagName.toLowerCase()) && parent.id !== "root"
        ? selectorSegment(parent)
        : "";
      const selector = !ownSegment.includes(".") && !ownSegment.includes("#") && !ownSegment.includes("[") && parentSegment
        ? `${parentSegment} > ${ownSegment}`
        : ownSegment;

      const label = cleanTextSnippet(
        target.getAttribute("aria-label")
        || target.getAttribute("title")
        || target.getAttribute("placeholder")
        || (target instanceof HTMLInputElement ? target.value : "")
        || (INTERACTIVE_TAGS.has(resolvedTag) || rect.height <= 120 ? target.textContent : ""),
      );

      const overflowX = target instanceof HTMLElement && target.clientWidth > 0 && target.scrollWidth > target.clientWidth + 2;
      const overflowY = target instanceof HTMLElement && target.clientHeight > 0 && target.scrollHeight > target.clientHeight + 2;

      return {
        selector,
        tag: resolvedTag,
        label,
        rect: {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
        surface: detectLantorSurface(target),
        overflowX: overflowX || undefined,
        overflowY: overflowY || undefined,
      };
    }
    return null;
  } finally {
    for (const item of savedInert) {
      item.node.inert = item.value;
    }
    for (const item of savedVisibility) {
      item.node.style.visibility = item.value;
    }
  }
}

export type FormatPinpointMessageInput = {
  note: string;
  mentionHandle?: string | null;
  annotations: readonly PinpointAnnotation[];
  context: PinpointContextSnapshot;
};

/**
 * Formats a concise, agent-ready markdown message pairing the owner's note with
 * numbered DOM / image references. Deduplicates an already-typed `@handle`.
 */
export function formatPinpointMessage({
  note,
  mentionHandle,
  annotations,
  context,
}: FormatPinpointMessageInput): string {
  const trimmedNote = note.trim();
  const normalizedHandle = mentionHandle?.trim().replace(/^@+/, "") ?? "";
  const mentionPrefix = normalizedHandle ? `@${normalizedHandle}` : "";

  let headline = trimmedNote || (context.mode === "image" ? "Annotated image feedback" : "Pinpoint UI feedback");
  if (mentionPrefix) {
    const escaped = normalizedHandle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const alreadyMentioned = new RegExp(`(^|\\s)@${escaped}(?=\\b|\\s|$)`, "i").test(headline);
    if (!alreadyMentioned) {
      headline = `${mentionPrefix} ${headline}`;
    }
  }

  const lines: string[] = [headline, ""];

  if (context.mode === "image") {
    const namePart = context.imageName ? ` · \`${context.imageName}\`` : "";
    const countPart = annotations.length > 0
      ? ` · ${annotations.length} ${annotations.length === 1 ? "annotation" : "annotations"}`
      : "";
    lines.push(
      `**Pinpoint Image**${namePart}${countPart} · \`${context.viewport.width}×${context.viewport.height}\``,
    );
    return lines.join("\n").trim();
  }

  const metaParts: string[] = [];
  const channelBadge = context.channelLabel?.trim() || formatChannelNameLabel(context.channelName);
  if (channelBadge) metaParts.push(`\`${channelBadge}\``);
  if (context.activeTab) metaParts.push(`\`${context.activeTab}\``);
  const dprTag = context.viewport.dpr > 1 ? `@${Number(context.viewport.dpr.toFixed(1))}x` : "";
  metaParts.push(`\`${context.viewport.width}×${context.viewport.height}${dprTag}\``);
  metaParts.push(`\`${context.theme}\``);
  if (context.inputMode) metaParts.push(`\`${context.inputMode}\``);
  lines.push(`**Pinpoint UI** · ${metaParts.join(" · ")}`);

  annotations.forEach((annotation, index) => {
    const badge = pinpointNumberBadge(index);
    const target = annotation.target;
    if (target) {
      const parts: string[] = [`\`${target.selector}\``];
      if (target.label) parts.push(`"${target.label.replace(/"/g, "'")}"`);
      if (target.surface) parts.push(`\`${target.surface}\``);
      parts.push(`\`${target.rect.x},${target.rect.y} ${target.rect.width}×${target.rect.height}\``);
      const flags: string[] = [];
      if (target.overflowX) flags.push("overflow-x");
      if (target.overflowY) flags.push("overflow-y");
      if (flags.length > 0) parts.push(`\`${flags.join(",")}\``);
      lines.push(`- **${badge}** ${parts.join(" · ")}`);
    } else {
      const bounds = annotationBounds(annotation);
      const x = Math.round(bounds.x);
      const y = Math.round(bounds.y);
      const w = Math.round(bounds.width);
      const h = Math.round(bounds.height);
      const sizeText = w > 2 || h > 2 ? ` ${w}×${h}` : "";
      lines.push(`- **${badge}** \`${annotation.tool}\` at \`${x},${y}${sizeText}\``);
    }
  });

  return lines.join("\n").trim();
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
) {
  const r = Math.min(radius, Math.abs(width) / 2, Math.abs(height) / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
}

function drawPenPath(ctx: CanvasRenderingContext2D, points: readonly PinpointPoint[]) {
  if (points.length === 0) return;
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  if (points.length === 1) {
    ctx.lineTo(points[0].x + 0.1, points[0].y + 0.1);
    return;
  }
  for (let i = 1; i < points.length - 1; i++) {
    const midX = (points[i].x + points[i + 1].x) / 2;
    const midY = (points[i].y + points[i + 1].y) / 2;
    ctx.quadraticCurveTo(points[i].x, points[i].y, midX, midY);
  }
  const last = points[points.length - 1];
  ctx.lineTo(last.x, last.y);
}

function hexWithAlpha(hex: string, alpha: number): string {
  const clean = hex.replace("#", "");
  if (clean.length !== 6) return hex;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export type RenderAnnotationsOptions = {
  scale?: number;
  highlightTargetRects?: boolean;
};

/**
 * Renders all Pinpoint annotations (pen strokes, arrows, highlight rects, pins,
 * and auto-numbered `1, 2, 3...` badges) cleanly onto a 2D canvas context.
 */
export function renderAnnotationsToCanvas(
  ctx: CanvasRenderingContext2D,
  annotations: readonly PinpointAnnotation[],
  options: RenderAnnotationsOptions = {},
): void {
  const scale = Math.max(0.75, options.scale ?? 1);
  const baseStroke = 3.5 * scale;
  const haloStroke = 6.2 * scale;
  const badgeRadius = 11.5 * scale;

  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  annotations.forEach((annotation, index) => {
    const { tool, color, points } = annotation;
    if (points.length === 0) return;

    if (options.highlightTargetRects && annotation.target) {
      const { x, y, width, height } = annotation.target.rect;
      if (width > 2 && height > 2) {
        ctx.save();
        ctx.setLineDash([5 * scale, 4 * scale]);
        ctx.lineWidth = 1.5 * scale;
        ctx.strokeStyle = hexWithAlpha(color, 0.72);
        ctx.fillStyle = hexWithAlpha(color, 0.08);
        drawRoundedRectPath(ctx, x, y, width, height, 6 * scale);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }
    }

    if (tool === "pen") {
      drawPenPath(ctx, points);
      ctx.lineWidth = haloStroke;
      ctx.strokeStyle = "rgba(255, 255, 255, 0.78)";
      ctx.stroke();

      drawPenPath(ctx, points);
      ctx.lineWidth = baseStroke;
      ctx.strokeStyle = color;
      ctx.stroke();
    } else if (tool === "rect") {
      const bounds = annotationBounds(annotation);
      if (bounds.width >= 2 && bounds.height >= 2) {
        drawRoundedRectPath(ctx, bounds.x, bounds.y, bounds.width, bounds.height, 8 * scale);
        ctx.fillStyle = hexWithAlpha(color, 0.12);
        ctx.fill();
        ctx.lineWidth = haloStroke;
        ctx.strokeStyle = "rgba(255, 255, 255, 0.8)";
        ctx.stroke();
        ctx.lineWidth = baseStroke;
        ctx.strokeStyle = color;
        ctx.stroke();
      }
    } else if (tool === "arrow" && points.length >= 2) {
      const start = points[0];
      const end = points[points.length - 1];
      const angle = Math.atan2(end.y - start.y, end.x - start.x);
      const length = Math.hypot(end.x - start.x, end.y - start.y);
      const headLen = Math.min(Math.max(13 * scale, length * 0.24), 24 * scale);
      const shaftEndX = end.x - Math.cos(angle) * (headLen * 0.6);
      const shaftEndY = end.y - Math.sin(angle) * (headLen * 0.6);

      ctx.beginPath();
      ctx.moveTo(start.x, start.y);
      ctx.lineTo(shaftEndX, shaftEndY);
      ctx.lineWidth = haloStroke;
      ctx.strokeStyle = "rgba(255, 255, 255, 0.82)";
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(start.x, start.y);
      ctx.lineTo(shaftEndX, shaftEndY);
      ctx.lineWidth = baseStroke;
      ctx.strokeStyle = color;
      ctx.stroke();

      const leftX = end.x - headLen * Math.cos(angle - Math.PI / 6.5);
      const leftY = end.y - headLen * Math.sin(angle - Math.PI / 6.5);
      const rightX = end.x - headLen * Math.cos(angle + Math.PI / 6.5);
      const rightY = end.y - headLen * Math.sin(angle + Math.PI / 6.5);

      ctx.beginPath();
      ctx.moveTo(end.x, end.y);
      ctx.lineTo(leftX, leftY);
      ctx.lineTo(rightX, rightY);
      ctx.closePath();
      ctx.lineWidth = 2.5 * scale;
      ctx.strokeStyle = "rgba(255, 255, 255, 0.92)";
      ctx.stroke();
      ctx.fillStyle = color;
      ctx.fill();
    } else if (tool === "pin") {
      const p = points[0];
      ctx.beginPath();
      ctx.arc(p.x, p.y, badgeRadius * 1.38, 0, Math.PI * 2);
      ctx.fillStyle = hexWithAlpha(color, 0.22);
      ctx.fill();
    }

    // Numbered badge for every annotation
    const anchor = annotationBadgeAnchor(annotation);
    const badgeX = Math.max(badgeRadius + 2, anchor.x);
    const badgeY = Math.max(badgeRadius + 2, anchor.y);

    ctx.save();
    ctx.shadowColor = "rgba(0, 0, 0, 0.28)";
    ctx.shadowBlur = 6 * scale;
    ctx.shadowOffsetY = 2 * scale;
    ctx.beginPath();
    ctx.arc(badgeX, badgeY, badgeRadius, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.restore();

    ctx.beginPath();
    ctx.arc(badgeX, badgeY, badgeRadius, 0, Math.PI * 2);
    ctx.lineWidth = 2.2 * scale;
    ctx.strokeStyle = "#ffffff";
    ctx.stroke();

    ctx.fillStyle = "#ffffff";
    ctx.font = `700 ${Math.round(12.5 * scale)}px -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(String(index + 1), badgeX, badgeY + 0.5 * scale);
  });

  ctx.restore();
}

/**
 * Web-browser fallback compositor when `WKWebView.takeSnapshot` is unavailable:
 * draws a clean, dark/light-aware schematic snapshot of the visible Lantor
 * layout regions + highlighted DOM targets + all user annotations so exported
 * PNGs are always crisp and self-explanatory even outside Tauri.
 */
export function renderSchematicLiveUiCanvas(
  canvas: HTMLCanvasElement,
  annotations: readonly PinpointAnnotation[],
  context: PinpointContextSnapshot,
): void {
  const dpr = Math.min(2, Math.max(1, context.viewport.dpr || 1));
  const width = Math.max(320, context.viewport.width);
  const height = Math.max(320, context.viewport.height);
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  ctx.save();
  ctx.scale(dpr, dpr);

  const isDark = context.theme === "dark";
  ctx.fillStyle = isDark ? "#15181e" : "#f4f6f9";
  ctx.fillRect(0, 0, width, height);

  // Subtle architectural grid
  ctx.strokeStyle = isDark ? "rgba(255,255,255,0.045)" : "rgba(32,36,44,0.05)";
  ctx.lineWidth = 1;
  for (let x = 0; x < width; x += 32) {
    ctx.beginPath();
    ctx.moveTo(x + 0.5, 0);
    ctx.lineTo(x + 0.5, height);
    ctx.stroke();
  }
  for (let y = 0; y < height; y += 32) {
    ctx.beginPath();
    ctx.moveTo(0, y + 0.5);
    ctx.lineTo(width, y + 0.5);
    ctx.stroke();
  }

  // Outline major visible Lantor panels from the live DOM
  if (typeof document !== "undefined") {
    const regions: readonly [string, string][] = [
      [".sidebar", "Sidebar"],
      [".conversation", "Conversation"],
      [".thread-panel", "Thread"],
      [".composer", "Composer"],
      [".github-inbox-modal", "GitHub Inbox"],
      [".needs-you-modal", "Needs You"],
      [".activity-feed-modal", "Activity"],
      [".settings-modal", "Settings"],
      [".agent-detail-drawer", "Agent Drawer"],
    ];
    for (const [selector, title] of regions) {
      const el = document.querySelector<HTMLElement>(selector);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 24 || rect.height < 24) continue;
      ctx.fillStyle = isDark ? "rgba(31, 36, 46, 0.72)" : "rgba(255, 255, 255, 0.82)";
      ctx.strokeStyle = isDark ? "rgba(255, 255, 255, 0.14)" : "rgba(32, 36, 44, 0.14)";
      ctx.lineWidth = 1;
      drawRoundedRectPath(ctx, rect.left + 1, rect.top + 1, rect.width - 2, rect.height - 2, 10);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = isDark ? "rgba(255, 255, 255, 0.45)" : "rgba(32, 36, 44, 0.45)";
      ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif';
      ctx.fillText(title, rect.left + 12, rect.top + 18);
    }
  }

  // Render target bounding boxes + user annotations
  renderAnnotationsToCanvas(ctx, annotations, { scale: 1, highlightTargetRects: true });

  // Draw concise callout tags for targeted DOM elements
  annotations.forEach((annotation, index) => {
    const target = annotation.target;
    if (!target) return;
    const label = `${pinpointNumberBadge(index)} ${target.selector}${target.label ? ` · ${target.label}` : ""}`;
    ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
    const textWidth = ctx.measureText(label).width;
    const pillW = Math.min(width - 24, textWidth + 16);
    const pillH = 22;
    const pillX = Math.min(Math.max(8, target.rect.x), width - pillW - 8);
    const pillY = target.rect.y > 32 ? target.rect.y - pillH - 6 : Math.min(height - pillH - 8, target.rect.y + target.rect.height + 6);

    ctx.fillStyle = isDark ? "rgba(18, 21, 28, 0.92)" : "rgba(32, 36, 44, 0.88)";
    drawRoundedRectPath(ctx, pillX, pillY, pillW, pillH, 6);
    ctx.fill();

    ctx.fillStyle = "#ffffff";
    ctx.textBaseline = "middle";
    ctx.fillText(label.slice(0, 68), pillX + 8, pillY + pillH / 2);
  });

  // Compact header watermark
  const watermarkSurface = context.channelLabel?.trim() || formatChannelNameLabel(context.channelName);
  const meta = `Pinpoint UI (Web Schematic) · ${watermarkSurface ? `${watermarkSurface} · ` : ""}${width}×${height}`;
  ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif';
  const metaW = ctx.measureText(meta).width + 18;
  ctx.fillStyle = isDark ? "rgba(18, 21, 28, 0.82)" : "rgba(32, 36, 44, 0.78)";
  drawRoundedRectPath(ctx, width - metaW - 12, height - 32, metaW, 22, 6);
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  ctx.textBaseline = "middle";
  ctx.fillText(meta, width - metaW - 3, height - 21);

  ctx.restore();
}

export async function canvasToPngFile(canvas: HTMLCanvasElement, filename: string): Promise<File> {
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((value) => {
      if (value) resolve(value);
      else reject(new Error("Failed to encode Pinpoint PNG"));
    }, "image/png");
  });
  return new File([blob], filename, { type: "image/png", lastModified: Date.now() });
}

export function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (!src.startsWith("data:") && !src.startsWith("blob:")) {
      img.crossOrigin = "anonymous";
    }
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Failed to load image for Pinpoint annotation"));
    img.src = src;
  });
}
