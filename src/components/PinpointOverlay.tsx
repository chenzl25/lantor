import {
  ArrowUpRight,
  AtSign,
  Check,
  ChevronDown,
  CornerDownRight,
  Crosshair,
  FilePlus2,
  Hash,
  MapPin,
  MessageCircle,
  PenTool,
  Send,
  Square,
  Star,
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
import { AgentAvatar } from "./AgentAvatar";
import { DialogSurface } from "./DialogSurface";
import {
  DEFAULT_PINPOINT_COLOR,
  PINPOINT_COLORS,
  annotationInspectPoint,
  canvasToPngFile,
  computeSnapshotCompositeRect,
  formatPinpointMessage,
  inspectElementAtViewportPoint,
  isCursorWarpJump,
  loadImageElement,
  loadPinpointLiveDefaults,
  renderAnnotationsToCanvas,
  renderSchematicLiveUiCanvas,
  resolveInitialPinpointTarget,
  savePinpointLiveDefaults,
  simplifyStrokePoints,
  usePinpointLiveDefaults,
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
import { isDomImeComposing, isImeComposing } from "../input-utils";
import type { Agent, Channel, ChannelMember } from "../types";
import { isDmChannelName, visibleChannelDescription } from "../ui-utils";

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

type DestinationGroup = "thread" | "channel" | "dm";

type DestinationOption = {
  key: string;
  group: DestinationGroup;
  channelId: string;
  channelKind: "channel" | "dm";
  threadRootId: string | null;
  title: string;
  triggerLabel: string;
  subtitle: string;
  dmAgent: Agent | null;
  isCurrent: boolean;
};

type OpenPicker = "destination" | "agent" | null;

type Props = {
  session: PinpointSession;
  channels: Channel[];
  agents: Agent[];
  channelMembers?: ChannelMember[];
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
// macOS WebKit can dispatch compositionend immediately before the confirming
// keydown(Enter) on the same keystroke; keep a brief post-end guard alongside
// keyCode 229 / isComposing checks so confirming Pinyin candidates never sends.
const WEBKIT_IME_POST_END_GUARD_MS = 35;

function makeAnnotationId() {
  return `pin-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function avatarOnlyAgent(agent: Agent) {
  // Omit runtime & subscription_status so picker rows render crisp static avatars
  // without spawning floating profile hover cards over the popover menu.
  return {
    id: agent.id,
    handle: agent.handle,
    display_name: agent.display_name,
    status: agent.status,
    avatar: agent.avatar,
  };
}

function buildFilename(session: PinpointSession, dmAgentHandle?: string | null): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  if (session.mode === "image") {
    const stem = (session.imageAlt || "image")
      .replace(/\.[^.]+$/, "")
      .replace(/[^a-zA-Z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "image";
    return `pinpoint-${stem}-${stamp}.png`;
  }
  const rawChannelSlug = isDmChannelName(session.context.channelName)
    ? (dmAgentHandle ? `dm-${dmAgentHandle}` : "dm")
    : (session.context.channelName || "ui");
  const channelSlug = rawChannelSlug
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24) || "ui";
  return `pinpoint-${channelSlug}-${stamp}.png`;
}

export function PinpointOverlay({
  session,
  channels,
  agents,
  channelMembers = [],
  activeChannel,
  activeThreadRootId,
  onClose,
  onSubmit,
}: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const noteInputRef = useRef<HTMLInputElement>(null);
  const targetsRef = useRef<HTMLDivElement>(null);
  const destinationTriggerRef = useRef<HTMLButtonElement>(null);
  const agentTriggerRef = useRef<HTMLButtonElement>(null);

  const [tool, setTool] = useState<PinpointTool>("pen");
  const [color, setColor] = useState<string>(DEFAULT_PINPOINT_COLOR);
  const [annotations, setAnnotations] = useState<PinpointAnnotation[]>([]);
  const [draftAnnotation, setDraftAnnotation] = useState<PinpointAnnotation | null>(null);
  const [note, setNote] = useState("");
  const [openPicker, setOpenPicker] = useState<OpenPicker>(null);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const liveDefaults = usePinpointLiveDefaults();
  const [imageDimensions, setImageDimensions] = useState<{ width: number; height: number }>(() => ({
    width: session.context.viewport.width,
    height: session.context.viewport.height,
  }));
  const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>(() => ({
    width: session.context.viewport.width,
    height: session.context.viewport.height,
  }));

  const agentsById = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents]);

  const destinations = useMemo<DestinationOption[]>(() => {
    const resolveDmAgent = (ch: Channel) => (
      ch.kind === "dm" && ch.dm_agent_id ? agentsById.get(ch.dm_agent_id) ?? null : null
    );

    const threadItems: DestinationOption[] = [];
    if (activeChannel && activeThreadRootId) {
      const dmAgent = resolveDmAgent(activeChannel);
      threadItems.push({
        key: `thread:${activeChannel.id}:${activeThreadRootId}`,
        group: "thread",
        channelId: activeChannel.id,
        channelKind: activeChannel.kind,
        threadRootId: activeThreadRootId,
        title: "Current thread",
        triggerLabel: activeChannel.kind === "dm"
          ? (dmAgent ? `Thread · ${dmAgent.display_name}` : "Thread · DM")
          : `Thread · #${activeChannel.name}`,
        subtitle: activeChannel.kind === "dm"
          ? (dmAgent ? `DM · ${dmAgent.display_name} (@${dmAgent.handle})` : "Direct message")
          : `#${activeChannel.name}`,
        dmAgent,
        isCurrent: true,
      });
    }

    const savedDefaultChannelId = session.mode === "live-ui" ? liveDefaults.channelId : null;

    const channelItems = channels
      .filter((ch) => ch.kind === "channel")
      .sort((left, right) => {
        if (left.id === activeChannel?.id) return -1;
        if (right.id === activeChannel?.id) return 1;
        if (savedDefaultChannelId) {
          if (left.id === savedDefaultChannelId && right.id !== savedDefaultChannelId) return -1;
          if (right.id === savedDefaultChannelId && left.id !== savedDefaultChannelId) return 1;
        }
        // Surface #lantor-dev near the top for self-bootstrapping UI feedback.
        if (left.name === "lantor-dev" && right.name !== "lantor-dev") return -1;
        if (right.name === "lantor-dev" && left.name !== "lantor-dev") return 1;
        return left.name.localeCompare(right.name);
      })
      .map<DestinationOption>((ch) => ({
        key: `channel:${ch.id}`,
        group: "channel",
        channelId: ch.id,
        channelKind: "channel",
        threadRootId: null,
        title: ch.name,
        triggerLabel: ch.name,
        subtitle: visibleChannelDescription(ch.description),
        dmAgent: null,
        isCurrent: ch.id === activeChannel?.id,
      }));

    const dmItems = channels
      .filter((ch) => ch.kind === "dm")
      .map((ch) => ({ ch, dmAgent: resolveDmAgent(ch) }))
      .sort((left, right) => {
        if (left.ch.id === activeChannel?.id) return -1;
        if (right.ch.id === activeChannel?.id) return 1;
        if (savedDefaultChannelId) {
          if (left.ch.id === savedDefaultChannelId && right.ch.id !== savedDefaultChannelId) return -1;
          if (right.ch.id === savedDefaultChannelId && left.ch.id !== savedDefaultChannelId) return 1;
        }
        const leftName = left.dmAgent?.display_name ?? left.ch.name;
        const rightName = right.dmAgent?.display_name ?? right.ch.name;
        return leftName.localeCompare(rightName);
      })
      .map<DestinationOption>(({ ch, dmAgent }) => ({
        key: `channel:${ch.id}`,
        group: "dm",
        channelId: ch.id,
        channelKind: "dm",
        threadRootId: null,
        title: dmAgent ? dmAgent.display_name : "Direct message",
        triggerLabel: dmAgent ? dmAgent.display_name : "Direct message",
        subtitle: dmAgent ? `@${dmAgent.handle}` : "Direct message",
        dmAgent,
        isCurrent: ch.id === activeChannel?.id,
      }));

    return [...threadItems, ...channelItems, ...dmItems];
  }, [activeChannel, activeThreadRootId, agentsById, channels, liveDefaults.channelId, session.mode]);

  const defaultDestinationKey = useMemo(() => {
    if (activeChannel && activeThreadRootId) {
      return `thread:${activeChannel.id}:${activeThreadRootId}`;
    }
    if (activeChannel) {
      return `channel:${activeChannel.id}`;
    }
    return destinations[0]?.key ?? "";
  }, [activeChannel, activeThreadRootId, destinations]);

  const initialTargetRef = useRef<{ destinationKey: string; mentionHandle: string } | null>(null);
  if (initialTargetRef.current === null) {
    initialTargetRef.current = resolveInitialPinpointTarget({
      mode: session.mode,
      activeChannel,
      activeThreadRootId,
      channels,
      agents,
      defaults: loadPinpointLiveDefaults(),
      fallbackDestinationKey: defaultDestinationKey,
    });
  }

  const [selectedDestinationKey, setSelectedDestinationKey] = useState<string>(
    () => initialTargetRef.current?.destinationKey || defaultDestinationKey,
  );
  const [mentionHandle, setMentionHandle] = useState<string>(
    () => initialTargetRef.current?.mentionHandle || "",
  );

  const selectedDestination = useMemo(
    () => destinations.find((item) => item.key === selectedDestinationKey)
      ?? destinations.find((item) => item.key === defaultDestinationKey)
      ?? destinations[0]
      ?? null,
    [defaultDestinationKey, destinations, selectedDestinationKey],
  );

  const threadDestinations = useMemo(
    () => destinations.filter((item) => item.group === "thread"),
    [destinations],
  );
  const channelDestinations = useMemo(
    () => destinations.filter((item) => item.group === "channel"),
    [destinations],
  );
  const dmDestinations = useMemo(
    () => destinations.filter((item) => item.group === "dm"),
    [destinations],
  );

  const mentionableAgents = useMemo(() => {
    return [...agents]
      .filter((agent) => Boolean(agent.handle))
      .sort((left, right) => left.display_name.localeCompare(right.display_name));
  }, [agents]);

  const selectedChannelMemberIds = useMemo(() => {
    if (!selectedDestination || selectedDestination.channelKind === "dm") return new Set<string>();
    const ids = new Set<string>();
    for (const member of channelMembers) {
      if (member.channel_id === selectedDestination.channelId) {
        ids.add(member.agent_id);
      }
    }
    return ids;
  }, [channelMembers, selectedDestination]);

  const inChannelAgents = useMemo(
    () => mentionableAgents.filter((agent) => selectedChannelMemberIds.has(agent.id)),
    [mentionableAgents, selectedChannelMemberIds],
  );
  const otherAgents = useMemo(
    () => mentionableAgents.filter((agent) => !selectedChannelMemberIds.has(agent.id)),
    [mentionableAgents, selectedChannelMemberIds],
  );

  const selectedMentionAgent = useMemo(
    () => mentionableAgents.find((agent) => agent.handle === mentionHandle) ?? null,
    [mentionHandle, mentionableAgents],
  );
  const isDmDestination = selectedDestination?.channelKind === "dm";
  const effectiveDefaultMention = isDmDestination ? null : (selectedMentionAgent?.handle ?? null);
  const isCurrentTargetDefault = Boolean(
    session.mode === "live-ui"
    && selectedDestination
    && selectedDestination.group !== "thread"
    && liveDefaults.channelId === selectedDestination.channelId
    && (liveDefaults.mentionHandle?.toLowerCase() ?? null) === (effectiveDefaultMention?.toLowerCase() ?? null),
  );

  function handleToggleLiveDefault() {
    if (session.mode !== "live-ui" || !selectedDestination) return;
    setOpenPicker(null);
    if (isCurrentTargetDefault) {
      savePinpointLiveDefaults({ channelId: null, mentionHandle: null });
    } else {
      savePinpointLiveDefaults({
        channelId: selectedDestination.channelId,
        mentionHandle: effectiveDefaultMention,
      });
    }
  }

  // Refs synced for low-latency native direct touch & pointer listeners.
  const toolRef = useRef(tool);
  const colorRef = useRef(color);
  const openPickerRef = useRef<OpenPicker>(openPicker);
  const isNoteComposingRef = useRef(false);
  const lastNoteCompositionEndMsRef = useRef<number>(-Infinity);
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
    openPickerRef.current = openPicker;
  }, [openPicker]);

  useEffect(() => {
    if (isDmDestination && openPicker === "agent") {
      setOpenPicker(null);
    }
  }, [isDmDestination, openPicker]);

  useEffect(() => {
    if (!openPicker) return;
    function handleOutsidePointerDown(event: PointerEvent) {
      if (!targetsRef.current?.contains(event.target as Node)) {
        setOpenPicker(null);
      }
    }
    function handlePickerKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape" || isDomImeComposing(event)) return;
      event.preventDefault();
      event.stopPropagation();
      const closing = openPicker;
      setOpenPicker(null);
      if (closing === "destination") {
        destinationTriggerRef.current?.focus({ preventScroll: true });
      } else if (closing === "agent") {
        agentTriggerRef.current?.focus({ preventScroll: true });
      }
    }
    document.addEventListener("pointerdown", handleOutsidePointerDown, true);
    document.addEventListener("keydown", handlePickerKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", handleOutsidePointerDown, true);
      document.removeEventListener("keydown", handlePickerKeyDown, true);
    };
  }, [openPicker]);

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
        if (openPickerRef.current !== null) {
          setOpenPicker(null);
          return;
        }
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
    if (openPickerRef.current !== null) {
      setOpenPicker(null);
      return;
    }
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
    const activeDmAgent = activeChannel?.kind === "dm" && activeChannel.dm_agent_id
      ? agentsById.get(activeChannel.dm_agent_id) ?? null
      : null;
    const filename = buildFilename(session, activeDmAgent?.handle ?? null);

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
      const composite = computeSnapshotCompositeRect(
        naturalW,
        naturalH,
        viewportSize.width,
        viewportSize.height,
      );
      offscreen.width = composite.srcWidth;
      offscreen.height = composite.srcHeight;
      const ctx = offscreen.getContext("2d");
      if (!ctx) throw new Error("Canvas 2D context unavailable");
      ctx.drawImage(
        snapshotImg,
        0,
        0,
        composite.srcWidth,
        composite.srcHeight,
        0,
        0,
        composite.srcWidth,
        composite.srcHeight,
      );
      ctx.save();
      ctx.scale(composite.scaleX, composite.scaleY);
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
            dpr: Number(composite.scaleX.toFixed(2)),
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
  }, [activeChannel, agentsById, annotations, session, viewportSize.height, viewportSize.width]);

  const canSubmit = !submitting && Boolean(selectedDestination) && (annotations.length > 0 || note.trim().length > 0);

  const handleSubmit = useCallback(async (action: "send" | "draft") => {
    if (!selectedDestination || submitting) return;
    if (annotations.length === 0 && !note.trim()) return;
    setOpenPicker(null);
    setSubmitting(true);
    setErrorMessage(null);
    try {
      const { file, exportContext } = await buildCompositeFile();
      const body = formatPinpointMessage({
        note,
        mentionHandle: selectedDestination.channelKind === "dm" ? null : (mentionHandle || null),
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
      if (
        isDomImeComposing(event)
        || isNoteComposingRef.current
        || performance.now() - lastNoteCompositionEndMsRef.current < WEBKIT_IME_POST_END_GUARD_MS
      ) {
        return;
      }
      const target = event.target as HTMLElement | null;
      const inTextField = Boolean(
        target && (
          target.tagName === "INPUT"
          || target.tagName === "TEXTAREA"
          || target.tagName === "SELECT"
          || target.closest(".pinpoint-picker-menu")
        ),
      );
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

  function onPickerMenuKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const options = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]:not(:disabled)'),
    );
    if (options.length === 0) return;
    event.preventDefault();
    const activeIndex = options.indexOf(document.activeElement as HTMLButtonElement);
    let nextIndex = 0;
    if (event.key === "ArrowDown") {
      nextIndex = activeIndex < 0 ? 0 : (activeIndex + 1) % options.length;
    } else if (event.key === "ArrowUp") {
      nextIndex = activeIndex < 0 ? options.length - 1 : (activeIndex - 1 + options.length) % options.length;
    } else if (event.key === "End") {
      nextIndex = options.length - 1;
    }
    options[nextIndex]?.focus({ preventScroll: true });
    options[nextIndex]?.scrollIntoView({ block: "nearest" });
  }

  function onNoteKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (
      isImeComposing(event)
      || isNoteComposingRef.current
      || performance.now() - lastNoteCompositionEndMsRef.current < WEBKIT_IME_POST_END_GUARD_MS
    ) {
      return;
    }
    if (
      event.key === "Enter"
      && !event.repeat
      && !event.shiftKey
      && !event.metaKey
      && !event.ctrlKey
      && !event.altKey
    ) {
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
            <div className={`pinpoint-targets ${session.mode === "live-ui" ? "has-default-btn" : ""}`} ref={targetsRef}>
              <div className="pinpoint-picker pinpoint-destination-picker">
                <button
                  ref={destinationTriggerRef}
                  type="button"
                  className="pinpoint-picker-trigger pinpoint-destination-trigger"
                  aria-label="Destination"
                  aria-haspopup="listbox"
                  aria-expanded={openPicker === "destination"}
                  disabled={destinations.length === 0}
                  title={selectedDestination ? `${selectedDestination.title}${selectedDestination.subtitle ? ` · ${selectedDestination.subtitle}` : ""}` : "Destination"}
                  onClick={() => setOpenPicker((current) => (current === "destination" ? null : "destination"))}
                >
                  {selectedDestination?.dmAgent ? (
                    <AgentAvatar
                      agent={avatarOnlyAgent(selectedDestination.dmAgent)}
                      size="sm"
                      showStatus={false}
                      className="pinpoint-picker-avatar"
                    />
                  ) : selectedDestination?.group === "thread" ? (
                    <span className="pinpoint-picker-glyph is-thread" aria-hidden="true">
                      <CornerDownRight size={13} />
                    </span>
                  ) : selectedDestination?.channelKind === "dm" ? (
                    <span className="pinpoint-picker-glyph is-dm" aria-hidden="true">
                      <MessageCircle size={13} />
                    </span>
                  ) : (
                    <span className="pinpoint-picker-glyph" aria-hidden="true">
                      <Hash size={13} />
                    </span>
                  )}
                  <span className="pinpoint-picker-trigger-copy">
                    {selectedDestination?.channelKind === "dm" && (
                      <span className="pinpoint-kind-badge is-dm">DM</span>
                    )}
                    <span className="pinpoint-picker-trigger-label">
                      {selectedDestination?.triggerLabel ?? "Destination"}
                    </span>
                  </span>
                  <ChevronDown size={14} className="pinpoint-picker-chevron" aria-hidden="true" />
                </button>

                {openPicker === "destination" && (
                  <div
                    className="pinpoint-picker-menu pinpoint-destination-menu"
                    role="listbox"
                    aria-label="Destination options"
                    onKeyDown={onPickerMenuKeyDown}
                  >
                    {threadDestinations.length > 0 && (
                      <div className="pinpoint-picker-section">
                        <div className="pinpoint-picker-section-label">This thread</div>
                        {threadDestinations.map((dest) => (
                          <button
                            key={dest.key}
                            type="button"
                            role="option"
                            className="pinpoint-picker-option"
                            aria-selected={selectedDestination?.key === dest.key}
                            onClick={() => {
                              setSelectedDestinationKey(dest.key);
                              setOpenPicker(null);
                            }}
                          >
                            {dest.dmAgent ? (
                              <AgentAvatar
                                agent={avatarOnlyAgent(dest.dmAgent)}
                                size="sm"
                                showStatus={false}
                                className="pinpoint-picker-option-avatar"
                              />
                            ) : (
                              <span className="pinpoint-picker-option-glyph is-thread" aria-hidden="true">
                                <CornerDownRight size={14} />
                              </span>
                            )}
                            <span className="pinpoint-picker-option-copy">
                              <strong>{dest.title}</strong>
                              <span>{dest.subtitle}</span>
                            </span>
                            {dest.channelKind === "dm" && (
                              <span className="pinpoint-kind-badge is-dm">DM</span>
                            )}
                            <span className="pinpoint-picker-check" aria-hidden="true">
                              {selectedDestination?.key === dest.key && <Check size={14} />}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}

                    {channelDestinations.length > 0 && (
                      <div className="pinpoint-picker-section">
                        <div className="pinpoint-picker-section-label">Channels</div>
                        {channelDestinations.map((dest) => (
                          <button
                            key={dest.key}
                            type="button"
                            role="option"
                            className="pinpoint-picker-option"
                            aria-selected={selectedDestination?.key === dest.key}
                            onClick={() => {
                              setSelectedDestinationKey(dest.key);
                              setOpenPicker(null);
                            }}
                          >
                            <span className="pinpoint-picker-option-glyph" aria-hidden="true">
                              <Hash size={14} />
                            </span>
                            <span className="pinpoint-picker-option-copy">
                              <strong>{dest.title}</strong>
                              {dest.subtitle && <span>{dest.subtitle}</span>}
                            </span>
                            {session.mode === "live-ui" && liveDefaults.channelId === dest.channelId && (
                              <span className="pinpoint-kind-badge is-default">Default</span>
                            )}
                            {dest.isCurrent && (
                              <span className="pinpoint-kind-badge">Current</span>
                            )}
                            <span className="pinpoint-picker-check" aria-hidden="true">
                              {selectedDestination?.key === dest.key && <Check size={14} />}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}

                    {dmDestinations.length > 0 && (
                      <div className="pinpoint-picker-section">
                        <div className="pinpoint-picker-section-label">Direct messages</div>
                        {dmDestinations.map((dest) => (
                          <button
                            key={dest.key}
                            type="button"
                            role="option"
                            className="pinpoint-picker-option"
                            aria-selected={selectedDestination?.key === dest.key}
                            onClick={() => {
                              setSelectedDestinationKey(dest.key);
                              setOpenPicker(null);
                            }}
                          >
                            {dest.dmAgent ? (
                              <AgentAvatar
                                agent={avatarOnlyAgent(dest.dmAgent)}
                                size="sm"
                                showStatus={false}
                                className="pinpoint-picker-option-avatar"
                              />
                            ) : (
                              <span className="pinpoint-picker-option-glyph is-dm" aria-hidden="true">
                                <MessageCircle size={14} />
                              </span>
                            )}
                            <span className="pinpoint-picker-option-copy">
                              <strong>{dest.title}</strong>
                              <span>{dest.subtitle}</span>
                            </span>
                            {session.mode === "live-ui" && liveDefaults.channelId === dest.channelId && (
                              <span className="pinpoint-kind-badge is-default">Default</span>
                            )}
                            <span className="pinpoint-kind-badge is-dm">DM</span>
                            <span className="pinpoint-picker-check" aria-hidden="true">
                              {selectedDestination?.key === dest.key && <Check size={14} />}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="pinpoint-picker pinpoint-agent-picker">
                <button
                  ref={agentTriggerRef}
                  type="button"
                  className={`pinpoint-picker-trigger pinpoint-agent-trigger ${isDmDestination ? "is-direct" : ""}`}
                  aria-label="Mention agent"
                  aria-haspopup="listbox"
                  aria-expanded={!isDmDestination && openPicker === "agent"}
                  disabled={isDmDestination}
                  title={
                    isDmDestination
                      ? `Direct message routes straight to ${selectedDestination?.dmAgent ? `@${selectedDestination.dmAgent.handle}` : "this agent"}`
                      : selectedMentionAgent
                        ? `${selectedMentionAgent.display_name} (@${selectedMentionAgent.handle})`
                        : "Mention an agent"
                  }
                  onClick={() => {
                    if (isDmDestination) return;
                    setOpenPicker((current) => (current === "agent" ? null : "agent"));
                  }}
                >
                  {isDmDestination ? (
                    selectedDestination?.dmAgent ? (
                      <AgentAvatar
                        agent={avatarOnlyAgent(selectedDestination.dmAgent)}
                        size="sm"
                        showStatus={false}
                        className="pinpoint-picker-avatar"
                      />
                    ) : (
                      <span className="pinpoint-picker-glyph is-dm" aria-hidden="true">
                        <MessageCircle size={13} />
                      </span>
                    )
                  ) : selectedMentionAgent ? (
                    <AgentAvatar
                      agent={avatarOnlyAgent(selectedMentionAgent)}
                      size="sm"
                      showStatus={false}
                      className="pinpoint-picker-avatar"
                    />
                  ) : (
                    <span className="pinpoint-picker-glyph is-empty" aria-hidden="true">
                      <AtSign size={13} />
                    </span>
                  )}
                  <span className="pinpoint-picker-trigger-copy">
                    <span className={`pinpoint-picker-trigger-label ${!isDmDestination && !selectedMentionAgent ? "is-muted" : ""}`}>
                      {isDmDestination
                        ? (selectedDestination?.dmAgent ? `Direct · @${selectedDestination.dmAgent.handle}` : "Direct DM")
                        : selectedMentionAgent
                          ? `@${selectedMentionAgent.handle}`
                          : "No @agent"}
                    </span>
                  </span>
                  {!isDmDestination && (
                    <ChevronDown size={14} className="pinpoint-picker-chevron" aria-hidden="true" />
                  )}
                </button>

                {!isDmDestination && openPicker === "agent" && (
                  <div
                    className="pinpoint-picker-menu pinpoint-agent-menu"
                    role="listbox"
                    aria-label="Mention agent options"
                    onKeyDown={onPickerMenuKeyDown}
                  >
                    <div className="pinpoint-picker-section">
                      <button
                        type="button"
                        role="option"
                        className="pinpoint-picker-option"
                        aria-selected={!mentionHandle}
                        onClick={() => {
                          setMentionHandle("");
                          setOpenPicker(null);
                        }}
                      >
                        <span className="pinpoint-picker-option-glyph is-empty" aria-hidden="true">
                          <AtSign size={14} />
                        </span>
                        <span className="pinpoint-picker-option-copy">
                          <strong>No @agent</strong>
                          <span>Post without pinging an agent</span>
                        </span>
                        <span className="pinpoint-picker-check" aria-hidden="true">
                          {!mentionHandle && <Check size={14} />}
                        </span>
                      </button>
                    </div>

                    {inChannelAgents.length > 0 && (
                      <div className="pinpoint-picker-section">
                        <div className="pinpoint-picker-section-label">
                          {selectedDestination
                            ? `In ${selectedDestination.group === "thread" ? selectedDestination.subtitle : `#${selectedDestination.title}`}`
                            : "In channel"}
                        </div>
                        {inChannelAgents.map((agent) => (
                          <button
                            key={agent.id}
                            type="button"
                            role="option"
                            className="pinpoint-picker-option"
                            aria-selected={mentionHandle === agent.handle}
                            onClick={() => {
                              setMentionHandle(agent.handle);
                              setOpenPicker(null);
                            }}
                          >
                            <AgentAvatar
                              agent={avatarOnlyAgent(agent)}
                              size="sm"
                              showStatus={false}
                              className="pinpoint-picker-option-avatar"
                            />
                            <span className="pinpoint-picker-option-copy">
                              <strong>{agent.display_name}</strong>
                              <span>@{agent.handle}</span>
                            </span>
                            {session.mode === "live-ui"
                              && liveDefaults.mentionHandle?.toLowerCase() === agent.handle.toLowerCase() && (
                              <span className="pinpoint-kind-badge is-default">Default</span>
                            )}
                            <span className="pinpoint-picker-check" aria-hidden="true">
                              {mentionHandle === agent.handle && <Check size={14} />}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}

                    {otherAgents.length > 0 && (
                      <div className="pinpoint-picker-section">
                        {inChannelAgents.length > 0 && (
                          <div className="pinpoint-picker-section-label">Other agents</div>
                        )}
                        {otherAgents.map((agent) => (
                          <button
                            key={agent.id}
                            type="button"
                            role="option"
                            className="pinpoint-picker-option"
                            aria-selected={mentionHandle === agent.handle}
                            onClick={() => {
                              setMentionHandle(agent.handle);
                              setOpenPicker(null);
                            }}
                          >
                            <AgentAvatar
                              agent={avatarOnlyAgent(agent)}
                              size="sm"
                              showStatus={false}
                              className="pinpoint-picker-option-avatar"
                            />
                            <span className="pinpoint-picker-option-copy">
                              <strong>{agent.display_name}</strong>
                              <span>@{agent.handle}</span>
                            </span>
                            {session.mode === "live-ui"
                              && liveDefaults.mentionHandle?.toLowerCase() === agent.handle.toLowerCase() && (
                              <span className="pinpoint-kind-badge is-default">Default</span>
                            )}
                            <span className="pinpoint-picker-check" aria-hidden="true">
                              {mentionHandle === agent.handle && <Check size={14} />}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {session.mode === "live-ui" && selectedDestination && (
                <button
                  type="button"
                  className={`pinpoint-default-btn ${isCurrentTargetDefault ? "active" : ""}`}
                  aria-label={isCurrentTargetDefault ? "Clear default Live UI target" : "Set as default Live UI target"}
                  aria-pressed={isCurrentTargetDefault}
                  title={
                    isCurrentTargetDefault
                      ? `Default Live UI target (${selectedDestination.channelKind === "dm" ? `DM · ${selectedDestination.title}` : `#${selectedDestination.title}`}${effectiveDefaultMention ? ` · @${effectiveDefaultMention}` : ""}) — click to clear`
                      : `Set ${selectedDestination.channelKind === "dm" ? `DM · ${selectedDestination.title}` : `#${selectedDestination.title}`}${effectiveDefaultMention ? ` · @${effectiveDefaultMention}` : ""} as default Live UI target`
                  }
                  onClick={handleToggleLiveDefault}
                >
                  <Star size={15} fill={isCurrentTargetDefault ? "currentColor" : "none"} />
                </button>
              )}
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
              onCompositionStart={() => {
                isNoteComposingRef.current = true;
              }}
              onCompositionEnd={() => {
                isNoteComposingRef.current = false;
                lastNoteCompositionEndMsRef.current = performance.now();
              }}
              onBlur={() => {
                isNoteComposingRef.current = false;
              }}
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
