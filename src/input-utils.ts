type KeyboardLikeEvent = {
  key: string;
  keyCode?: number;
  nativeEvent: {
    isComposing?: boolean;
    keyCode?: number;
  };
};

export function isImeComposing(event: KeyboardLikeEvent) {
  return (
    Boolean(event.nativeEvent.isComposing)
    || event.key === "Process"
    || event.keyCode === 229
    || event.nativeEvent.keyCode === 229
  );
}

type InputLikeEvent = {
  nativeEvent: Event;
};

export function isInputComposing(event: InputLikeEvent) {
  return Boolean((event.nativeEvent as Event & { isComposing?: boolean }).isComposing);
}

/** Checks IME composition on a native DOM KeyboardEvent (window/document listeners). */
export function isDomImeComposing(event: KeyboardEvent) {
  return Boolean(event.isComposing) || event.key === "Process" || event.keyCode === 229;
}

/** True when keyboard focus sits inside a text field, select, or contentEditable region. */
export function isEditableTarget(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}
