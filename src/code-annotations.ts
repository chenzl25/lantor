// Scoped in-memory review queue for inline CodeBlock annotations.
// Subscribers bind to a single blockKey or surfaceKey so adding/editing notes
// only re-renders the touched code block and its composer review bar.
import { createContext, useContext, useSyncExternalStore } from "react";

export type CodeAnnotation = {
  id: string;
  surfaceKey: string;
  blockKey: string;
  /** File path or block title when available, otherwise null. */
  location: string | null;
  language: string | null;
  isDiff: boolean;
  /** 1-based line numbers (real file lines when numbered, else block-relative). */
  startLine: number;
  endLine: number;
  /** 0-based row indices inside the rendered CodeBlock (for line highlight). */
  startRow: number;
  endRow: number;
  snippet: string;
  comment: string;
  /** Suggested @handle of the message author whose code is being annotated. */
  authorHandle: string | null;
  createdAt: number;
};

export type NewCodeAnnotation = Omit<CodeAnnotation, "id" | "createdAt">;

const EMPTY_LIST: readonly CodeAnnotation[] = Object.freeze([]);
type Listener = () => void;

export class CodeAnnotationStore {
  private items: CodeAnnotation[] = [];
  private surfaceCache = new Map<string, readonly CodeAnnotation[]>();
  private blockCache = new Map<string, readonly CodeAnnotation[]>();
  private surfaceListeners = new Map<string, Set<Listener>>();
  private blockListeners = new Map<string, Set<Listener>>();
  private nextId = 1;

  private rebuildCaches(surfaceKey: string, blockKey?: string) {
    const surfaceItems = this.items.filter((item) => item.surfaceKey === surfaceKey);
    if (surfaceItems.length > 0) this.surfaceCache.set(surfaceKey, surfaceItems);
    else this.surfaceCache.delete(surfaceKey);

    if (blockKey) {
      const blockItems = surfaceItems.filter((item) => item.blockKey === blockKey);
      if (blockItems.length > 0) this.blockCache.set(blockKey, blockItems);
      else this.blockCache.delete(blockKey);
    } else {
      for (const key of [...this.blockCache.keys()]) {
        const remaining = this.items.filter((item) => item.blockKey === key);
        if (remaining.length > 0) this.blockCache.set(key, remaining);
        else this.blockCache.delete(key);
      }
    }
  }

  private notifySurface(surfaceKey: string) {
    this.surfaceListeners.get(surfaceKey)?.forEach((listener) => listener());
  }

  private notifyBlock(blockKey: string) {
    this.blockListeners.get(blockKey)?.forEach((listener) => listener());
  }

  add(input: NewCodeAnnotation): CodeAnnotation {
    const entry: CodeAnnotation = {
      ...input,
      id: `ca-${this.nextId++}`,
      comment: input.comment.trim(),
      createdAt: Date.now(),
    };
    this.items = [...this.items, entry];
    this.rebuildCaches(entry.surfaceKey, entry.blockKey);
    this.notifySurface(entry.surfaceKey);
    this.notifyBlock(entry.blockKey);
    return entry;
  }

  remove(id: string) {
    const existing = this.items.find((item) => item.id === id);
    if (!existing) return;
    this.items = this.items.filter((item) => item.id !== id);
    this.rebuildCaches(existing.surfaceKey, existing.blockKey);
    this.notifySurface(existing.surfaceKey);
    this.notifyBlock(existing.blockKey);
  }

  clearSurface(surfaceKey: string) {
    const affectedBlocks = new Set(
      this.items.filter((item) => item.surfaceKey === surfaceKey).map((item) => item.blockKey),
    );
    if (affectedBlocks.size === 0) return;
    this.items = this.items.filter((item) => item.surfaceKey !== surfaceKey);
    this.rebuildCaches(surfaceKey);
    this.notifySurface(surfaceKey);
    affectedBlocks.forEach((blockKey) => this.notifyBlock(blockKey));
  }

  getForSurface = (surfaceKey: string): readonly CodeAnnotation[] =>
    this.surfaceCache.get(surfaceKey) ?? EMPTY_LIST;

  getForBlock = (blockKey: string): readonly CodeAnnotation[] =>
    this.blockCache.get(blockKey) ?? EMPTY_LIST;

  subscribeSurface = (surfaceKey: string, listener: Listener) => {
    let set = this.surfaceListeners.get(surfaceKey);
    if (!set) {
      set = new Set();
      this.surfaceListeners.set(surfaceKey, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set?.size === 0) this.surfaceListeners.delete(surfaceKey);
    };
  };

  subscribeBlock = (blockKey: string, listener: Listener) => {
    let set = this.blockListeners.get(blockKey);
    if (!set) {
      set = new Set();
      this.blockListeners.set(blockKey, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set?.size === 0) this.blockListeners.delete(blockKey);
    };
  };
}

export const sharedCodeAnnotationStore = new CodeAnnotationStore();

export type CodeAnnotationSurface = {
  surfaceKey: string;
  /** Sends a formatted single annotation or batch straight to this surface. */
  sendImmediate: (body: string) => void;
};

export const CodeAnnotationSurfaceContext = createContext<CodeAnnotationSurface | null>(null);
export const CodeAnnotationMessageContext = createContext<{ authorHandle: string | null }>({ authorHandle: null });

const noopSubscribe = () => () => {};
const emptySnapshot = () => EMPTY_LIST;

export function useSurfaceAnnotations(surfaceKey: string | null): readonly CodeAnnotation[] {
  return useSyncExternalStore(
    surfaceKey ? (listener) => sharedCodeAnnotationStore.subscribeSurface(surfaceKey, listener) : noopSubscribe,
    surfaceKey ? () => sharedCodeAnnotationStore.getForSurface(surfaceKey) : emptySnapshot,
    emptySnapshot,
  );
}

export function useBlockAnnotations(blockKey: string | undefined): readonly CodeAnnotation[] {
  return useSyncExternalStore(
    blockKey ? (listener) => sharedCodeAnnotationStore.subscribeBlock(blockKey, listener) : noopSubscribe,
    blockKey ? () => sharedCodeAnnotationStore.getForBlock(blockKey) : emptySnapshot,
    emptySnapshot,
  );
}

export function formatLineRange(startLine: number, endLine: number): string {
  const low = Math.min(startLine, endLine);
  const high = Math.max(startLine, endLine);
  return high > low ? `L${low}-L${high}` : `L${low}`;
}

export function formatAnnotationRef(annotation: Pick<CodeAnnotation, "location" | "startLine" | "endLine">): string {
  const range = formatLineRange(annotation.startLine, annotation.endLine);
  return annotation.location ? `${annotation.location}#${range}` : range;
}

function snippetFenceInfo(annotation: Pick<CodeAnnotation, "isDiff" | "language">): string {
  if (annotation.isDiff) return annotation.language ? `diff ${annotation.language}` : "diff";
  return annotation.language ?? "";
}

/**
 * Formats one or more inline code annotations into concise, agent-ready Markdown
 * with exact file/line references, verbatim quoted snippets, and requested changes.
 */
export function formatCodeAnnotationsMessage(
  annotations: readonly CodeAnnotation[],
  targetAgentHandle?: string | null,
): string {
  if (annotations.length === 0) return "";
  const handle = targetAgentHandle?.replace(/^@/, "").trim() || "";
  const mention = handle ? `@${handle} ` : "";

  const formatBody = (item: CodeAnnotation) => {
    const ref = formatAnnotationRef(item);
    const fenceLang = snippetFenceInfo(item);
    const trimmedSnippet = item.snippet.replace(/\n+$/, "");
    const quoteLines = item.comment.split("\n").map((line) => `> ${line}`).join("\n");
    const block = trimmedSnippet
      ? `\`\`\`${fenceLang}\n${trimmedSnippet}\n\`\`\`\n`
      : "";
    return `\`${ref}\`\n${block}${quoteLines}`;
  };

  if (annotations.length === 1) {
    return `${mention}Please check ${formatBody(annotations[0])}`;
  }

  const sections = annotations.map((item, index) => `${index + 1}. ${formatBody(item)}`);
  return `${mention}Please address these ${annotations.length} code review notes:\n\n${sections.join("\n\n")}`;
}

/** Picks the best default @agent target for a batch of code annotations. */
export function defaultAnnotationTarget(
  annotations: readonly CodeAnnotation[],
  availableHandles: readonly string[],
): string | null {
  const availableSet = new Set(availableHandles);
  for (let index = annotations.length - 1; index >= 0; index -= 1) {
    const candidate = annotations[index].authorHandle;
    if (candidate && (availableSet.size === 0 || availableSet.has(candidate))) {
      return candidate;
    }
  }
  return availableHandles.length === 1 ? availableHandles[0] : null;
}
