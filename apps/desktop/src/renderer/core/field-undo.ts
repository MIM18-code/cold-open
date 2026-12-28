// Undo and Redo for text fields outside the script: notes, synopses, Find, settings. Chromium keeps one undo stack per
// page and shares it with the script's editable text, so its own undo could rewrite the script. Each field keeps its
// own history here instead, for as long as the field is on screen and the same script is open.
type Field = HTMLInputElement | HTMLTextAreaElement;
interface Moment { value: string; from: number | null; to: number | null; }
/** `value` and `caret` are as the last edit left them. */
interface History { undo: Moment[]; redo: Moment[]; value: string; caret: number | null; kind: string; at: number; }

const LIMIT = 200;
/** Typing this close together, of one kind and inside one word, is one step. */
const PAUSE = 1500;
// Passwords and keys are left out: their old text should not stay in memory.
const TYPES = new Set(["text", "search", "email", "url", "tel", "number"]);

let histories = new WeakMap<Field, History>();
let before: { field: Field; moment: Moment; composing: boolean; recorded: boolean } | null = null;
let applying = false;

function asField(target: EventTarget | null): Field | null {
  if (target instanceof HTMLTextAreaElement) return target.closest(".editor-pm") ? null : target;
  return target instanceof HTMLInputElement && TYPES.has(target.type) ? target : null;
}

const moment = (field: Field): Moment => ({ value: field.value, from: field.selectionStart, to: field.selectionEnd });

function onBeforeInput(event: Event): void {
  const field = asField(event.target);
  // A composition replaces its own text many times; what was there before it began is the step to go back to.
  if (!field || applying || (before?.field === field && before.composing)) return;
  before = { field, moment: moment(field), composing: (event as InputEvent).isComposing, recorded: false };
}

function onInput(event: Event): void {
  const field = asField(event.target), { inputType: kind = "", data } = event as InputEvent;
  if (!field || applying || before?.field !== field) return;
  const edit = before, start = edit.moment;
  if (!edit.composing) before = null;
  if (start.value === field.value && !edit.recorded) return;
  let history = histories.get(field);
  // The app filled the field with something else since the last edit, so earlier steps belong to other text.
  if (!history || (history.value !== start.value && !edit.recorded)) {
    history = { undo: [], redo: [], value: start.value, caret: null, kind: "", at: 0 };
    histories.set(field, history);
  }
  const now = Date.now();
  const joins = edit.recorded || (kind === history.kind && now - history.at < PAUSE && start.from === start.to && start.from === history.caret
    && (kind.startsWith("deleteContent") || (kind === "insertText" && !/\s/.test(data ?? ""))));
  if (!joins) {
    history.undo.push(start);
    if (history.undo.length > LIMIT) history.undo.shift();
  }
  edit.recorded = true;
  history.redo = [];
  Object.assign(history, { value: field.value, caret: field.selectionStart, kind: edit.composing ? "" : kind, at: now });
}

const onCompositionEnd = () => { before = null; };

function focusedHistory(): { field: Field; history: History } | null {
  const field = asField(document.activeElement), history = field && histories.get(field);
  return field && history && !field.readOnly && !field.disabled && history.value === field.value ? { field, history } : null;
}

export const canUndoInField = (action: "undo" | "redo"): boolean => !!focusedHistory()?.history[action].length;

/** Undo or redo in the field that has focus. False when there is nothing to do. */
export function undoInField(action: "undo" | "redo"): boolean {
  const { field, history } = focusedHistory() ?? {};
  const next = history?.[action].pop();
  if (!field || !history || !next) return false;
  history[action === "undo" ? "redo" : "undo"].push(moment(field));
  // React only hears a change made through the element's own setter.
  const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(field, next.value);
  Object.assign(history, { value: next.value, caret: null, kind: "", at: 0 });
  applying = true;
  try {
    // Number and email fields have no selection to restore.
    if (next.from !== null && next.to !== null) field.setSelectionRange(next.from, next.to);
    field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: action === "undo" ? "historyUndo" : "historyRedo" }));
  } finally {
    applying = false;
  }
  return true;
}

/**
 * End every field's history: another document is open now. Revert keeps scene IDs, so a synopsis keeps its field, often
 * with the same words in it, and its old steps would write the replaced document's text into this one.
 */
export function clearFieldUndo(): void {
  histories = new WeakMap();
  before = null;
}

export function installFieldUndo(target: Document = document): () => void {
  target.addEventListener("beforeinput", onBeforeInput, true);
  target.addEventListener("input", onInput, true);
  target.addEventListener("compositionend", onCompositionEnd, true);
  return () => {
    target.removeEventListener("beforeinput", onBeforeInput, true);
    target.removeEventListener("input", onInput, true);
    target.removeEventListener("compositionend", onCompositionEnd, true);
  };
}
