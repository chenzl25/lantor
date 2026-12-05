import {
  AlertCircle,
  ArrowRight,
  Check,
  ChevronDown,
  Clock3,
  Hand,
  Layers,
  Pencil,
  Square,
  Terminal,
  UserRound,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { NeedsYou } from "../decisions";
import type { FleetEntry, FleetSnapshot } from "../fleet-status";
import type { Agent } from "../types";
import { formatProgressDuration, phaseLabel, useSecondClock } from "./ActivityProgressDock";
import { AgentAvatar } from "./AgentAvatar";

type FleetIslandProps = {
  fleet: FleetSnapshot;
  needsYou: NeedsYou;
  hidden?: boolean;
  mobileHomeOpen?: boolean;
  onOpenEntry: (entry: FleetEntry) => void;
  onOpenAgent: (agent: Agent) => void;
  onOpenNeedsYou: () => void;
  onCancelWork?: (workItemId: string) => Promise<void>;
};

function FleetElapsed({ startedAt }: { startedAt: number }) {
  const now = useSecondClock();
  return <time className="fleet-elapsed">{formatProgressDuration(now - startedAt)}</time>;
}

function phaseTone(phase: string): string {
  switch (phase) {
    case "thinking":
      return "thinking";
    case "command":
    case "run_retry":
      return "command";
    case "file_edit":
      return "file";
    case "error":
    case "event_error":
    case "run_error":
      return "error";
    default:
      return "default";
  }
}

function phaseBadgeText(phase: string) {
  switch (phase) {
    case "queued":
      return "Queued";
    case "thinking":
      return "Thinking";
    case "command":
      return "Command";
    case "file_edit":
      return "File edit";
    case "tools":
      return "Tool";
    case "run_retry":
      return "Retrying";
    case "acting":
      return "Responding";
    case "error":
    case "event_error":
    case "run_error":
      return "Error";
    default:
      return phaseLabel(phase);
  }
}

function topNeedsYouPreview(needsYou: NeedsYou): { label: string; title: string } | null {
  const firstDecision = needsYou.decisions[0];
  if (firstDecision) {
    return {
      label: firstDecision.requester_handle ? `@${firstDecision.requester_handle} asks` : "Decision needed",
      title: firstDecision.title,
    };
  }
  const firstReview = needsYou.reviews[0];
  if (firstReview) {
    return {
      label: `Task #${firstReview.task.number} ready`,
      title: firstReview.task.title,
    };
  }
  return null;
}

export function FleetIsland({
  fleet,
  needsYou,
  hidden = false,
  mobileHomeOpen = false,
  onOpenEntry,
  onOpenAgent,
  onOpenNeedsYou,
  onCancelWork,
}: FleetIslandProps) {
  const [expanded, setExpanded] = useState(false);
  const [stopNotice, setStopNotice] = useState<string | null>(null);
  const [confirmStopKey, setConfirmStopKey] = useState<string | null>(null);
  const [stopBusy, setStopBusy] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (hidden || !fleet.visible) {
      setExpanded(false);
      setConfirmStopKey(null);
    }
  }, [hidden, fleet.visible]);

  useEffect(() => {
    if (!stopNotice) return;
    const timer = window.setTimeout(() => setStopNotice(null), 2_400);
    return () => window.clearTimeout(timer);
  }, [stopNotice]);

  useEffect(() => {
    if (!expanded) {
      setConfirmStopKey(null);
      return;
    }
    function onPointerDown(event: PointerEvent) {
      const root = rootRef.current;
      const target = event.target as Node | null;
      if (root && target && root.contains(target)) return;
      setExpanded(false);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (confirmStopKey) {
        setConfirmStopKey(null);
        return;
      }
      setExpanded(false);
    }
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [expanded, confirmStopKey]);

  async function submitFleetStop(entry: FleetEntry) {
    if (!entry.workItem || !onCancelWork || stopBusy) return;
    setStopBusy(true);
    try {
      await onCancelWork(entry.workItem.id);
      setConfirmStopKey(null);
      setStopNotice(`Stopping @${entry.agent.handle}…`);
    } finally {
      setStopBusy(false);
    }
  }

  if (hidden || !fleet.visible) return null;

  const primaryWorking = fleet.working[0] ?? null;
  const avatarAgents = (fleet.working.length > 0
    ? fleet.working
    : fleet.errors.length > 0
      ? fleet.errors
      : fleet.queued
  ).slice(0, 3).map((entry) => entry.agent);

  const tone: "working" | "error" | "attention" = fleet.working.length > 0
    ? "working"
    : fleet.errors.length > 0
      ? "error"
      : "attention";

  const pillLabel = fleet.working.length === 1 && primaryWorking
    ? `@${primaryWorking.agent.handle}`
    : fleet.working.length > 1
      ? `${fleet.working.length} working`
      : fleet.errors.length > 0
        ? `${fleet.errors.length} ${fleet.errors.length === 1 ? "agent error" : "agent errors"}`
        : fleet.queued.length > 0
          ? `${fleet.queued.length} queued`
          : `${fleet.needsYouCount} needs you`;

  const pillSubtext = fleet.working.length === 1 && primaryWorking
    ? primaryWorking.headline
    : fleet.working.length > 1 && primaryWorking
      ? `@${primaryWorking.agent.handle}: ${primaryWorking.headline}`
      : fleet.errors.length > 0
        ? fleet.errors[0].headline
        : fleet.queued.length > 0
          ? fleet.queued[0].headline
          : topNeedsYouPreview(needsYou)?.title ?? "";

  const onlyNeedsYou = fleet.working.length === 0 && fleet.queued.length === 0 && fleet.errors.length === 0;
  const needsPreview = topNeedsYouPreview(needsYou);

  const summaryBits = [
    fleet.working.length ? `${fleet.working.length} working` : null,
    fleet.queued.length ? `${fleet.queued.length} queued` : null,
    fleet.errors.length ? `${fleet.errors.length} error` : null,
    fleet.needsYouCount ? `${fleet.needsYouCount} needs you` : null,
  ].filter(Boolean).join(" · ");

  return (
    <div
      ref={rootRef}
      className={`fleet-island is-${tone} ${expanded ? "is-expanded" : ""} ${onlyNeedsYou ? "only-needs-you" : ""} ${mobileHomeOpen ? "on-mobile-home" : "on-mobile-surface"}`}
      data-fleet-island="true"
    >
      <div className="fleet-island-bar">
        <button
          type="button"
          className="fleet-island-pill"
          aria-expanded={onlyNeedsYou ? undefined : expanded}
          aria-label={onlyNeedsYou ? `Open Triage Deck: ${pillLabel}` : `Toggle agent fleet: ${summaryBits}`}
          onClick={() => {
            if (onlyNeedsYou) {
              onOpenNeedsYou();
              return;
            }
            setExpanded((current) => !current);
          }}
        >
          <span className={`fleet-island-dot is-${tone}`} aria-hidden="true" />
          {avatarAgents.length > 0 ? (
            <span className="fleet-island-avatars" aria-hidden="true">
              {avatarAgents.map((agent) => (
                <span key={agent.id} className="fleet-island-avatar-slot">
                  <AgentAvatar agent={agent} size="sm" showStatus={false} />
                </span>
              ))}
            </span>
          ) : (
            <Hand size={14} className="fleet-island-hand-icon" aria-hidden="true" />
          )}
          <span className="fleet-island-copy">
            <strong>{pillLabel}</strong>
            {pillSubtext && <span className="fleet-island-sub">{pillSubtext}</span>}
          </span>
          {primaryWorking?.startedAt && <FleetElapsed startedAt={primaryWorking.startedAt} />}
          {!onlyNeedsYou && (
            <ChevronDown
              size={14}
              className={`fleet-island-chevron ${expanded ? "is-open" : ""}`}
              aria-hidden="true"
            />
          )}
        </button>

        {!onlyNeedsYou && fleet.needsYouCount > 0 && (
          <button
            type="button"
            className="fleet-island-needs-chip"
            title="Open Triage Deck (⌘J)"
            aria-label={`Open Triage Deck (${fleet.needsYouCount} waiting)`}
            onClick={() => {
              setExpanded(false);
              onOpenNeedsYou();
            }}
          >
            <Hand size={12} aria-hidden="true" />
            <span>{fleet.needsYouCount}</span>
          </button>
        )}
      </div>

      {expanded && !onlyNeedsYou && (
        <section className="fleet-island-popover" aria-label="Agent fleet">
          <header className="fleet-island-popover-head">
            <div>
              <strong>Agent fleet</strong>
              <small>{summaryBits}</small>
            </div>
            {fleet.needsYouCount > 0 && (
              <button
                type="button"
                className="fleet-island-triage-btn"
                onClick={() => {
                  setExpanded(false);
                  onOpenNeedsYou();
                }}
              >
                <Layers size={13} aria-hidden="true" />
                <span>Triage ({fleet.needsYouCount})</span>
              </button>
            )}
          </header>

          <div className="fleet-island-popover-body">
            {stopNotice && (
              <div className="fleet-stop-notice" role="status">
                <Check size={13} aria-hidden="true" />
                <span>{stopNotice}</span>
              </div>
            )}
            {fleet.working.length > 0 && (
              <div className="fleet-island-group">
                {fleet.working.map((entry) => {
                  const canStopEntry = Boolean(onCancelWork && entry.workItem?.status === "running");
                  const isConfirmingStop = confirmStopKey === entry.key;
                  return (
                    <div key={entry.key} className={`fleet-entry-card is-working ${isConfirmingStop ? "is-stopping" : ""}`}>
                      <div className="fleet-entry-row is-working">
                        <button
                          type="button"
                          className="fleet-entry-main"
                          onClick={() => {
                            setExpanded(false);
                            onOpenEntry(entry);
                          }}
                        >
                          <span className="fleet-entry-avatar" aria-hidden="true">
                            <AgentAvatar agent={entry.agent} size="sm" showStatus={false} />
                          </span>
                          <span className="fleet-entry-content">
                            <span className="fleet-entry-top">
                              <strong>@{entry.agent.handle}</strong>
                              <span className={`fleet-phase-pill tone-${phaseTone(entry.phase)}`}>
                                {phaseBadgeText(entry.phase)}
                              </span>
                              {entry.channelName && <span className="fleet-channel-pill">{entry.channelName}</span>}
                              {entry.taskNumber !== null && <span className="fleet-channel-pill">#{entry.taskNumber}</span>}
                              {entry.startedAt && <FleetElapsed startedAt={entry.startedAt} />}
                            </span>
                            <span className="fleet-entry-headline">{entry.headline}</span>
                            {(entry.detail || entry.toolCalls || entry.queuedCount > 0) && (
                              <span className="fleet-entry-meta">
                                {entry.detail && <span className="fleet-entry-detail">{entry.detail}</span>}
                                {entry.toolCalls && (entry.toolCalls.commands > 0 || entry.toolCalls.edits > 0) && (
                                  <span className="fleet-entry-tools">
                                    {entry.toolCalls.commands > 0 && (
                                      <span><Terminal size={11} aria-hidden="true" /> {entry.toolCalls.commands}</span>
                                    )}
                                    {entry.toolCalls.edits > 0 && (
                                      <span><Pencil size={11} aria-hidden="true" /> {entry.toolCalls.edits}</span>
                                    )}
                                  </span>
                                )}
                                {entry.queuedCount > 0 && (
                                  <span className="fleet-entry-queued">+{entry.queuedCount} queued</span>
                                )}
                              </span>
                            )}
                          </span>
                        </button>
                        <div className="fleet-entry-actions">
                          {canStopEntry && (
                            <button
                              type="button"
                              className={`fleet-entry-stop ${isConfirmingStop ? "active" : ""}`}
                              title={`Stop @${entry.agent.handle}’s current run`}
                              aria-label={`Stop @${entry.agent.handle}`}
                              aria-expanded={isConfirmingStop}
                              onClick={() => {
                                setConfirmStopKey((current) => (current === entry.key ? null : entry.key));
                              }}
                            >
                              <Square size={12} aria-hidden="true" />
                            </button>
                          )}
                          <button
                            type="button"
                            className="fleet-entry-inspect"
                            title={`Inspect @${entry.agent.handle}`}
                            aria-label={`Inspect @${entry.agent.handle}`}
                            onClick={() => {
                              setExpanded(false);
                              onOpenAgent(entry.agent);
                            }}
                          >
                            <UserRound size={14} aria-hidden="true" />
                          </button>
                        </div>
                      </div>

                      {isConfirmingStop && (
                        <div className="fleet-stop-drawer" role="alertdialog" aria-label={`Confirm stopping @${entry.agent.handle}`}>
                          <div className="fleet-stop-confirm">
                            <span>Stop @{entry.agent.handle}&rsquo;s run?</span>
                            <button
                              type="button"
                              className="activity-stop-confirm-btn"
                              disabled={stopBusy}
                              onClick={() => void submitFleetStop(entry)}
                            >
                              {stopBusy ? "Stopping…" : "Stop run"}
                            </button>
                            <button
                              type="button"
                              className="activity-stop-cancel-btn"
                              disabled={stopBusy}
                              onClick={() => setConfirmStopKey(null)}
                            >
                              Keep running
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {fleet.queued.length > 0 && (
              <div className="fleet-island-group">
                <span className="fleet-group-label">
                  <Clock3 size={12} aria-hidden="true" /> Queued
                </span>
                {fleet.queued.map((entry) => (
                  <div key={entry.key} className="fleet-entry-row is-queued">
                    <button
                      type="button"
                      className="fleet-entry-main"
                      onClick={() => {
                        setExpanded(false);
                        onOpenEntry(entry);
                      }}
                    >
                      <span className="fleet-entry-avatar" aria-hidden="true">
                        <AgentAvatar agent={entry.agent} size="sm" showStatus={false} />
                      </span>
                      <span className="fleet-entry-content">
                        <span className="fleet-entry-top">
                          <strong>@{entry.agent.handle}</strong>
                          {entry.channelName && <span className="fleet-channel-pill">{entry.channelName}</span>}
                        </span>
                        <span className="fleet-entry-headline">{entry.headline}</span>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="fleet-entry-inspect"
                      title={`Inspect @${entry.agent.handle}`}
                      aria-label={`Inspect @${entry.agent.handle}`}
                      onClick={() => {
                        setExpanded(false);
                        onOpenAgent(entry.agent);
                      }}
                    >
                      <UserRound size={14} aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {fleet.errors.length > 0 && (
              <div className="fleet-island-group">
                <span className="fleet-group-label is-error">
                  <AlertCircle size={12} aria-hidden="true" /> Needs attention
                </span>
                {fleet.errors.map((entry) => (
                  <div key={entry.key} className="fleet-entry-row is-error">
                    <button
                      type="button"
                      className="fleet-entry-main"
                      onClick={() => {
                        setExpanded(false);
                        onOpenAgent(entry.agent);
                      }}
                    >
                      <span className="fleet-entry-avatar" aria-hidden="true">
                        <AgentAvatar agent={entry.agent} size="sm" showStatus={false} />
                      </span>
                      <span className="fleet-entry-content">
                        <span className="fleet-entry-top">
                          <strong>@{entry.agent.handle}</strong>
                          <span className="fleet-phase-pill tone-error">Error</span>
                        </span>
                        <span className="fleet-entry-headline">{entry.headline}</span>
                      </span>
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {needsPreview && (
            <button
              type="button"
              className="fleet-island-footer"
              onClick={() => {
                setExpanded(false);
                onOpenNeedsYou();
              }}
            >
              <Hand size={14} aria-hidden="true" />
              <span className="fleet-island-footer-text">
                <strong>{needsPreview.label}</strong>
                <small>{needsPreview.title}</small>
              </span>
              <ArrowRight size={14} aria-hidden="true" />
            </button>
          )}
        </section>
      )}
    </div>
  );
}
