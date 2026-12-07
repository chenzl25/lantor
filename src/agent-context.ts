import { createContext, useContext, useSyncExternalStore } from "react";
import type { Agent, AgentRun } from "./types";

type Listener = () => void;

/**
 * Each agent's context size: the input of its latest request that reported
 * one. A run in the list is newer than the agent's own figure, which comes
 * from its newest run when the agents load; the list holds only recent runs,
 * so an agent without one there keeps that figure.
 */
export function latestContextTokens(
  agents: readonly Agent[],
  runs: readonly AgentRun[],
): Map<string, number> {
  const resetAtByAgent = new Map<string, number>();
  for (const agent of agents) {
    if (!agent.session_reset_at) continue;
    const ms = Date.parse(agent.session_reset_at);
    if (Number.isFinite(ms)) resetAtByAgent.set(agent.id, ms);
  }
  const fromRuns = new Map<string, { startedAt: string; tokens: number }>();
  for (const run of runs) {
    const tokens = run.current_input_tokens ?? 0;
    if (tokens <= 0) continue;
    const resetAtMs = resetAtByAgent.get(run.agent_id);
    if (resetAtMs !== undefined) {
      const startedAtMs = Date.parse(run.started_at);
      if (Number.isFinite(startedAtMs) && startedAtMs <= resetAtMs) continue;
    }
    const latest = fromRuns.get(run.agent_id);
    if (!latest || run.started_at > latest.startedAt) {
      fromRuns.set(run.agent_id, { startedAt: run.started_at, tokens });
    }
  }
  const contexts = new Map<string, number>();
  for (const agent of agents) {
    const tokens = fromRuns.get(agent.id)?.tokens ?? agent.context_tokens ?? 0;
    if (tokens > 0) contexts.set(agent.id, tokens);
  }
  return contexts;
}

/**
 * Context sizes for the hover card and the profile. Run usage arrives with
 * every request, so readers subscribe per agent and only the views that show
 * an agent's size render again when it changes.
 */
export class AgentContextStore {
  private contexts = new Map<string, number>();
  private listeners = new Set<Listener>();

  get = (agentId: string): number | null => this.contexts.get(agentId) ?? null;

  subscribe = (listener: Listener) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  set(contexts: Map<string, number>) {
    const changed = contexts.size !== this.contexts.size
      || [...contexts].some(([agentId, tokens]) => this.contexts.get(agentId) !== tokens);
    if (!changed) return;
    this.contexts = contexts;
    for (const listener of this.listeners) listener();
  }
}

export const AgentContextStoreContext = createContext<AgentContextStore | null>(null);

const noopSubscribe = () => () => {};
const noContext = () => null;

/** The agent's context size, or null when unknown or outside a store. */
export function useAgentContextTokens(agentId: string): number | null {
  const store = useContext(AgentContextStoreContext);
  return useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    store ? () => store.get(agentId) : noContext,
  );
}

/** 425,408 → "425.4k". */
export function formatTokenCount(value: number) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(value);
}

/** Soft visual cue for agents with no configured hard context limit. */
export const DEFAULT_HIGH_CONTEXT_WARN_TOKENS = 500_000;
/** Default nominal context window for Antigravity (Gemini) agents without an explicit cap. */
export const ANTIGRAVITY_DEFAULT_CONTEXT_WINDOW = 1_000_000;
export const MIN_CONTEXT_LIMIT_TOKENS = 20_000;

export type ContextWatermarkTone = "normal" | "warn" | "critical";

export function contextWatermarkTone(
  tokens: number,
  limitTokens?: number | null,
): ContextWatermarkTone {
  if (tokens <= 0) return "normal";
  if (limitTokens && limitTokens > 0) {
    const ratio = tokens / limitTokens;
    if (ratio >= 0.95) return "critical";
    if (ratio >= 0.8) return "warn";
    return "normal";
  }
  return tokens >= DEFAULT_HIGH_CONTEXT_WARN_TOKENS ? "warn" : "normal";
}

export function formatContextSummary(tokens: number, limitTokens?: number | null): string {
  if (limitTokens && limitTokens > 0) {
    return `${formatTokenCount(tokens)} / ${formatTokenCount(limitTokens)} tokens`;
  }
  return `${formatTokenCount(tokens)} tokens`;
}

/** Parses owner form input such as "300000", "300k", or "1m" into a token cap (0 when empty). */
export function parseContextLimitTokens(raw: string): number | null {
  const trimmed = raw.trim().toLowerCase().replace(/[,\s_]+/g, "");
  if (!trimmed) return 0;
  const match = trimmed.match(/^(\d+(?:\.\d+)?)([km])?$/);
  if (!match) return null;
  const base = Number(match[1]);
  if (!Number.isFinite(base) || base < 0) return null;
  const multiplier = match[2] === "m" ? 1_000_000 : match[2] === "k" ? 1_000 : 1;
  return Math.round(base * multiplier);
}

export function formatContextLimitInput(limitTokens?: number | null): string {
  if (!limitTokens || limitTokens <= 0) return "";
  return String(limitTokens);
}
