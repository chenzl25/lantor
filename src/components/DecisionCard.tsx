import { Check, CheckCircle2, ChevronDown, Hand, MessageSquareText, Star, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { decisionStatusLabel, useDecisionActions } from "../decisions";
import { isDomImeComposing, isEditableTarget } from "../input-utils";
import { prefersReducedMotion } from "../mobile-back-swipe";
import type { Decision } from "../types";
import { formatTime } from "../ui-utils";
import { MessageMarkdown } from "./MessageMarkdown";

type DecisionCardProps = {
  decision: Decision;
  /** Needs-you list rendering: the list row already shows requester and place. */
  compact?: boolean;
  /** Enables Triage Deck keyboard shortcuts (1-6 pick option, Enter submit, N note). */
  keyboardActive?: boolean;
  /** Notifies the host (for example Triage Deck) once the decision is answered or dismissed. */
  onResolved?: () => void;
};

/** Short key shown on each option: single-letter ids as-is, otherwise A, B, C… by position. */
export function decisionOptionKey(optionId: string, index: number) {
  return /^[a-z0-9]$/i.test(optionId) ? optionId.toUpperCase() : String.fromCharCode(65 + (index % 26));
}

function errorText(err: unknown) {
  if (err instanceof Error) return err.message;
  return typeof err === "string" ? err : "Couldn’t send your answer";
}

export function DecisionCard({ decision, compact = false, keyboardActive = false, onResolved }: DecisionCardProps) {
  const actions = useDecisionActions();
  const [selected, setSelected] = useState<string | null>(null);
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const actionsRef = useRef<HTMLDivElement | null>(null);
  const noteRef = useRef<HTMLTextAreaElement | null>(null);
  const open = decision.status === "open" && actions !== null;
  // Resolved cards stay short in the conversation: the chosen option (or just
  // the title) plus the note. The full question is one click away.
  const resolved = decision.status !== "open";
  const showFull = !resolved || expanded;
  const chosenOption = decision.options.find((option) => option.id === decision.answer_option_id) ?? null;
  const visibleOptions = showFull ? decision.options : chosenOption ? [chosenOption] : [];
  const hiddenOptionCount = decision.options.length - visibleOptions.length;
  const composing = open && (selected !== null || noteOpen);
  const selectedIndex = decision.options.findIndex((option) => option.id === selected);
  const selectedOption = selectedIndex >= 0 ? decision.options[selectedIndex] : null;
  const canSend = open && !busy && (selectedOption !== null || note.trim().length > 0);

  useEffect(() => {
    setSelected(null);
    setNoteOpen(false);
    setNote("");
    setError(null);
  }, [decision.id]);

  useEffect(() => {
    if (!composing) return;
    const raf = window.requestAnimationFrame(() => {
      actionsRef.current?.scrollIntoView?.({
        block: "nearest",
        behavior: prefersReducedMotion() ? "auto" : "smooth",
      });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [composing, selected]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await action();
      setSelected(null);
      setNoteOpen(false);
      setNote("");
      onResolved?.();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  function send() {
    if (!canSend || !actions) return;
    void run(() => actions.answer(decision, selectedOption?.id ?? null, note.trim()));
  }

  function dismiss() {
    if (!actions || busy) return;
    void run(() => actions.dismiss(decision));
  }

  useEffect(() => {
    if (!keyboardActive || !open) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || isDomImeComposing(event)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "Escape" && composing) {
        event.preventDefault();
        event.stopPropagation();
        setSelected(null);
        setNoteOpen(false);
        setNote("");
        setError(null);
        return;
      }
      if (isEditableTarget(event.target)) return;
      if (/^[1-6]$/.test(event.key)) {
        const optionIndex = Number(event.key) - 1;
        const option = decision.options[optionIndex];
        if (!option || busy) return;
        event.preventDefault();
        const next = selected === option.id ? null : option.id;
        setSelected(next);
        if (next !== null) {
          cardRef.current?.querySelectorAll<HTMLButtonElement>(".decision-option")[optionIndex]?.focus();
        }
        return;
      }
      if (event.key.toLowerCase() === "n" && !busy) {
        event.preventDefault();
        setNoteOpen(true);
        window.requestAnimationFrame(() => noteRef.current?.focus());
        return;
      }
      if (event.key === "Enter" && !event.shiftKey && canSend) {
        const target = event.target as HTMLElement | null;
        const onOtherControl = Boolean(
          target?.closest("button, a, [role='button'], [role='menuitem'], summary")
          && !target.closest(".decision-option"),
        );
        if (onOtherControl) return;
        event.preventDefault();
        event.stopPropagation();
        send();
      }
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [keyboardActive, open, composing, busy, canSend, decision.options, selected, selectedOption, note]);

  const statusClass = `decision-card status-${decision.status}${compact ? " compact" : ""}`;
  return (
    <div ref={cardRef} className={statusClass} role="group" aria-label={`Decision: ${decision.title}`}>
      <div className="decision-card-head">
        <span className="decision-card-kicker">
          {decision.status === "open" ? <Hand size={14} /> : <CheckCircle2 size={14} />}
          {decisionStatusLabel(decision)}
          {decision.task_number !== null && <span className="decision-card-task">#{decision.task_number}</span>}
          {decision.resolved_at && decision.status !== "open" && <time dateTime={decision.resolved_at}>{formatTime(decision.resolved_at)}</time>}
        </span>
        <strong className="decision-card-title">{decision.title}</strong>
      </div>
      {showFull && decision.context && (
        <div className="decision-card-context">
          <MessageMarkdown body={decision.context} scrollKey={`decision:${decision.id}`} channelId={decision.channel_id} />
        </div>
      )}
      {visibleOptions.length > 0 && <div className="decision-options" role={open ? "radiogroup" : "list"} aria-label="Options">
        {visibleOptions.map((option) => {
          const index = decision.options.indexOf(option);
          const chosen = decision.answer_option_id === option.id;
          const isSelected = selected === option.id;
          return (
            <button
              key={option.id}
              type="button"
              role={open ? "radio" : "listitem"}
              aria-checked={open ? isSelected : undefined}
              className={[
                "decision-option",
                option.recommended ? "recommended" : "",
                isSelected ? "selected" : "",
                chosen ? "chosen" : "",
              ].filter(Boolean).join(" ")}
              disabled={!open || busy}
              onClick={() => setSelected(isSelected ? null : option.id)}
            >
              <span className="decision-option-key" aria-hidden="true" title={keyboardActive ? `Press ${index + 1}` : undefined}>
                {chosen || isSelected ? <Check size={14} /> : keyboardActive ? String(index + 1) : decisionOptionKey(option.id, index)}
              </span>
              <span className="decision-option-text">
                <strong>
                  {option.label}
                  {showFull && option.recommended && <em><Star size={11} /> Recommended</em>}
                </strong>
                {showFull && option.detail && <small>{option.detail}</small>}
              </span>
            </button>
          );
        })}
      </div>}
      {resolved && decision.answer_note && (
        <p className="decision-card-note">
          <MessageSquareText size={14} />
          <span>{decision.answer_note}</span>
        </p>
      )}
      {resolved && (hiddenOptionCount > 0 || expanded) && (
        <button type="button" className="decision-card-expand" aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}>
          <ChevronDown size={14} data-open={expanded ? "true" : "false"} />
          {expanded ? "Show fewer" : `Show all ${decision.options.length} options`}
        </button>
      )}
      {open && (
        <div ref={actionsRef} className="decision-card-actions">
          {composing && (
            <textarea
              ref={noteRef}
              className="decision-note"
              value={note}
              placeholder={selectedOption ? "Add a note (optional)" : "Write your answer"}
              rows={2}
              disabled={busy}
              onChange={(event) => setNote(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  send();
                }
              }}
            />
          )}
          <div className="decision-card-buttons">
            {composing ? (
              <>
                <button type="button" className="decision-send" disabled={!canSend} onClick={send}>
                  {busy ? "Sending…" : selectedOption ? `Send ${decisionOptionKey(selectedOption.id, selectedIndex)}` : "Send answer"}
                </button>
                <button type="button" className="decision-secondary" disabled={busy}
                  onClick={() => { setSelected(null); setNoteOpen(false); setNote(""); setError(null); }}>
                  Cancel
                </button>
              </>
            ) : (
              <>
                <button type="button" className="decision-secondary" onClick={() => setNoteOpen(true)}>
                  <MessageSquareText size={14} /> Write an answer
                </button>
                <button type="button" className="decision-secondary subtle" disabled={busy} onClick={dismiss}
                  title="Close without answering">
                  <X size={14} /> Skip
                </button>
              </>
            )}
          </div>
          {error && <p className="decision-card-error" role="alert">{error}</p>}
        </div>
      )}
    </div>
  );
}
