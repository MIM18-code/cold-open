import type { EditorBridge, Position, Selection } from "../../core/editor-bridge.ts";

/** Where the writer was when they asked for something that finishes later. */
export interface Place { selection: Selection | null; focus: Element | null }

const focused = (): Element | null => typeof document === "undefined" ? null : document.activeElement;
const samePoint = (a: Position, b: Position) => a.paragraphId === b.paragraphId && a.offset === b.offset;

export function markPlace(editor: EditorBridge | null): Place {
  return { selection: editor?.getSelection() ?? null, focus: focused() };
}

/** The caret is no longer where it was, nor in the passage the result belongs to. */
export function caretLeft(editor: EditorBridge | null, place: Place, passage: readonly string[] = []): boolean {
  const now = editor?.getSelection() ?? null, then = place.selection;
  if (!now || !then) return now !== then;
  if (samePoint(now.anchor, then.anchor) && samePoint(now.head, then.head)) return false;
  return !passage.includes(now.anchor.paragraphId) || !passage.includes(now.head.paragraphId);
}

/**
 * The writer has gone on to something else, so a finished result leaves their caret and keyboard alone: the caret has
 * moved, or a field, list or dialog has taken the keyboard since.
 */
export function movedOn(editor: EditorBridge | null, place: Place, passage?: readonly string[]): boolean {
  const focus = focused();
  if (focus && focus !== document.body && focus !== place.focus && !editor?.hasFocus?.()) return true;
  return caretLeft(editor, place, passage);
}
