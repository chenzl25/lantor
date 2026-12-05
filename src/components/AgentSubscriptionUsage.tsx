import { useEffect, useState } from "react";
import { apiInvoke } from "../apiClient";
import {
  RUNTIME_PRESETS,
  type Agent,
  type AgentSpend,
  type AgentSubscriptionStatus,
  type AgentSubscriptionWindow,
} from "../types";
import { formatRelativeTime } from "../ui-utils";

export function titleCaseIdentifier(value: string) {
  return value
    .split(/[_-]+/)
    .filter(Boolean)
    .map((part) => {
      const lower = part.toLowerCase();
      if (lower === "ai" || lower === "api") return lower.toUpperCase();
      return `${part.charAt(0).toUpperCase()}${part.slice(1)}`;
    })
    .join(" ");
}

export function subscriptionStatusLabel(status: string) {
  if (status === "available") return "Available";
  if (status === "warning") return "Near limit";
  if (status === "limited") return "Limit reached";
  if (status === "unavailable") return "Unavailable";
  return titleCaseIdentifier(status || "unknown");
}

function subscriptionTone(window: AgentSubscriptionWindow) {
  const remaining = 100 - window.used_percent;
  if (remaining <= 10) return "danger";
  if (remaining <= 25) return "warning";
  return "available";
}

function formatSubscriptionPercent(value: number) {
  const clamped = Math.max(0, Math.min(100, value));
  if (clamped > 0 && clamped < 1) return "<1";
  return String(Math.round(clamped));
}

function formatSubscriptionReset(resetsAt: number | null) {
  if (resetsAt === null || !Number.isFinite(resetsAt)) return "Reset time unknown";
  const date = new Date(resetsAt * 1000);
  if (Number.isNaN(date.getTime())) return "Reset time unknown";
  const remainingMs = date.getTime() - Date.now();
  if (remainingMs <= 0) return "Resetting soon";
  const totalMinutes = Math.max(1, Math.ceil(remainingMs / 60_000));
  if (totalMinutes < 60) return `Resets in ${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (totalHours < 24) return `Resets in ${totalHours}h${minutes > 0 ? ` ${minutes}m` : ""}`;
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return `Resets in ${days}d${hours > 0 ? ` ${hours}h` : ""}`;
}

function subscriptionResetTitle(resetsAt: number | null) {
  if (resetsAt === null || !Number.isFinite(resetsAt)) return undefined;
  const date = new Date(resetsAt * 1000);
  return Number.isNaN(date.getTime()) ? undefined : date.toLocaleString();
}

export function subscriptionStatusIsStale(observedAt: string) {
  const observed = new Date(observedAt).getTime();
  return Number.isNaN(observed) || Date.now() - observed > 30 * 60_000;
}

function runtimeLabel(runtime: string) {
  return RUNTIME_PRESETS[runtime]?.label ?? runtime;
}

export function formatActivityCount(value: number) {
  return Math.max(0, Math.round(value)).toLocaleString("en-US");
}

/** Visible subscription windows, filtering internal Codex spark entries. */
export function visibleSubscriptionWindows(subscription: AgentSubscriptionStatus | null | undefined) {
  return subscription?.windows.filter((window) =>
    subscription.provider !== "codex" || !window.id.startsWith("codex_bengalfox:")
  ) ?? [];
}

/** What the account has instead of (or alongside) usage windows: credits, per-use billing, or unmetered quota. */
export function creditsSummary(
  subscription: Pick<AgentSubscriptionStatus, "status" | "credits"> & Partial<Pick<AgentSubscriptionStatus, "billing">>,
  hasWindows = false,
) {
  const credits = subscription.credits;
  const note = subscription.status === "limited"
    ? "Spend limit reached"
    : hasWindows
      ? "Extra credits"
      : "No usage windows";
  if (credits?.unlimited) return { label: "Credits", value: "Unlimited", note };
  if (credits?.balance != null) {
    const balance = Number(credits.balance);
    const value = Number.isFinite(balance)
      ? balance.toLocaleString("en-US", { maximumFractionDigits: 2 })
      : credits.balance;
    return { label: "Credits", value: `${value} left`, note };
  }
  if (subscription.billing === "unmetered") {
    return {
      label: "Quota",
      value: "No account cap",
      note: subscription.status === "limited" ? "Usage limit reached" : "No quota summary",
    };
  }
  return { label: "Billing", value: "Pay as you go", note };
}

/** The last activity payload read per agent, so reopening a hover card starts at full height. */
const lastActivityPayload = new Map<string, AgentSpend>();

export function useAgentActivityPayload(agentId: string | undefined, refreshKey: string) {
  const [payload, setPayload] = useState<AgentSpend | null>(() => (agentId ? lastActivityPayload.get(agentId) ?? null : null));
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!agentId) return;
    let current = true;
    apiInvoke("load_agent_spend", { agentId }).then(
      (next) => {
        if (next) lastActivityPayload.set(agentId, next);
        if (!current) return;
        setPayload(next);
        setFailed(false);
      },
      () => {
        if (current) setFailed(true);
      },
    );
    return () => { current = false; };
  }, [agentId, refreshKey]);

  return { payload, failed };
}

/**
 * Exact 24h / 7d activity summary (runs, commands, file edits) from SQLite
 * `agent_runs`, uniform across Codex, Claude Code, and Antigravity.
 */
export function AgentRecentActivityCard({
  agentId,
  refreshKey = "",
}: {
  agentId: string | undefined;
  refreshKey?: string;
}) {
  const { payload, failed } = useAgentActivityPayload(agentId, refreshKey);
  const activity = payload?.activity ?? null;
  const fallbackRuns = payload?.agent?.runs_last_month ?? null;

  return (
    <div className="subscription-card agent-activity-card">
      <div className="subscription-card-head">
        <span>Activity</span>
        <span className="agent-activity-span">24h · 7d</span>
      </div>
      {activity ? (
        activity.last_week.runs > 0 || activity.last_day.runs > 0 ? (
          <div className="agent-activity-grid" role="table" aria-label="Recent agent activity">
            <div className="agent-activity-row is-head" role="row">
              <span role="columnheader" aria-label="Window" />
              <span role="columnheader">Runs</span>
              <span role="columnheader">Cmds</span>
              <span role="columnheader">Edits</span>
            </div>
            <div className="agent-activity-row" role="row">
              <span className="agent-activity-window" role="rowheader">24h</span>
              <strong role="cell">{formatActivityCount(activity.last_day.runs)}</strong>
              <strong role="cell">{formatActivityCount(activity.last_day.commands)}</strong>
              <strong role="cell">{formatActivityCount(activity.last_day.file_edits)}</strong>
            </div>
            <div className="agent-activity-row" role="row">
              <span className="agent-activity-window" role="rowheader">7d</span>
              <strong role="cell">{formatActivityCount(activity.last_week.runs)}</strong>
              <strong role="cell">{formatActivityCount(activity.last_week.commands)}</strong>
              <strong role="cell">{formatActivityCount(activity.last_week.file_edits)}</strong>
            </div>
          </div>
        ) : (
          <div className="subscription-card-meta">
            <span>No runs in the last 7 days</span>
          </div>
        )
      ) : fallbackRuns !== null ? (
        <div className="subscription-card-meta">
          <span>
            {fallbackRuns > 0
              ? `${formatActivityCount(fallbackRuns)} runs in the last 30 days`
              : "No recent runs"}
          </span>
        </div>
      ) : (
        <div className="subscription-card-meta">
          <span>{failed ? "Couldn’t load activity" : "Loading…"}</span>
        </div>
      )}
    </div>
  );
}

/** Real provider quota/billing cards (usage windows, credits, pay-as-you-go, or unmetered quota). */
export function AgentQuotaCards({
  subscription,
  showMeta = false,
}: {
  subscription: AgentSubscriptionStatus;
  showMeta?: boolean;
}) {
  const windows = visibleSubscriptionWindows(subscription);
  const hasExplicitCredits = Boolean(subscription.credits?.unlimited || subscription.credits?.balance != null);
  const updatedText = `Updated ${formatRelativeTime(subscription.observed_at)}${subscriptionStatusIsStale(subscription.observed_at) ? " · stale" : ""}`;

  if (windows.length > 0) {
    const extraCredits = hasExplicitCredits ? creditsSummary(subscription, true) : null;
    return (
      <>
        {windows.map((window) => {
          const remaining = Math.max(0, Math.min(100, 100 - window.used_percent));
          const tone = subscriptionTone(window);
          return (
            <div className={`subscription-card tone-${tone}`} key={window.id}>
              <div className="subscription-card-head">
                <span>{window.label}</span>
                <strong>{formatSubscriptionPercent(remaining)}% left</strong>
              </div>
              <div
                className="subscription-meter"
                role="progressbar"
                aria-label={`${window.label} subscription remaining`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(remaining)}
              >
                <span style={{ width: `${remaining}%` }} />
              </div>
              <div className="subscription-card-meta">
                <span>{formatSubscriptionPercent(window.used_percent)}% used</span>
                <time title={subscriptionResetTitle(window.resets_at)}>
                  {formatSubscriptionReset(window.resets_at)}
                </time>
              </div>
            </div>
          );
        })}
        {extraCredits && (
          <div className={`subscription-card tone-${subscription.status === "limited" ? "danger" : "available"}`}>
            <div className="subscription-card-head">
              <span>{extraCredits.label}</span>
              <strong>{extraCredits.value}</strong>
            </div>
            <div className="subscription-card-meta">
              <span>{extraCredits.note}</span>
              {showMeta && (
                <time title={subscription.observed_at}>{updatedText}</time>
              )}
            </div>
          </div>
        )}
        {showMeta && !extraCredits && (
          <time className="agent-hover-quota-updated" title={subscription.observed_at}>
            {updatedText}
          </time>
        )}
      </>
    );
  }

  const credits = creditsSummary(subscription);
  return (
    <div className={`subscription-card tone-${subscription.status === "limited" ? "danger" : "available"}`}>
      <div className="subscription-card-head">
        <span>{credits.label}</span>
        <strong>{credits.value}</strong>
      </div>
      <div className="subscription-card-meta">
        <span>{credits.note}</span>
        {showMeta && (
          <time title={subscription.observed_at}>{updatedText}</time>
        )}
      </div>
    </div>
  );
}

export function AgentSubscriptionUsage({ agent, compact = false }: {
  agent: Pick<Agent, "runtime"> & Partial<Pick<Agent, "id" | "subscription_status">>;
  compact?: boolean;
}) {
  const subscription = agent.subscription_status;
  const windows = visibleSubscriptionWindows(subscription);
  return (
    <section className={compact ? "detail-section agent-avatar-subscription" : "detail-section subscription-section"}>
      <div className="detail-section-head">
        <h4>Plan &amp; activity</h4>
        <span>
          {subscription?.plan
            ? `${runtimeLabel(subscription.provider)} · ${titleCaseIdentifier(subscription.plan)}`
            : runtimeLabel(agent.runtime)}
        </span>
      </div>
      {subscription && (
        <div className="subscription-summary">
          <span className={`subscription-status status-${subscription.status}`}>
            {subscriptionStatusLabel(subscription.status)}
          </span>
          <small title={subscription.observed_at}>
            Updated {formatRelativeTime(subscription.observed_at)}
            {subscriptionStatusIsStale(subscription.observed_at) ? " · stale" : ""}
          </small>
        </div>
      )}
      <div className={windows.length > 0 ? "subscription-grid" : "subscription-grid windowless"}>
        {subscription && <AgentQuotaCards subscription={subscription} />}
        <AgentRecentActivityCard agentId={agent.id} refreshKey={subscription?.observed_at ?? ""} />
      </div>
    </section>
  );
}
