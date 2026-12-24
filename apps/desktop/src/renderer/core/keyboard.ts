const TEXT_INPUTS = new Set(["text", "search", "email", "url", "tel", "password", "number"]);
/** Editing in Find, an assistant prompt or a card must never reformat the screenplay. */
export function inOtherTextField(): boolean {
  if (typeof document === "undefined") return false;
  const focused = document.activeElement;
  if (!(focused instanceof HTMLElement) || focused.closest(".editor-pm")) return false;
  if (focused instanceof HTMLInputElement) return TEXT_INPUTS.has(focused.type);
  return focused instanceof HTMLTextAreaElement || focused.isContentEditable;
}

/**
 * Return and Escape pressed while an input method is composing belong to it: they choose or drop its suggestion. Text
 * fields' own handlers never see them, so confirming a word cannot also replace a match or send a question.
 */
export function installComposition(target: Window = window): () => void {
  const keydown = (event: KeyboardEvent) => {
    if ((event.isComposing || event.keyCode === 229) && (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)) event.stopPropagation();
  };
  target.addEventListener("keydown", keydown, true);
  return () => target.removeEventListener("keydown", keydown, true);
}
