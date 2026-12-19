// What the Rhymes panel reads from and writes to the script at the caret.
import { plainText } from "@screenplay/engine";

import type { App } from "../../core/app.ts";
import type { Position } from "../../core/editor-bridge.ts";
import { insertion, wordAt } from "./rhymes.ts";

/** The longest selection the panel takes as its search; longer ones are not a word or phrase to rhyme. */
const MAX_PHRASE = 120;

function paragraphText(app: App, id: string): string | null {
  const paragraph = app.session.script().paragraphs.find((p) => p.id === id);
  return paragraph ? plainText(paragraph.runs) : null;
}

/** The selection within one paragraph, or the word at the caret. */
export function textAtCaret(app: App): string {
  const selection = app.editor?.getSelection();
  if (!selection) return "";
  const text = paragraphText(app, selection.head.paragraphId);
  if (text === null) return "";
  const { anchor, head } = selection;
  if (anchor.paragraphId === head.paragraphId && anchor.offset !== head.offset) {
    const picked = text.slice(Math.min(anchor.offset, head.offset), Math.max(anchor.offset, head.offset)).replace(/\s+/g, " ").trim();
    if (picked && picked.length <= MAX_PHRASE) return picked;
  }
  return wordAt(text, head.offset);
}

/** The later of a selection's two ends in the script, whichever way it was made. */
export function selectionEnd(paragraphIds: readonly string[], anchor: Position, head: Position): Position {
  const a = paragraphIds.indexOf(anchor.paragraphId), h = paragraphIds.indexOf(head.paragraphId);
  if (a !== h) return a > h ? anchor : head;
  return anchor.offset > head.offset ? anchor : head;
}

/** Insert a word after the selection (or after the word under the cursor), then return focus to the script. */
export function insertAtCaret(app: App, word: string): void {
  if (app.session.readOnly) return;
  const editor = app.editor, selection = editor?.getSelection();
  if (!editor || !selection) return;
  const ids = app.session.script().paragraphs.map((paragraph) => paragraph.id);
  const collapsed = selection.anchor.paragraphId === selection.head.paragraphId && selection.anchor.offset === selection.head.offset;
  const end = selectionEnd(ids, selection.anchor, selection.head);
  const text = paragraphText(app, end.paragraphId);
  if (text === null) return;
  let offset = end.offset;
  // If the cursor is in the middle of a word, insert after that word instead of splitting it.
  const isWord = (char: string | undefined) => !!char && /[\p{L}\p{M}\p{N}'\u2019-]/u.test(char);
  if (collapsed && isWord(text[offset - 1]) && isWord(text[offset])) {
    while (offset < text.length && isWord(text[offset])) offset++;
  }
  const added = insertion(text, offset, word);
  editor.replaceText(end.paragraphId, offset, offset, added);
  editor.setSelection({ paragraphId: end.paragraphId, offset: offset + added.length });
  editor.focus();
}
