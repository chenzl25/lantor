import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import {
  filterSlashCommands,
  getSlashCommandState,
  insertSlashCommand,
  shouldOfferSlashCommands,
  type SlashCommandState,
} from "../slash-commands";
import type { Agent, AntigravitySlashCommand } from "../types";

type UseSlashCommandPickerArgs = {
  commands: AntigravitySlashCommand[];
  isDm: boolean;
  dmAgent?: Agent | null;
  mentionAgents: Agent[];
  value: string;
  setValue: (value: string) => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
};

export function useSlashCommandPicker({
  commands,
  isDm,
  dmAgent,
  mentionAgents,
  value,
  setValue,
  textareaRef,
}: UseSlashCommandPickerArgs) {
  const [slashState, setSlashState] = useState<SlashCommandState | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const slashPickerRef = useRef<HTMLDivElement>(null);

  const slashCandidates = useMemo<AntigravitySlashCommand[]>(() => {
    if (!slashState || commands.length === 0) return [];
    return filterSlashCommands(commands, slashState.query);
  }, [commands, slashState]);

  useLayoutEffect(() => {
    const picker = slashPickerRef.current;
    const option = picker?.children[slashIndex];
    if (!picker || !option) return;

    const visibleTop = picker.getBoundingClientRect().top + picker.clientTop;
    const visibleBottom = visibleTop + picker.clientHeight;
    const { top, bottom } = option.getBoundingClientRect();
    if (top < visibleTop) {
      picker.scrollTop += top - visibleTop;
    } else if (bottom > visibleBottom) {
      picker.scrollTop += bottom - visibleBottom;
    }
  }, [slashIndex, slashState]);

  function focusComposer(cursor?: number) {
    window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
      if (cursor !== undefined) {
        textareaRef.current?.setSelectionRange(cursor, cursor);
      }
    });
  }

  function refreshSlashState(text: string, cursor: number) {
    if (
      commands.length === 0 ||
      !shouldOfferSlashCommands({ isDm, dmAgent, mentionAgents, text })
    ) {
      if (slashState !== null) setSlashState(null);
      return;
    }
    const nextState = getSlashCommandState(text, cursor);
    if (
      slashState?.query === nextState?.query &&
      slashState?.start === nextState?.start &&
      slashState?.end === nextState?.end
    ) {
      return;
    }
    setSlashState(nextState);
    setSlashIndex(0);
  }

  function closeSlashPicker() {
    setSlashState(null);
  }

  function chooseSlashCommand(command: AntigravitySlashCommand) {
    if (!slashState) return;
    const { nextText, nextCursor } = insertSlashCommand(value, slashState, command.name);
    setValue(nextText);
    closeSlashPicker();
    focusComposer(nextCursor);
  }

  function handleSlashKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!slashState || slashCandidates.length === 0) return false;

    if (event.key === "ArrowDown") {
      event.preventDefault();
      setSlashIndex((current) => (current + 1) % slashCandidates.length);
      return true;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setSlashIndex((current) => (current - 1 + slashCandidates.length) % slashCandidates.length);
      return true;
    }
    if (event.key === "Enter" || event.key === "Tab") {
      event.preventDefault();
      chooseSlashCommand(slashCandidates[slashIndex] ?? slashCandidates[0]);
      return true;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      closeSlashPicker();
      return true;
    }
    return false;
  }

  return {
    slashState,
    slashIndex,
    slashCandidates,
    slashPickerRef,
    refreshSlashState,
    chooseSlashCommand,
    handleSlashKeyDown,
    closeSlashPicker,
  };
}
