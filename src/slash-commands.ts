import type { Agent, AntigravitySlashCommand } from "./types";

export type SlashCommandState = {
  start: number;
  end: number;
  query: string;
};

/**
 * Returns the active leading slash command token before `cursor` when the text
 * starts with `/` or `@handle /` (matching the backend's native ACP slash
 * command extractor). Ignores paths like `/Users/foo` or mid-sentence slashes.
 */
export function getSlashCommandState(text: string, cursor: number): SlashCommandState | null {
  const clamped = Math.max(0, Math.min(cursor, text.length));
  const before = text.slice(0, clamped);
  // Match optional leading @mentions (e.g. "@Neon " or "@Neon, ") followed by "/query".
  const match = /^((?:@[A-Za-z0-9._-]+[\s,:;]+)*)\/([A-Za-z0-9_-]*)$/.exec(before);
  if (!match) return null;
  // Don't trigger if the user typed a filesystem path segment after another slash.
  const start = match[1].length;
  return {
    start,
    end: clamped,
    query: match[2],
  };
}

/**
 * Decides whether Antigravity slash commands should be offered for the current
 * composer target and draft text.
 */
export function shouldOfferSlashCommands(options: {
  isDm: boolean;
  dmAgent: Agent | null | undefined;
  mentionAgents: Agent[];
  text: string;
}): boolean {
  const { isDm, dmAgent, mentionAgents, text } = options;
  if (isDm) {
    return dmAgent?.runtime === "antigravity";
  }
  const antigravityHandles = new Set(
    mentionAgents
      .filter((agent) => agent.runtime === "antigravity")
      .map((agent) => agent.handle.toLowerCase()),
  );
  if (antigravityHandles.size === 0) return false;

  // If the draft already starts with one or more @mentions, only offer
  // Antigravity slash commands when at least one targeted agent is Antigravity.
  const leadingMentions = [...text.matchAll(/^((?:@[A-Za-z0-9._-]+[\s,:;]+)+)/g)];
  if (leadingMentions.length > 0) {
    const handles = [...leadingMentions[0][1].matchAll(/@([A-Za-z0-9._-]+)/g)]
      .map((item) => item[1].toLowerCase());
    return handles.some((handle) => antigravityHandles.has(handle));
  }
  return true;
}

export function filterSlashCommands(
  commands: AntigravitySlashCommand[],
  query: string,
): AntigravitySlashCommand[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return commands.slice(0, 12);
  const startsWith: AntigravitySlashCommand[] = [];
  const contains: AntigravitySlashCommand[] = [];
  for (const command of commands) {
    const name = command.name.toLowerCase();
    const desc = command.description.toLowerCase();
    if (name.startsWith(needle)) {
      startsWith.push(command);
    } else if (name.includes(needle) || desc.includes(needle)) {
      contains.push(command);
    }
  }
  return [...startsWith, ...contains].slice(0, 12);
}

export function insertSlashCommand(
  text: string,
  state: SlashCommandState,
  commandName: string,
): { nextText: string; nextCursor: number } {
  const clean = commandName.trim().replace(/^\/+/, "");
  const suffix = text.slice(state.end);
  const needsSpace = suffix.length === 0 || !/^\s/.test(suffix);
  const replacement = `/${clean}${needsSpace ? " " : ""}`;
  const nextText = `${text.slice(0, state.start)}${replacement}${suffix}`;
  const nextCursor = state.start + replacement.length;
  return { nextText, nextCursor };
}
