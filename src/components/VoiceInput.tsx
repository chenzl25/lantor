import { LoaderCircle, Mic, RotateCcw, Square, X } from "lucide-react";
import { useState, type MouseEvent, type RefObject } from "react";
import { useCoarsePointer } from "../hooks/useCoarsePointer";
import { useVoiceInput } from "../hooks/useVoiceInput";
import { canRecordVoice, formatRecordingTime, insertTranscript } from "../voice-input";

type VoiceInputProps = {
  draftKey: string;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  /** Whether an input method is composing; the textarea must not change under it. */
  isComposing: () => boolean;
  setText: (value: string) => void;
  focusComposer: (cursor: number) => void;
  appendToDraft: (text: string) => void;
};

/** The composer's microphone. It fills in text to edit and never sends it. */
export function VoiceInput({ draftKey, textareaRef, isComposing, setText, focusComposer, appendToDraft }: VoiceInputProps) {
  const [supported] = useState(canRecordVoice);
  const usesSoftKeyboard = useCoarsePointer();
  const { phase, elapsedMs, start, finish, discard, retry } = useVoiceInput({ draftKey, insertText, appendToDraft });

  function insertText(text: string) {
    const textarea = textareaRef.current;
    if (!textarea) return;
    if (isComposing()) {
      // Let the composer take in the finished composition first.
      textarea.addEventListener("compositionend", () => window.setTimeout(() => insertText(text)), { once: true });
      return;
    }
    const focused = document.activeElement === textarea;
    const { value, cursor } = focused
      ? insertTranscript(textarea.value, text, textarea.selectionStart, textarea.selectionEnd)
      : insertTranscript(textarea.value, text);
    setText(value);
    // Take focus only from this control, and never open the phone keyboard.
    const focusIsFree = !document.activeElement
      || document.activeElement === document.body
      || Boolean(document.activeElement.closest(".voice-input"));
    if (focused || (focusIsFree && !usesSoftKeyboard)) focusComposer(cursor);
  }

  // Keeps the caret, and the phone keyboard, where they are.
  function keepComposerFocus(event: MouseEvent) {
    if (document.activeElement === textareaRef.current) event.preventDefault();
  }

  if (!supported) return null;
  const idle = phase === "idle";
  const label = {
    idle: "Dictate a message",
    starting: "Waiting for the microphone",
    recording: "Stop and insert text",
    transcribing: "Transcribing",
    failed: "Try transcribing again",
  }[phase];
  const action = { idle: start, starting: undefined, recording: finish, transcribing: undefined, failed: retry }[phase];
  return (
    <div className={`voice-input is-${phase}`} onMouseDown={keepComposerFocus}>
      {!idle && (
        <button type="button" className="voice-input-discard" title="Discard recording" aria-label="Discard recording" onClick={discard}>
          <X size={15} />
        </button>
      )}
      <button
        type="button"
        className="attach-button voice-input-button"
        title={label}
        aria-label={label}
        aria-busy={phase === "starting" || phase === "transcribing"}
        aria-disabled={!action}
        onClick={() => void action?.()}
      >
        {idle && <Mic size={16} />}
        {phase === "recording" && <><Square size={12} fill="currentColor" /><time>{formatRecordingTime(elapsedMs)}</time></>}
        {(phase === "starting" || phase === "transcribing") && <LoaderCircle className="spin" size={16} />}
        {phase === "failed" && <RotateCcw size={16} />}
      </button>
    </div>
  );
}
