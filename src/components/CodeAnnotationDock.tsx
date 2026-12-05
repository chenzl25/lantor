import { ChevronDown, FileCode2, MessageSquarePlus, Send, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  defaultAnnotationTarget,
  formatAnnotationRef,
  formatCodeAnnotationsMessage,
  sharedCodeAnnotationStore,
  useSurfaceAnnotations,
} from "../code-annotations";
import type { Agent } from "../types";

type CodeAnnotationDockProps = {
  surfaceKey: string;
  agents: readonly Agent[];
  /** Default agent (e.g., DM agent or thread author) if annotations carry no author. */
  fallbackAgentHandle?: string | null;
  onSendBatch: (body: string) => void;
  onInsertIntoDraft: (body: string) => void;
};

export function CodeAnnotationDock({
  surfaceKey,
  agents,
  fallbackAgentHandle = null,
  onSendBatch,
  onInsertIntoDraft,
}: CodeAnnotationDockProps) {
  const annotations = useSurfaceAnnotations(surfaceKey);
  const [expanded, setExpanded] = useState(true);
  const availableHandles = useMemo(() => agents.map((agent) => agent.handle), [agents]);
  const inferredTarget = useMemo(
    () => defaultAnnotationTarget(annotations, availableHandles) ?? fallbackAgentHandle,
    [annotations, availableHandles, fallbackAgentHandle],
  );
  const [selectedHandle, setSelectedHandle] = useState<string>("");

  useEffect(() => {
    if (annotations.length === 0) {
      setSelectedHandle("");
      setExpanded(true);
      return;
    }
    setSelectedHandle((current) => {
      if (current && availableHandles.includes(current)) return current;
      return inferredTarget ?? "";
    });
  }, [annotations.length, availableHandles, inferredTarget]);

  if (annotations.length === 0) return null;

  const activeTarget = selectedHandle || inferredTarget || null;

  const handleSendAll = () => {
    const formatted = formatCodeAnnotationsMessage(annotations, activeTarget);
    if (!formatted) return;
    sharedCodeAnnotationStore.clearSurface(surfaceKey);
    onSendBatch(formatted);
  };

  const handleInsert = () => {
    const formatted = formatCodeAnnotationsMessage(annotations, activeTarget);
    if (!formatted) return;
    sharedCodeAnnotationStore.clearSurface(surfaceKey);
    onInsertIntoDraft(formatted);
  };

  return (
    <section className="code-annotation-dock" aria-label="Queued code annotations">
      <header className="code-annotation-dock-head">
        <button
          type="button"
          className="code-annotation-dock-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
        >
          <MessageSquarePlus size={14} aria-hidden="true" />
          <strong>
            {annotations.length} {annotations.length === 1 ? "code note" : "code notes"} queued
          </strong>
          <ChevronDown size={14} className={`code-annotation-dock-chevron ${expanded ? "is-open" : ""}`} aria-hidden="true" />
        </button>

        <div className="code-annotation-dock-controls">
          {agents.length > 0 && (
            <label className="code-annotation-target-picker">
              <select
                aria-label="Target agent for code notes"
                value={selectedHandle}
                onChange={(event) => setSelectedHandle(event.target.value)}
              >
                <option value="">No @mention</option>
                {agents.map((agent) => (
                  <option key={agent.id} value={agent.handle}>
                    @{agent.handle}
                  </option>
                ))}
              </select>
            </label>
          )}
          <button
            type="button"
            className="code-annotation-dock-secondary"
            onClick={handleInsert}
            title="Insert formatted notes into composer"
          >
            Insert
          </button>
          <button
            type="button"
            className="code-annotation-dock-icon"
            onClick={() => sharedCodeAnnotationStore.clearSurface(surfaceKey)}
            aria-label="Clear queued code notes"
            title="Clear all"
          >
            <Trash2 size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="code-annotation-dock-send"
            onClick={handleSendAll}
          >
            <Send size={13} aria-hidden="true" />
            <span>Send {annotations.length > 1 ? `all (${annotations.length})` : "note"}</span>
          </button>
        </div>
      </header>

      {expanded && (
        <ul className="code-annotation-dock-list">
          {annotations.map((item) => (
            <li key={item.id} className="code-annotation-dock-item">
              <span className="code-annotation-dock-ref">
                <FileCode2 size={12} aria-hidden="true" />
                <code>{formatAnnotationRef(item)}</code>
              </span>
              <span className="code-annotation-dock-comment">{item.comment}</span>
              <button
                type="button"
                className="code-annotation-dock-remove"
                aria-label={`Remove note on ${formatAnnotationRef(item)}`}
                onClick={() => sharedCodeAnnotationStore.remove(item.id)}
              >
                <X size={13} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
