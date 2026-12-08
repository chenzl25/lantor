import {
  ArrowUpRight,
  Crosshair,
  FilePlus2,
  MapPin,
  PenTool,
  Send,
  Square,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { DialogSurface } from "./DialogSurface";
import {
  DEFAULT_PINPOINT_COLOR,
  PINPOINT_COLORS,
  annotationInspectPoint,
  canvasToPngFile,
  formatPinpointMessage,
  inspectElementAtViewportPoint,
  isCursorWarpJump,
  loadImageElement,
  renderAnnotationsToCanvas,
  renderSchematicLiveUiCanvas,
  simplifyStrokePoints,
  type PinpointAnnotation,
  type PinpointContextSnapshot,
  type PinpointPoint,
  type PinpointTool,
} from "../pinpoint";
import {
  acquireDirectTouchStream,
  subscribeDirectTouchEvents,
  type DirectTouchEventPayload,
} from "../touch-bridge";
import type { Agent, Channel } from "../types";

export type PinpointSession =
  | {
      mode: "live-ui";
      snapshotDataUrl: string | null;
      context: PinpointContextSnapshot;
    }
  | {
      mode: "image";
      imageSrc: string;
      imageAlt: string;
      context: PinpointContextSnapshot;
    };

export type PinpointSubmitPayload = {
  action: "send" | "draft";
  channelId: string;
  threadRootId: string | null;
  body: string;
  file: File;
};

type DestinationOption = {
  key: string;
  channelId: string;
  threadRootId: string | null;
  label: string;
};

type Props = {
  session: PinpointSession;
  channels: Channel[];
  agents: Agent[];
  activeChannel: Channel | null;
  activeThreadRootId: string | null;
  onClose: () => void;
  onSubmit: (payload: PinpointSubmitPayload) => Promise<void>;
};

const TOOL_ITEMS: readonly { id: PinpointTool; label: string; shortcut: string; icon: typeof PenTool }[] = [
  { id: "pen", label: "Pen", shortcut: "1", icon: PenTool },
  { id: "arrow", label: "Arrow", shortcut: "2", icon: ArrowUpRight },
  { id: "rect", label: "Box", shortcut: "3", icon: Square },
  { id: "pin", label: "Pin", shortcut: "4", icon: MapPin },
];

const TAP_DISTANCE_PX = 6;
const NATIVE_MOUSE_DEDUP_MS = 420;

function makeAnnotationId() {
  return `pin-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function buildFilename(session: PinpointSession): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  if (session.mode === "image") {
    const stem = (session.imageAlt || "image")
      .replace(/\.[^.]+$/, "")
      .replace(/[^a-zA-Z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "image";
    return `pinpoint-${stem}-${stamp}.png`;
  }
  const channelSlug = (session.context.channelName || "ui")
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24) || "ui";
  return `pinpoint-${channelSlug}-${stamp}.png`;
}

export function PinpointOverlay({
  session,
  channels,
  agents,
  activeChannel,
  activeThreadRootId,
  onClose,
  onSubmit,
}: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const noteInputRef = useRef<HTMLInputElement>(null);

  const [tool, setTool] = useState<PinpointTool>("pen");
  const [color, setColor] = useState<string>(DEFAULT_PINPOINT_COLOR);
  const [annotations, setAnnotations] = useState<PinpointAnnotation[]>([]);
  const [draftAnnotation, setDraftAnnotation] = useState<PinpointAnnotation | null>(null);
  const [note, setNote] = useState("");
  const [mentionHandle, setMentionHandle] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [imageDimensions, setImageDimensions] = useState<{ width: number; height: number }>(() => ({
    width: session.context.viewport.width,
    height: session.context.viewport.height,
  }));
  const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>(() => ({
    width: session.context.viewport.width,
    height: session.context.viewport.height,
  }));

  const destinations = useMemo<DestinationOption[]>(() => {
    const items: DestinationOption[] = [];
    if (activeChannel && activeThreadRootId) {
      items.push({
        key: `thread:${activeChannel.id}:${activeThreadRootId}`,
        channelId: activeChannel.id,
        threadRootId: activeThreadRootId,
        label: `Current thread (#${activeChannel.name})`,
      });
    }
    if (activeChannel) {
      items.push({
        key: `channel:${activeChannel.id}`,
        channelId: activeChannel.id,
        threadRootId: null,
        label: activeChannel.kind === "dm" ? `DM · ${activeChannel.name}` : `#${activeChannel.name}`,
      });
    }
    const others = channels
      .filter((ch) => ch.id !== activeChannel?.id)
      .sort((left, right) => {
        // Surface #lantor-dev near the top for self-bootstrapping UI feedback.
        if (left.name === "lantor-dev" && right.name !== "lantor-dev") return -1;
        if (right.name === "lantor-dev" && left.name !== "lantor-dev") return 1;
        if (left.kind !== right.kind) return left.kind === "channel" ? -1 : 1;
        return left.name.localeCompare(right.name);
      });
    for (const ch of others) {
      items.push({
        key: `channel:${ch.id}`,
        channelId: ch.id,
        threadRootId: null,
        label: ch.kind === "dm" ? `DM · ${ch.name}` : `#${ch.name}`,
      });
    }
    return items;
  }, [activeChannel, activeThreadRootId, channels]);

  const [selectedDestinationKey, setSelectedDestinationKey] = useState<string>(
    () => destinations[0]?.key ?? "",
  );

  const selectedDestination = useMemo(
    () => destinations.find((item) => item.key === selectedDestinationKey) ?? destinations[0] ?? null,
    [destinations, selectedDestinationKey],
  );

  const mentionableAgents = useMemo(() => {
    return [...agents]
      .filter((agent) => Boolean(agent.handle))
      .sort((left, right) => left.display_name.localeCompare(right.display_name));
  }, [agents]);

  // Refs synced for low-latency native direct touch & pointer listeners.
  const toolRef = useRef(tool);
  const colorRef = useRef(color);
  const draftRef = useRef<PinpointAnnotation | null>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const activePointerTypeRef = useRef<string>("mouse");
  const activePointerDownMsRef = useRef<number>(-Infinity);
  const activeNativeTouchIdRef = useRef<string | null>(null);
  const lastNativeTouchMsRef = useRef<number>(-Infinity);
  const baseSizeRef = useRef<{ width: number; height: number }>({
    width: session.context.viewport.width,
    height: session.context.viewport.height,
  });

  useEffect(() => {
    toolRef.current = tool;
  }, [tool]);

  useEffect(() => {
    colorRef.current = color;
  }, [color]);

  useEffect(() => {
    const nextSize = session.mode === "image" ? imageDimensions : viewportSize;
    baseSizeRef.current = nextSize;
  }, [imageDimensions, session.mode, viewportSize]);

  useEffect(() => {
    if (session.mode !== "image") return;
    const img = imageRef.current;
    if (img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      setImageDimensions({ width: img.naturalWidth, height: img.naturalHeight });
    }
  }, [session]);

  useEffect(() => {
    if (session.mode !== "live-ui") return;
    function onResize() {
      setViewportSize({
        width: window.innerWidth || session.context.viewport.width,
        height: window.innerHeight || session.context.viewport.height,
      });
    }
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [session.context.viewport.height, session.context.viewport.width, session.mode]);

  const mapClientToSurface = useCallback((clientX: number, clientY: number): PinpointPoint | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const base = baseSizeRef.current;
    const x = ((clientX - rect.left) / rect.width) * base.width;
    const y = ((clientY - rect.top) / rect.height) * base.height;
    return {
      x: Math.min(base.width, Math.max(0, x)),
      y: Math.min(base.height, Math.max(0, y)),
    };
  }, []);

  const commitDraftAnnotation = useCallback((raw: PinpointAnnotation | null) => {
    draftRef.current = null;
    setDraftAnnotation(null);
    if (!raw || raw.points.length === 0) return;

    let finalAnnotation: PinpointAnnotation = raw;
    if (raw.tool === "pen") {
      const simplified = simplifyStrokePoints(raw.points);
      const start = simplified[0];
      const maxSpread = simplified.reduce(
        (acc, point) => Math.max(acc, Math.hypot(point.x - start.x, point.y - start.y)),
        0,
      );
      // A quick single tap with the Pen tool becomes a crisp numbered Pin.
      if (maxSpread < TAP_DISTANCE_PX) {
        finalAnnotation = {
          ...raw,
          tool: "pin",
          points: [start],
        };
      } else {
        finalAnnotation = {
          ...raw,
          points: simplified,
        };
      }
    } else if (raw.tool === "arrow" || raw.tool === "rect") {
      const start = raw.points[0];
      const end = raw.points[raw.points.length - 1];
      if (Math.hypot(end.x - start.x, end.y - start.y) < TAP_DISTANCE_PX) {
        finalAnnotation = {
          ...raw,
          tool: "pin",
          points: [start],
        };
      } else {
        finalAnnotation = {
          ...raw,
          points: [start, end],
        };
      }
    }

    if (session.mode === "live-ui") {
      const inspectPt = annotationInspectPoint(finalAnnotation);
      if (inspectPt) {
        const target = inspectElementAtViewportPoint(inspectPt.x, inspectPt.y);
        finalAnnotation = { ...finalAnnotation, target };
      }
    }

    setAnnotations((current) => [...current, finalAnnotation]);
  }, [session.mode]);

  const startStrokeAt = useCallback((clientX: number, clientY: number) => {
    const point = mapClientToSurface(clientX, clientY);
    if (!point) return;
    const currentTool = toolRef.current;
    const next: PinpointAnnotation = {
      id: makeAnnotationId(),
      tool: currentTool,
      color: colorRef.current,
      points: [point],
    };
    if (currentTool === "pin") {
      commitDraftAnnotation(next);
      return;
    }
    draftRef.current = next;
    setDraftAnnotation(next);
  }, [commitDraftAnnotation, mapClientToSurface]);

  const extendStrokeAt = useCallback((points: readonly { x: number; y: number }[]) => {
    const current = draftRef.current;
    if (!current || points.length === 0) return;
    let nextPoints = current.points;
    if (current.tool === "pen") {
      const appended: PinpointPoint[] = [...current.points];
      for (const rawPt of points) {
        const mapped = mapClientToSurface(rawPt.x, rawPt.y);
        if (!mapped) continue;
        const prev = appended[appended.length - 1];
        if (!prev || Math.hypot(mapped.x - prev.x, mapped.y - prev.y) >= 1.5) {
          appended.push(mapped);
        }
      }
      nextPoints = appended;
    } else {
      const last = points[points.length - 1];
      const mapped = mapClientToSurface(last.x, last.y);
      if (!mapped) return;
      nextPoints = [current.points[0], mapped];
    }
    const updated: PinpointAnnotation = { ...current, points: nextPoints };
    draftRef.current = updated;
    setDraftAnnotation(updated);
  }, [mapClientToSurface]);

  // Acquire the native macOS 27 coalesced direct-touch stream while Pinpoint is open.
  useEffect(() => {
    const releaseStream = acquireDirectTouchStream();
    const unsubscribe = subscribeDirectTouchEvents((event: DirectTouchEventPayload) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      lastNativeTouchMsRef.current = performance.now();

      if (event.phase === "began" && activeNativeTouchIdRef.current === null) {
        const first = event.points.find((pt) => pt.phase === "began") ?? event.points[0];
        if (!first) return;
        const hit = document.elementFromPoint(first.x, first.y);
        if (hit !== canvas) return;
        // Native direct touch cleanly supersedes any synthesized pointerdown in flight.
        activePointerIdRef.current = null;
        activeNativeTouchIdRef.current = first.id;
        startStrokeAt(first.x, first.y);
        return;
      }

      const activeId = activeNativeTouchIdRef.current;
      if (!activeId) return;

      const matching = event.points.filter((pt) => pt.id === activeId);
      if (matching.length > 0) {
        extendStrokeAt(matching.map((pt) => ({ x: pt.x, y: pt.y })));
      }

      const finished = event.phase === "ended"
        || event.phase === "cancelled"
        || event.activeTouchCount === 0
        || matching.some((pt) => pt.phase === "ended" || pt.phase === "cancelled");
      if (finished) {
        activeNativeTouchIdRef.current = null;
        if (event.phase === "cancelled") {
          draftRef.current = null;
          setDraftAnnotation(null);
        } else {
          commitDraftAnnotation(draftRef.current);
        }
      }
    });

    return () => {
      unsubscribe();
      releaseStream();
    };
  }, [commitDraftAnnotation, extendStrokeAt, startStrokeAt]);

  // Redraw visible overlay canvas whenever annotations, draft stroke, or canvas geometry change.
  const redrawCanvas = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pixelWidth = Math.max(1, Math.round(rect.width * dpr));
    const pixelHeight = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    const base = baseSizeRef.current;
    if (base.width <= 0 || base.height <= 0) return;

    const scaleX = canvas.width / base.width;
    const scaleY = canvas.height / base.height;
    const visualScale = Math.max(1, Math.min(base.width, base.height) / 720);

    ctx.save();
    ctx.scale(scaleX, scaleY);
    const items = draftAnnotation ? [...annotations, draftAnnotation] : annotations;
    renderAnnotationsToCanvas(ctx, items, {
      scale: session.mode === "image" ? visualScale : 1,
      highlightTargetRects: session.mode === "live-ui",
    });
    ctx.restore();
  }, [annotations, draftAnnotation, session.mode]);

  useEffect(() => {
    redrawCanvas();
  }, [redrawCanvas, imageDimensions, viewportSize]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => redrawCanvas());
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [redrawCanvas]);

  function onCanvasPointerDown(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    // On macOS 27 WKWebView, ignore synthesized mouse events while native direct-touch is handling the finger.
    if (
      activeNativeTouchIdRef.current !== null
      || (event.pointerType === "mouse" && performance.now() - lastNativeTouchMsRef.current < NATIVE_MOUSE_DEDUP_MS)
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    activePointerIdRef.current = event.pointerId;
    activePointerTypeRef.current = event.pointerType || "mouse";
    activePointerDownMsRef.current = performance.now();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic pointer events in tests may not support capture.
    }
    startStrokeAt(event.clientX, event.clientY);
  }

  function onCanvasPointerMove(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (activePointerIdRef.current !== event.pointerId) return;
    event.preventDefault();
    const nativeEvent = event.nativeEvent as PointerEvent & {
      getCoalescedEvents?: () => PointerEvent[];
    };
    const coalesced = typeof nativeEvent.getCoalescedEvents === "function"
      ? nativeEvent.getCoalescedEvents()
      : [];
    const samples = coalesced.length > 0
      ? coalesced.map((pt) => ({ x: pt.clientX, y: pt.clientY }))
      : [{ x: event.clientX, y: event.clientY }];

    // Guard against macOS 27 WKWebView synthesizing mouse pointerdown at the
    // stale cursor location and jumping immediately to the finger on first move.
    const current = draftRef.current;
    if (
      current
      && current.points.length === 1
      && activePointerTypeRef.current === "mouse"
      && samples.length > 0
    ) {
      const firstMapped = mapClientToSurface(samples[0].x, samples[0].y);
      if (
        firstMapped
        && isCursorWarpJump(
          current.points[0],
          firstMapped,
          performance.now() - activePointerDownMsRef.current,
        )
      ) {
        const reanchored: PinpointAnnotation = { ...current, points: [firstMapped] };
        draftRef.current = reanchored;
        setDraftAnnotation(reanchored);
        if (samples.length > 1) {
          extendStrokeAt(samples.slice(1));
        }
        return;
      }
    }

    extendStrokeAt(samples);
  }

  function onCanvasPointerUp(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (activePointerIdRef.current !== event.pointerId) return;
    activePointerIdRef.current = null;
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore synthetic release errors.
    }
    const current = draftRef.current;
    if (
      current
      && current.points.length === 1
      && activePointerTypeRef.current === "mouse"
    ) {
      const upMapped = mapClientToSurface(event.clientX, event.clientY);
      if (
        upMapped
        && isCursorWarpJump(
          current.points[0],
          upMapped,
          performance.now() - activePointerDownMsRef.current,
          42,
          200,
        )
      ) {
        draftRef.current = { ...current, points: [upMapped] };
      }
    }
    commitDraftAnnotation(draftRef.current);
  }

  function onCanvasPointerCancel(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (activePointerIdRef.current !== event.pointerId) return;
    activePointerIdRef.current = null;
    draftRef.current = null;
    setDraftAnnotation(null);
  }

  const handleUndo = useCallback(() => {
    setAnnotations((current) => (current.length > 0 ? current.slice(0, -1) : current));
  }, []);

  const handleClear = useCallback(() => {
    setAnnotations([]);
    draftRef.current = null;
    setDraftAnnotation(null);
  }, []);

  const removeAnnotation = useCallback((id: string) => {
    setAnnotations((current) => current.filter((item) => item.id !== id));
  }, []);

  const buildCompositeFile = useCallback(async (): Promise<{
    file: File;
    exportContext: PinpointContextSnapshot;
  }> => {
    const offscreen = document.createElement("canvas");
    const filename = buildFilename(session);

    if (session.mode === "image") {
      let img = imageRef.current;
      if (!img || !img.complete || img.naturalWidth <= 0) {
        img = await loadImageElement(session.imageSrc);
      }
      const width = Math.max(1, img.naturalWidth);
      const height = Math.max(1, img.naturalHeight);
      offscreen.width = width;
      offscreen.height = height;
      const ctx = offscreen.getContext("2d");
      if (!ctx) throw new Error("Canvas 2D context unavailable");
      ctx.drawImage(img, 0, 0, width, height);
      const scale = Math.max(1, Math.min(width, height) / 720);
      renderAnnotationsToCanvas(ctx, annotations, { scale });
      const file = await canvasToPngFile(offscreen, filename);
      return {
        file,
        exportContext: {
          ...session.context,
          viewport: { width, height, dpr: 1 },
          snapshotKind: "image",
        },
      };
    }

    if (session.snapshotDataUrl) {
      const snapshotImg = await loadImageElement(session.snapshotDataUrl);
      const naturalW = Math.max(1, snapshotImg.naturalWidth);
      const naturalH = Math.max(1, snapshotImg.naturalHeight);
      offscreen.width = naturalW;
      offscreen.height = naturalH;
      const ctx = offscreen.getContext("2d");
      if (!ctx) throw new Error("Canvas 2D context unavailable");
      ctx.drawImage(snapshotImg, 0, 0, naturalW, naturalH);
      const scaleX = naturalW / Math.max(1, viewportSize.width);
      const scaleY = naturalH / Math.max(1, viewportSize.height);
      ctx.save();
      ctx.scale(scaleX, scaleY);
      renderAnnotationsToCanvas(ctx, annotations, { scale: 1, highlightTargetRects: false });
      ctx.restore();
      const file = await canvasToPngFile(offscreen, filename);
      return {
        file,
        exportContext: {
          ...session.context,
          viewport: {
            width: viewportSize.width,
            height: viewportSize.height,
            dpr: Number((naturalW / Math.max(1, viewportSize.width)).toFixed(2)),
          },
          snapshotKind: "native",
        },
      };
    }

    const schematicContext: PinpointContextSnapshot = {
      ...session.context,
      viewport: {
        width: viewportSize.width,
        height: viewportSize.height,
        dpr: Math.min(2, window.devicePixelRatio || 1),
      },
      snapshotKind: "schematic",
    };
    renderSchematicLiveUiCanvas(offscreen, annotations, schematicContext);
    const file = await canvasToPngFile(offscreen, filename);
    return {
      file,
      exportContext: schematicContext,
    };
  }, [annotations, session, viewportSize.height, viewportSize.width]);

  const canSubmit = !submitting && Boolean(selectedDestination) && (annotations.length > 0 || note.trim().length > 0);

  const handleSubmit = useCallback(async (action: "send" | "draft") => {
    if (!selectedDestination || submitting) return;
    if (annotations.length === 0 && !note.trim()) return;
    setSubmitting(true);
    setErrorMessage(null);
    try {
      const { file, exportContext } = await buildCompositeFile();
      const body = formatPinpointMessage({
        note,
        mentionHandle: mentionHandle || null,
        annotations,
        context: exportContext,
      });
      await onSubmit({
        action,
        channelId: selectedDestination.channelId,
        threadRootId: selectedDestination.threadRootId,
        body,
        file,
      });
      onClose();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Could not export Pinpoint snapshot");
      setSubmitting(false);
    }
  }, [annotations, buildCompositeFile, mentionHandle, note, onClose, onSubmit, selectedDestination, submitting]);

  // Overlay keyboard shortcuts: 1-4 tools, Cmd/Ctrl+Z undo, Cmd/Ctrl+Enter send.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      const inTextField = Boolean(target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT"));
      const modifier = event.metaKey || event.ctrlKey;

      if (modifier && event.key === "Enter") {
        event.preventDefault();
        void handleSubmit("send");
        return;
      }
      if (inTextField) return;
      if (modifier && !event.shiftKey && event.key.toLowerCase() === "z") {
        event.preventDefault();
        handleUndo();
        return;
      }
      if (!modifier && !event.altKey) {
        const match = TOOL_ITEMS.find((item) => item.shortcut === event.key);
        if (match) {
          event.preventDefault();
          setTool(match.id);
        }
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleSubmit, handleUndo]);

  function onNoteKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void handleSubmit("send");
    }
  }

  return (
    <DialogSurface
      label={session.mode === "image" ? "Annotate image" : "Pinpoint UI"}
      backdropClassName={`pinpoint-backdrop ${session.mode === "image" ? "pinpoint-backdrop-image" : "pinpoint-backdrop-live"}`}
      className="pinpoint-panel"
      onClose={onClose}
      closeOnBackdrop={false}
    >
      <div className="pinpoint-overlay" data-pinpoint-overlay="" data-pinpoint-mode={session.mode}>
        {session.mode === "live-ui" ? (
          <div className="pinpoint-live-stage">
            {session.snapshotDataUrl && (
              <img
                className="pinpoint-snapshot-backdrop"
                src={session.snapshotDataUrl}
                alt="Captured Lantor interface"
                draggable={false}
              />
            )}
            <canvas
              ref={canvasRef}
              className="pinpoint-canvas"
              data-testid="pinpoint-canvas"
              onPointerDown={onCanvasPointerDown}
              onPointerMove={onCanvasPointerMove}
              onPointerUp={onCanvasPointerUp}
              onPointerCancel={onCanvasPointerCancel}
            />
          </div>
        ) : (
          <div className="pinpoint-image-stage">
            <div className="pinpoint-image-frame">
              <img
                ref={imageRef}
                className="pinpoint-image-backdrop"
                src={session.imageSrc}
                alt={session.imageAlt}
                crossOrigin={!session.imageSrc.startsWith("data:") && !session.imageSrc.startsWith("blob:") ? "anonymous" : undefined}
                draggable={false}
                onLoad={(event) => {
                  const img = event.currentTarget;
                  if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                    setImageDimensions({ width: img.naturalWidth, height: img.naturalHeight });
                  }
                }}
              />
              <canvas
                ref={canvasRef}
                className="pinpoint-canvas pinpoint-image-canvas"
                data-testid="pinpoint-canvas"
                onPointerDown={onCanvasPointerDown}
                onPointerMove={onCanvasPointerMove}
                onPointerUp={onCanvasPointerUp}
                onPointerCancel={onCanvasPointerCancel}
              />
            </div>
          </div>
        )}

        <header className="pinpoint-toolbar" role="toolbar" aria-label="Pinpoint drawing tools">
          <div className="pinpoint-brand">
            <Crosshair size={16} />
            <span>{session.mode === "image" ? "Annotate image" : "Pinpoint UI"}</span>
          </div>

          <div className="pinpoint-tool-group" role="group" aria-label="Drawing tool">
            {TOOL_ITEMS.map(({ id, label, shortcut, icon: Icon }) => (
              <button
                key={id}
                type="button"
                className={`pinpoint-tool-btn ${tool === id ? "active" : ""}`}
                aria-label={label}
                aria-pressed={tool === id}
                title={`${label} (${shortcut})`}
                onClick={() => setTool(id)}
              >
                <Icon size={16} />
                <span className="pinpoint-tool-label">{label}</span>
              </button>
            ))}
          </div>

          <div className="pinpoint-swatch-group" role="group" aria-label="Annotation color">
            {PINPOINT_COLORS.map((swatch) => (
              <button
                key={swatch.id}
                type="button"
                className={`pinpoint-swatch ${color === swatch.hex ? "active" : ""}`}
                aria-label={`${swatch.label} ink`}
                aria-pressed={color === swatch.hex}
                title={swatch.label}
                onClick={() => setColor(swatch.hex)}
              >
                <span className="pinpoint-swatch-dot" style={{ backgroundColor: swatch.hex }} />
              </button>
            ))}
          </div>

          <div className="pinpoint-toolbar-actions">
            <button
              type="button"
              className="pinpoint-icon-btn"
              aria-label="Undo last mark"
              title="Undo (⌘Z)"
              disabled={annotations.length === 0}
              onClick={handleUndo}
            >
              <Undo2 size={16} />
            </button>
            <button
              type="button"
              className="pinpoint-icon-btn"
              aria-label="Clear all marks"
              title="Clear all"
              disabled={annotations.length === 0}
              onClick={handleClear}
            >
              <Trash2 size={16} />
            </button>
            <button
              type="button"
              className="pinpoint-icon-btn pinpoint-close-btn"
              aria-label="Close Pinpoint"
              title="Close (Esc)"
              onClick={onClose}
            >
              <X size={17} />
            </button>
          </div>
        </header>

        <footer className="pinpoint-dock">
          {annotations.length > 0 && (
            <div className="pinpoint-chips" aria-label="Annotated targets">
              {annotations.map((annotation, index) => (
                <span key={annotation.id} className="pinpoint-chip">
                  <span
                    className="pinpoint-chip-badge"
                    style={{ backgroundColor: annotation.color }}
                  >
                    {index + 1}
                  </span>
                  <span className="pinpoint-chip-text">
                    {annotation.target
                      ? `${annotation.target.selector}${annotation.target.label ? ` · ${annotation.target.label}` : ""}`
                      : (TOOL_ITEMS.find((item) => item.id === annotation.tool)?.label ?? annotation.tool)}
                  </span>
                  <button
                    type="button"
                    className="pinpoint-chip-remove"
                    aria-label={`Remove mark ${index + 1}`}
                    onClick={() => removeAnnotation(annotation.id)}
                  >
                    <X size={12} />
                  </button>
                </span>
              ))}
            </div>
          )}

          {errorMessage && (
            <div className="pinpoint-error" role="alert">
              {errorMessage}
            </div>
          )}

          <div className="pinpoint-dock-row">
            <div className="pinpoint-targets">
              <select
                className="pinpoint-select"
                aria-label="Destination"
                value={selectedDestination?.key ?? ""}
                onChange={(event) => setSelectedDestinationKey(event.target.value)}
              >
                {destinations.map((dest) => (
                  <option key={dest.key} value={dest.key}>
                    {dest.label}
                  </option>
                ))}
              </select>

              <select
                className="pinpoint-select pinpoint-agent-select"
                aria-label="Mention agent"
                value={mentionHandle}
                onChange={(event) => setMentionHandle(event.target.value)}
              >
                <option value="">No @agent</option>
                {mentionableAgents.map((agent) => (
                  <option key={agent.id} value={agent.handle}>
                    @{agent.handle}
                  </option>
                ))}
              </select>
            </div>

            <input
              ref={noteInputRef}
              type="text"
              className="pinpoint-note-input"
              aria-label="Pinpoint note"
              placeholder={
                annotations.length > 0
                  ? "Describe what to change…"
                  : "Circle or tap the UI, then describe what to change…"
              }
              value={note}
              onChange={(event) => setNote(event.target.value)}
              onKeyDown={onNoteKeyDown}
            />

            <div className="pinpoint-submit-group">
              <button
                type="button"
                className="pinpoint-secondary-btn"
                disabled={!canSubmit}
                title="Add annotated screenshot and note to composer draft"
                onClick={() => void handleSubmit("draft")}
              >
                <FilePlus2 size={15} />
                <span>To draft</span>
              </button>
              <button
                type="button"
                className="pinpoint-primary-btn"
                disabled={!canSubmit}
                title="Send annotated screenshot now (⌘↵)"
                onClick={() => void handleSubmit("send")}
              >
                <Send size={15} />
                <span>{submitting ? "Sending…" : "Send"}</span>
              </button>
            </div>
          </div>
        </footer>
      </div>
    </DialogSurface>
  );
}
