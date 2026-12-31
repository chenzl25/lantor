import { useEffect, useRef, useState } from "react";

import { transcribeAudio } from "../apiClient";
import { reportUiError } from "../ui-notice";
import { MAX_RECORDING_MS, microphoneErrorMessage, RECORDING_BITS_PER_SECOND, recordingType } from "../voice-input";
import { useEventCallback } from "./useEventCallback";

export type VoiceInputPhase = "idle" | "starting" | "recording" | "transcribing" | "failed";

/** One recording, from the tap on the microphone until its text is delivered. */
type Dictation = {
  /** The conversation it was recorded in; its text goes nowhere else. */
  draftKey: string;
  recorder: MediaRecorder | null;
  recording: Blob | null;
  request: AbortController;
};

// The composer on screen for each conversation. A transcript can arrive after
// its composer closed, and even after another one opened for the conversation.
const openComposers = new Map<string, (text: string) => void>();

type UseVoiceInputArgs = {
  draftKey: string;
  /** Puts the text into the open composer. */
  insertText: (text: string) => void;
  /** Adds the text to the unsent draft of a conversation without an open composer. */
  appendToDraft: (text: string) => void;
};

/**
 * Leaving the conversation ends the recording. What was said is still
 * transcribed and kept in that conversation's draft.
 */
export function useVoiceInput({ draftKey, insertText, appendToDraft }: UseVoiceInputArgs) {
  const [phase, setPhase] = useState<VoiceInputPhase>("idle");
  const [elapsedMs, setElapsedMs] = useState(0);
  const currentRef = useRef<Dictation | null>(null);
  const insertLatest = useEventCallback(insertText);

  useEffect(() => {
    openComposers.set(draftKey, insertLatest);
    return () => {
      if (openComposers.get(draftKey) === insertLatest) openComposers.delete(draftKey);
      const dictation = currentRef.current;
      currentRef.current = null;
      setPhase("idle");
      if (dictation?.recorder?.state === "recording") dictation.recorder.stop();
    };
  }, [draftKey, insertLatest]);

  useEffect(() => {
    if (phase !== "recording") return;
    const startedAt = Date.now();
    setElapsedMs(0);
    const timer = window.setInterval(() => {
      const elapsed = Date.now() - startedAt;
      setElapsedMs(elapsed);
      if (elapsed >= MAX_RECORDING_MS) finish();
    }, 250);
    return () => window.clearInterval(timer);
  }, [phase]);

  function update(dictation: Dictation, next: VoiceInputPhase) {
    if (currentRef.current === dictation) setPhase(next);
  }

  function close(dictation: Dictation) {
    if (currentRef.current !== dictation) return;
    currentRef.current = null;
    setPhase("idle");
  }

  async function start() {
    if (currentRef.current) return;
    const dictation: Dictation = { draftKey, recorder: null, recording: null, request: new AbortController() };
    currentRef.current = dictation;
    setPhase("starting");
    let stream: MediaStream | null = null;
    const releaseMicrophone = () => stream?.getTracks().forEach((track) => track.stop());
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (currentRef.current !== dictation) {
        releaseMicrophone();
        return;
      }
      const mimeType = recordingType((type) => MediaRecorder.isTypeSupported(type)) ?? undefined;
      const recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: RECORDING_BITS_PER_SECOND });
      const chunks: Blob[] = [];
      recorder.ondataavailable = (event) => { chunks.push(event.data); };
      // Also runs when the microphone is unplugged or a phone call takes it.
      recorder.onstop = () => {
        releaseMicrophone();
        if (dictation.request.signal.aborted) return;
        dictation.recording = new Blob(chunks, { type: recorder.mimeType || mimeType });
        void transcribe(dictation);
      };
      recorder.start();
      dictation.recorder = recorder;
      setPhase("recording");
    } catch (error) {
      releaseMicrophone();
      if (currentRef.current !== dictation) return;
      close(dictation);
      reportUiError("Couldn’t record", microphoneErrorMessage(error));
    }
  }

  async function transcribe(dictation: Dictation) {
    if (!dictation.recording) return;
    update(dictation, "transcribing");
    try {
      const { text } = await transcribeAudio(dictation.recording, dictation.request.signal);
      if (dictation.request.signal.aborted) return;
      close(dictation);
      if (text) (openComposers.get(dictation.draftKey) ?? appendToDraft)(text);
      else reportUiError("Nothing to insert", "no speech was heard in the recording");
    } catch (error) {
      if (dictation.request.signal.aborted) return;
      // The recording is kept, so a dropped connection does not cost it.
      update(dictation, "failed");
      reportUiError("Couldn’t transcribe the recording", error);
    }
  }

  function finish() {
    const recorder = currentRef.current?.recorder;
    if (recorder?.state === "recording") recorder.stop();
  }

  function discard() {
    const dictation = currentRef.current;
    if (!dictation) return;
    dictation.request.abort();
    close(dictation);
    if (dictation.recorder?.state === "recording") dictation.recorder.stop();
  }

  function retry() {
    if (currentRef.current) void transcribe(currentRef.current);
  }

  return { phase, elapsedMs, start, finish, discard, retry };
}
