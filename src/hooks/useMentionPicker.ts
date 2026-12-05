import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import {
  filterMentionChannels,
  filterMentionAgents,
  getChannelMentionState,
  getMentionState,
  insertAgentMention,
  insertChannelMention,
  type TokenMentionState,
} from "../mentions";
import { Agent, Channel } from "../types";

type UseMentionPickerArgs = {
  agents: Agent[];
  channels?: Channel[];
  value: string;
  setValue: (value: string) => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
};

export type MentionPickerCandidate =
  | { kind: "agent"; id: string; agent: Agent }
  | { kind: "channel"; id: string; channel: Channel };

export function useMentionPicker({ agents, channels = [], value, setValue, textareaRef }: UseMentionPickerArgs) {
  const [mentionState, setMentionState] = useState<TokenMentionState | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const mentionPickerRef = useRef<HTMLDivElement>(null);
  const pendingCursorRef = useRef<number | null>(null);
  const mentionCandidates = useMemo<MentionPickerCandidate[]>(() => {
    if (!mentionState) return [];
    if (mentionState.kind === "channel") {
      return filterMentionChannels(channels, mentionState.query).map((channel) => ({
        kind: "channel",
        id: channel.id,
        channel,
      }));
    }
    return filterMentionAgents(agents, mentionState.query).map((agent) => ({
      kind: "agent",
      id: agent.id,
      agent,
    }));
  }, [agents, channels, mentionState]);

  useLayoutEffect(() => {
    const picker = mentionPickerRef.current;
    const option = picker?.children[mentionIndex];
    if (!picker || !option) return;

    // Keep keyboard navigation inside the picker, including on phones.
    const visibleTop = picker.getBoundingClientRect().top + picker.clientTop;
    const visibleBottom = visibleTop + picker.clientHeight;
    const { top, bottom } = option.getBoundingClientRect();
    if (top < visibleTop) {
      picker.scrollTop += top - visibleTop;
    } else if (bottom > visibleBottom) {
      picker.scrollTop += bottom - visibleBottom;
    }
  }, [mentionIndex, mentionState]);

  useLayoutEffect(() => {
    const cursor = pendingCursorRef.current;
    if (cursor === null) return;
    pendingCursorRef.current = null;
    const textarea = textareaRef.current;
    if (!textarea) return;
    if (document.activeElement !== textarea) textarea.focus();
    textarea.setSelectionRange(cursor, cursor);
  }, [textareaRef, value]);

  function focusComposer(cursor?: number) {
    window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
      if (cursor !== undefined) {
        textareaRef.current?.setSelectionRange(cursor, cursor);
      }
    });
  }

  function refreshMentionState(text: string, cursor: number) {
    const agentState = getMentionState(text, cursor);
    const channelState = getChannelMentionState(text, cursor);
    const nextState: TokenMentionState | null = agentState
      ? { ...agentState, kind: "agent" }
      : channelState
        ? { ...channelState, kind: "channel" }
        : null;
    // A selection event with the same caret must keep the keyboard highlight.
    if (
      mentionState?.kind === nextState?.kind &&
      mentionState?.query === nextState?.query &&
      mentionState?.start === nextState?.start &&
      mentionState?.end === nextState?.end
    ) return;
    setMentionState(nextState);
    setMentionIndex(0);
  }

  function closeMentionPicker() {
    setMentionState(null);
  }

  function chooseMention(candidate: MentionPickerCandidate) {
    if (!mentionState) return;
    const { nextText, nextCursor } = candidate.kind === "agent"
      ? insertAgentMention(value, mentionState, candidate.agent.handle)
      : insertChannelMention(value, mentionState, candidate.channel.name);
    pendingCursorRef.current = nextCursor;
    setValue(nextText);
    closeMentionPicker();
    if (nextText === value) {
      pendingCursorRef.current = null;
      const textarea = textareaRef.current;
      if (textarea) {
        if (document.activeElement !== textarea) textarea.focus();
        textarea.setSelectionRange(nextCursor, nextCursor);
      }
    }
  }

  function handleMentionKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!mentionState || mentionCandidates.length === 0) return false;

    if (event.key === "ArrowDown") {
      event.preventDefault();
      setMentionIndex((current) => (current + 1) % mentionCandidates.length);
      return true;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setMentionIndex((current) => (current - 1 + mentionCandidates.length) % mentionCandidates.length);
      return true;
    }
    if (event.key === "Enter" || event.key === "Tab") {
      event.preventDefault();
      chooseMention(mentionCandidates[mentionIndex] ?? mentionCandidates[0]);
      return true;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      closeMentionPicker();
      return true;
    }

    return false;
  }

  return {
    mentionState,
    mentionIndex,
    mentionCandidates,
    mentionPickerRef,
    refreshMentionState,
    chooseMention,
    handleMentionKeyDown,
    closeMentionPicker,
    focusComposer,
  };
}
