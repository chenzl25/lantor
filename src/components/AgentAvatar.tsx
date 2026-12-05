import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from "react";
import { createPortal } from "react-dom";
import { cachedIdenticon, diceBearAvatarCache, diceBearKey, parseDiceBearAvatar } from "../avatar-rendering";
import {
  ANTIGRAVITY_EXECUTION_MODES,
  ANTIGRAVITY_REASONING_EFFORTS,
  CLAUDE_REASONING_EFFORTS,
  CODEX_REASONING_EFFORTS,
  CODEX_SERVICE_TIERS,
  RUNTIME_PRESETS,
  modelLabel,
  splitAntigravityLegacyModel,
  type Agent,
} from "../types";
import {
  DEFAULT_HIGH_CONTEXT_WARN_TOKENS,
  contextWatermarkTone,
  formatContextSummary,
  formatTokenCount,
  useAgentContextTokens,
} from "../agent-context";
import { AgentCliUpdateHint } from "./AgentCliVersion";
import {
  AgentQuotaCards,
  AgentRecentActivityCard,
  hasActionableQuota,
  subscriptionStatusLabel,
  titleCaseIdentifier,
} from "./AgentSubscriptionUsage";

type AgentAvatarProps = {
  agent: Pick<Agent, "handle" | "display_name" | "status"> &
    Partial<Pick<Agent, "id" | "runtime" | "model" | "reasoning_effort" | "service_tier" | "execution_mode" | "role" | "avatar" | "description" | "subscription_status" | "context_limit_tokens">>;
  size?: "sm" | "md" | "lg";
  className?: string;
  title?: string;
  showStatus?: boolean;
};

type ProfilePopoverPosition = {
  left: number;
  top: number;
  arrowLeft: number;
  maxHeight: number;
  placement: "above" | "below";
};

const PROFILE_POPOVER_WIDTH = 300;
const PROFILE_POPOVER_ESTIMATED_HEIGHT = 320;
const PROFILE_POPOVER_GAP = 10;
const PROFILE_POPOVER_VIEWPORT_MARGIN = 12;
const PROFILE_POPOVER_MEDIA_QUERY = "(hover: hover) and (pointer: fine) and (min-width: 761px)";
const ANTIGRAVITY_DEFAULT_CONTEXT_WINDOW = 1_000_000;

function isImageAvatar(value: string) {
  return /^https?:\/\//i.test(value) || /^data:image\//i.test(value) || value.startsWith("/api/avatars/");
}

function avatarGlyph(value: string) {
  return Array.from(value).slice(0, 2).join("");
}

function compactProfileText(value: string | null | undefined, fallback = "") {
  const trimmed = value?.trim();
  if (!trimmed) return fallback;
  return trimmed.length > 110 ? `${trimmed.slice(0, 107).trimEnd()}...` : trimmed;
}

/** Suppresses default boilerplate role/description strings so hover headers stay clean. */
function customRoleText(value: string | null | undefined) {
  const text = compactProfileText(value);
  return text && text.toLowerCase() !== "agent" ? text : "";
}

function customDescriptionText(value: string | null | undefined) {
  const text = compactProfileText(value);
  return text && text.toLowerCase() !== "local agent" ? text : "";
}

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max);
}

function getProfilePopoverPosition(
  rect: DOMRect,
  height = PROFILE_POPOVER_ESTIMATED_HEIGHT,
  width = PROFILE_POPOVER_WIDTH,
): ProfilePopoverPosition {
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const maxLeft = Math.max(
    PROFILE_POPOVER_VIEWPORT_MARGIN,
    viewportWidth - width - PROFILE_POPOVER_VIEWPORT_MARGIN,
  );
  const anchorCenter = rect.left + rect.width / 2;
  const left = clamp(
    anchorCenter - width / 2,
    PROFILE_POPOVER_VIEWPORT_MARGIN,
    maxLeft,
  );
  const arrowLeft = clamp(anchorCenter - left, 18, width - 18);
  const roomAbove = rect.top - PROFILE_POPOVER_GAP - PROFILE_POPOVER_VIEWPORT_MARGIN;
  const roomBelow = viewportHeight - rect.bottom - PROFILE_POPOVER_GAP - PROFILE_POPOVER_VIEWPORT_MARGIN;
  const placement = roomAbove >= height || roomAbove >= roomBelow ? "above" : "below";
  const maxHeight = Math.max(0, placement === "above" ? roomAbove : roomBelow);
  const visibleHeight = Math.min(height, maxHeight);
  const preferredTop = placement === "above"
    ? rect.top - PROFILE_POPOVER_GAP - visibleHeight
    : rect.bottom + PROFILE_POPOVER_GAP;
  const maxTop = Math.max(
    PROFILE_POPOVER_VIEWPORT_MARGIN,
    viewportHeight - visibleHeight - PROFILE_POPOVER_VIEWPORT_MARGIN,
  );
  const top = clamp(preferredTop, PROFILE_POPOVER_VIEWPORT_MARGIN, maxTop);
  return { left, top, arrowLeft, maxHeight, placement };
}

function canOpenProfilePopover() {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia(PROFILE_POPOVER_MEDIA_QUERY).matches;
}

function useProfilePopoverEnabled() {
  const [enabled, setEnabled] = useState(canOpenProfilePopover);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;

    const mediaQuery = window.matchMedia(PROFILE_POPOVER_MEDIA_QUERY);
    const syncEnabled = () => setEnabled(mediaQuery.matches);

    syncEnabled();
    mediaQuery.addEventListener("change", syncEnabled);
    return () => {
      mediaQuery.removeEventListener("change", syncEnabled);
    };
  }, []);

  return enabled;
}

function runtimeDisplayLabel(runtime: string | undefined) {
  if (!runtime) return "";
  return RUNTIME_PRESETS[runtime]?.label ?? runtime;
}

function effortDisplayLabel(runtime: string | undefined, effort: string | undefined) {
  const normalized = effort?.trim().toLowerCase() ?? "";
  if (!normalized) return "";
  const list = runtime === "antigravity"
    ? ANTIGRAVITY_REASONING_EFFORTS
    : runtime === "claude"
      ? CLAUDE_REASONING_EFFORTS
      : CODEX_REASONING_EFFORTS;
  return list.find((item) => item.value === normalized)?.label ?? normalized;
}

function serviceTierDisplayLabel(tier: string | undefined) {
  const normalized = tier?.trim().toLowerCase() ?? "";
  if (!normalized) return "";
  return CODEX_SERVICE_TIERS.find((item) => item.value === normalized)?.label ?? tier?.trim() ?? "";
}

function executionModeDisplayLabel(mode: string | undefined) {
  const normalized = mode?.trim().toLowerCase() ?? "";
  if (!normalized) return "";
  return ANTIGRAVITY_EXECUTION_MODES.find((item) => item.value === normalized)?.label ?? mode?.trim() ?? "";
}

function statusDisplayLabel(status: string) {
  switch (status) {
    case "running":
    case "working":
      return "Working";
    case "idle":
      return "Idle";
    case "error":
      return "Error";
    case "stopped":
      return "Stopped";
    default:
      return status ? `${status.charAt(0).toUpperCase()}${status.slice(1)}` : "Idle";
  }
}

export function AgentAvatar(props: AgentAvatarProps) {
  const { agent } = props;
  // Real agents carry the subscription_status field even before any provider snapshot;
  // owner avatars and form previews omit it. Enable unified hover profile cards for
  // every active runtime (Codex, Claude Code, Antigravity, etc.).
  const hasProfileCard = "subscription_status" in agent
    && Boolean(agent.runtime)
    && agent.status !== "deleted";
  return hasProfileCard ? <AgentAvatarWithProfile {...props} /> : <AgentAvatarImage {...props} />;
}

const AgentAvatarImage = memo(function AgentAvatarImage({ agent, size = "md", className = "", title, showStatus = true }: AgentAvatarProps) {
  const seedText = agent.id || `${agent.handle}:${agent.display_name}:${agent.runtime ?? ""}`;
  const identicon = useMemo(() => cachedIdenticon(seedText), [seedText]);
  const customAvatar = agent.avatar?.trim();
  const diceBearSpec = useMemo(() => customAvatar ? parseDiceBearAvatar(customAvatar, seedText) : null, [customAvatar, seedText]);
  const specKey = diceBearSpec ? diceBearKey(diceBearSpec) : null;
  const imageAvatar = Boolean(customAvatar && !diceBearSpec && isImageAvatar(customAvatar));
  const isDeletedAgent = agent.status === "deleted";
  const [loadedAvatar, setLoadedAvatar] = useState<{ key: string; uri: string } | null>(() => {
    const uri = diceBearSpec && diceBearAvatarCache.get(diceBearSpec);
    return uri && specKey ? { key: specKey, uri } : null;
  });
  const diceBearAvatar = diceBearSpec
    ? diceBearAvatarCache.get(diceBearSpec) ?? (loadedAvatar?.key === specKey ? loadedAvatar.uri : null)
    : null;
  const [failedImageAvatar, setFailedImageAvatar] = useState("");
  const style = {
    "--avatar-color": identicon.foreground,
    "--avatar-bg": identicon.background,
  } as CSSProperties;

  useEffect(() => {
    if (!diceBearSpec) return;
    const cached = diceBearAvatarCache.get(diceBearSpec);
    if (cached) {
      const key = diceBearKey(diceBearSpec);
      // Another row may have resolved the shared request between render/effect.
      setLoadedAvatar((current) => current?.key === key && current.uri === cached ? current : { key, uri: cached });
      return;
    }

    let cancelled = false;
    diceBearAvatarCache.load(diceBearSpec).then((uri) => {
      if (!cancelled) setLoadedAvatar({ key: diceBearKey(diceBearSpec), uri });
    }).catch(() => { /* Keep the identicon fallback; a later mount can retry. */ });

    return () => {
      cancelled = true;
    };
  }, [diceBearSpec]);

  useEffect(() => {
    setFailedImageAvatar("");
  }, [customAvatar]);

  return (
    <span
      className={`avatar agent-avatar agent-avatar-${size} status-${agent.status} ${className}`.trim()}
      data-agent-deleted={isDeletedAgent ? "true" : "false"}
      data-show-status={showStatus ? "true" : "false"}
      style={style}
      title={title}
      aria-hidden={!title}
    >
      {diceBearAvatar ? (
        <img className="agent-avatar-image" src={diceBearAvatar} alt="" aria-hidden="true" />
      ) : customAvatar && imageAvatar && failedImageAvatar !== customAvatar ? (
        <img
          className="agent-avatar-image"
          src={customAvatar}
          alt=""
          aria-hidden="true"
          onError={() => setFailedImageAvatar(customAvatar)}
        />
      ) : customAvatar && !diceBearSpec && !imageAvatar ? (
        <span className="agent-avatar-glyph" aria-hidden="true">{avatarGlyph(customAvatar)}</span>
      ) : (
        <span className="agent-avatar-pixels" aria-hidden="true">
          {identicon.cells.map((filled, index) => (
            <span key={index} className={filled ? "filled" : ""} />
          ))}
        </span>
      )}
    </span>
  );
}, (previous, next) => (
  previous.size === next.size && previous.className === next.className
  && previous.title === next.title && previous.showStatus === next.showStatus
  // Only fields read by this image component matter; subscription/profile
  // refreshes can replace agent objects without changing the avatar.
  && previous.agent.id === next.agent.id && previous.agent.handle === next.agent.handle
  && previous.agent.display_name === next.agent.display_name && previous.agent.runtime === next.agent.runtime
  && previous.agent.avatar === next.agent.avatar && previous.agent.status === next.agent.status
));

/** Live context meter card, subscribed to AgentContextStore while the hover card is open. */
function AgentHoverContextCard({
  agentId,
  runtime,
  limitTokens,
}: {
  agentId: string;
  runtime: string | undefined;
  limitTokens?: number | null;
}) {
  const tokens = useAgentContextTokens(agentId);
  if (tokens === null) return null;
  const hasExplicitCap = Boolean(limitTokens && limitTokens > 0);
  const guideCap = hasExplicitCap
    ? (limitTokens as number)
    : runtime === "antigravity"
      ? ANTIGRAVITY_DEFAULT_CONTEXT_WINDOW
      : DEFAULT_HIGH_CONTEXT_WARN_TOKENS;
  const fillPercent = guideCap > 0 ? Math.min(100, Math.round((tokens / guideCap) * 100)) : 0;
  const tone = contextWatermarkTone(tokens, limitTokens);
  const cardTone = tone === "critical" ? "danger" : tone === "warn" ? "warning" : "available";

  return (
    <div className={`subscription-card agent-hover-context-card tone-${cardTone}`} data-tone={tone}>
      <div className="subscription-card-head">
        <span>Context</span>
        <strong className="agent-avatar-profile-context" data-tone={tone}>
          {formatContextSummary(tokens, limitTokens)}
        </strong>
      </div>
      <div
        className="subscription-meter"
        role="progressbar"
        aria-label="Context usage"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={fillPercent}
      >
        <span style={{ width: `${Math.max(tokens > 0 ? 3 : 0, fillPercent)}%` }} />
      </div>
      <div className="subscription-card-meta">
        <span>
          {fillPercent}% of {formatTokenCount(guideCap)} {hasExplicitCap ? "cap" : "window"}
        </span>
      </div>
    </div>
  );
}

export function AgentAvatarWithProfile({
  agent,
  size = "md",
  className = "",
  title,
  showStatus = true,
}: AgentAvatarProps) {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tooltipId = useId();
  const profilePopoverEnabled = useProfilePopoverEnabled();
  const [isProfileOpen, setIsProfileOpen] = useState(false);
  const [profilePosition, setProfilePosition] = useState<ProfilePopoverPosition | null>(null);

  const isAntigravity = agent.runtime === "antigravity";
  const isCliCheckedRuntime = agent.runtime === "codex" || agent.runtime === "claude";
  const splitAgy = isAntigravity && agent.model ? splitAntigravityLegacyModel(agent.model) : null;
  const resolvedModel = splitAgy ? splitAgy.model : (agent.model ?? "");
  const resolvedModelLabel = resolvedModel ? modelLabel(resolvedModel) : "";
  const resolvedEffort = effortDisplayLabel(
    agent.runtime,
    agent.reasoning_effort?.trim() || splitAgy?.effort || "",
  );
  const resolvedMode = isAntigravity ? executionModeDisplayLabel(agent.execution_mode) : "";
  const resolvedTier = agent.runtime === "codex" ? serviceTierDisplayLabel(agent.service_tier) : "";
  const hasModelConfig = Boolean(resolvedModelLabel || resolvedEffort || resolvedMode || resolvedTier);

  const subscription = agent.subscription_status ?? null;
  const showQuota = hasActionableQuota(subscription);
  const runtimeHeaderLabel = subscription?.plan
    ? `${runtimeDisplayLabel(subscription.provider || agent.runtime)} · ${titleCaseIdentifier(subscription.plan)}`
    : runtimeDisplayLabel(agent.runtime);

  const role = customRoleText(agent.role);
  const description = agent.status === "deleted"
    ? "This agent has been deleted."
    : customDescriptionText(agent.description);

  const updateProfilePosition = useCallback(() => {
    const rect = anchorRef.current?.getBoundingClientRect();
    if (!rect) return;
    setProfilePosition(getProfilePopoverPosition(
      rect,
      cardRef.current?.offsetHeight,
      cardRef.current?.offsetWidth,
    ));
  }, []);

  useLayoutEffect(() => {
    if (!profilePopoverEnabled || !isProfileOpen) return;
    updateProfilePosition();
    const observer = new ResizeObserver(updateProfilePosition);
    if (cardRef.current) observer.observe(cardRef.current);
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setIsProfileOpen(false);
    };
    window.addEventListener("resize", updateProfilePosition);
    window.addEventListener("scroll", updateProfilePosition, true);
    window.addEventListener("keydown", dismissOnEscape);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", updateProfilePosition);
      window.removeEventListener("scroll", updateProfilePosition, true);
      window.removeEventListener("keydown", dismissOnEscape);
    };
  }, [isProfileOpen, profilePopoverEnabled, updateProfilePosition]);

  useEffect(() => {
    if (!profilePopoverEnabled) {
      setIsProfileOpen(false);
      setProfilePosition(null);
    }
  }, [profilePopoverEnabled]);

  useEffect(() => () => {
    if (closeTimerRef.current !== null) clearTimeout(closeTimerRef.current);
  }, []);

  const openProfile = useCallback(() => {
    if (closeTimerRef.current !== null) clearTimeout(closeTimerRef.current);
    if (profilePopoverEnabled) {
      updateProfilePosition();
      setIsProfileOpen(true);
    }
  }, [profilePopoverEnabled, updateProfilePosition]);

  const closeProfile = useCallback((event: ReactMouseEvent) => {
    // A card that grows can cover the avatar for a frame before it is placed
    // again. The pointer then leaves the card for the avatar without leaving
    // the anchor, so the anchor never sees it enter again: stay open.
    const next = event.relatedTarget;
    if (next instanceof Node && (anchorRef.current?.contains(next) || cardRef.current?.contains(next))) return;
    if (closeTimerRef.current !== null) clearTimeout(closeTimerRef.current);
    closeTimerRef.current = setTimeout(() => setIsProfileOpen(false), 120);
  }, []);

  const profileCard =
    profilePopoverEnabled && isProfileOpen && profilePosition && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={cardRef}
            id={tooltipId}
            role="tooltip"
            className={`agent-avatar-profile-card agent-avatar-profile-card-visible agent-avatar-profile-card-${profilePosition.placement}`}
            onMouseEnter={openProfile}
            onMouseLeave={closeProfile}
            onClick={(event) => event.stopPropagation()}
            style={
              {
                left: profilePosition.left,
                top: profilePosition.top,
                maxHeight: profilePosition.maxHeight,
                "--agent-avatar-profile-arrow-left": `${profilePosition.arrowLeft}px`,
              } as CSSProperties
            }
          >
            <AgentAvatarImage agent={agent} size="md" className="agent-avatar-profile-image" />
            <span className="agent-avatar-profile-copy">
              <span className="agent-avatar-profile-title-row">
                <span className="agent-avatar-profile-name">{agent.display_name}</span>
                <span className={`agent-avatar-status-pill status-${agent.status}`}>
                  {statusDisplayLabel(agent.status)}
                </span>
              </span>
              <span className="agent-avatar-profile-handle">@{agent.handle}</span>
              {role ? <span className="agent-avatar-profile-role">{role}</span> : null}
              {description ? <span className="agent-avatar-profile-description">{description}</span> : null}
            </span>

            {isCliCheckedRuntime && <AgentCliUpdateHint agent={agent} />}

            <section className="detail-section agent-avatar-unified">
              <div className="detail-section-head">
                <h4>Runtime</h4>
                <span>{runtimeHeaderLabel}</span>
              </div>

              {showQuota && subscription && (subscription.status === "limited" || subscription.status === "warning") && (
                <div className="subscription-summary">
                  <span className={`subscription-status status-${subscription.status}`}>
                    {subscriptionStatusLabel(subscription.status)}
                  </span>
                </div>
              )}

              <div className="agent-hover-stack">
                {hasModelConfig && (
                  <div className="subscription-card agent-hover-model-card">
                    <div className="subscription-card-head">
                      <span>Model</span>
                      <strong>{resolvedModelLabel || runtimeDisplayLabel(agent.runtime)}</strong>
                    </div>
                    {(resolvedEffort || resolvedMode || resolvedTier) && (
                      <div className="agent-hover-model-chips">
                        {resolvedEffort && <span className="agent-hover-chip">Thinking: {resolvedEffort}</span>}
                        {resolvedMode && <span className="agent-hover-chip">Mode: {resolvedMode}</span>}
                        {resolvedTier && <span className="agent-hover-chip">{resolvedTier}</span>}
                      </div>
                    )}
                  </div>
                )}

                {agent.id && (
                  <AgentHoverContextCard
                    agentId={agent.id}
                    runtime={agent.runtime}
                    limitTokens={agent.context_limit_tokens}
                  />
                )}

                {showQuota && subscription && (
                  <AgentQuotaCards subscription={subscription} showMeta />
                )}

                {agent.id && (
                  <AgentRecentActivityCard
                    agentId={agent.id}
                    refreshKey={`${agent.status}:${subscription?.observed_at ?? ""}`}
                  />
                )}
              </div>
            </section>
          </div>,
          document.body,
        )
      : null;

  return (
    <span
      ref={anchorRef}
      className="agent-avatar-profile-anchor"
      aria-describedby={isProfileOpen ? tooltipId : undefined}
      onMouseEnter={openProfile}
      onMouseLeave={closeProfile}
      onClick={() => setIsProfileOpen(false)}
    >
      <AgentAvatarImage agent={agent} size={size} className={className} showStatus={showStatus} title={profilePopoverEnabled ? undefined : title} />
      {profileCard}
    </span>
  );
}
