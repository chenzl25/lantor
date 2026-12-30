/** Recording and text handling behind the composers' microphone (docs/voice-input.md). */

/** Recording stops and is transcribed after this long. */
export const MAX_RECORDING_MS = 5 * 60 * 1000;
export const RECORDING_BITS_PER_SECOND = 64_000;

const RECORDING_TYPES = ["audio/webm;codecs=opus", "audio/mp4"];

export function recordingType(isSupported: (type: string) => boolean): string | null {
  return RECORDING_TYPES.find(isSupported) ?? null;
}

/** False on plain-HTTP pages: browsers offer the microphone only over HTTPS and on localhost. */
export function canRecordVoice() {
  return typeof navigator !== "undefined"
    && typeof navigator.mediaDevices?.getUserMedia === "function"
    && typeof MediaRecorder !== "undefined"
    && recordingType((type) => MediaRecorder.isTypeSupported(type)) !== null;
}

export function microphoneErrorMessage(error: unknown) {
  const name = error instanceof Error ? error.name : "";
  if (name === "NotAllowedError") return "allow microphone access for Lantor in this device’s settings";
  if (name === "NotFoundError") return "no microphone found";
  return error instanceof Error ? error.message : String(error);
}

export function formatRecordingTime(elapsedMs: number) {
  const seconds = Math.floor(elapsedMs / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

// Chinese and Japanese text and full-width punctuation, written without spaces.
const WRITTEN_WITHOUT_SPACES = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/;

function needsSpace(before: string, after: string) {
  if (!before || !after || /\s/.test(before) || /\s/.test(after)) return false;
  if (WRITTEN_WITHOUT_SPACES.test(before) || WRITTEN_WITHOUT_SPACES.test(after)) return false;
  return !/[([{"'“‘/]/.test(before) && !/[)\]},.;:!?"'”’/]/.test(after);
}

/** Replaces the selection with the transcript, spaced from the words around it. */
export function insertTranscript(value: string, transcript: string, start = value.length, end = start) {
  const text = transcript.trim();
  if (!text) return { value, cursor: end };
  const before = value.slice(0, start);
  const after = value.slice(end);
  const lead = needsSpace(before.slice(-1), text[0]) ? " " : "";
  const trail = needsSpace(text.slice(-1), after.slice(0, 1)) ? " " : "";
  const head = before + lead + text;
  return { value: head + trail + after, cursor: head.length };
}
