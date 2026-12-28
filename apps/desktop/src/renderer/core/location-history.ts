import { plainText } from "@screenplay/engine";
import type { RelativePosition } from "yjs";

import type { EditorBridge, Position } from "./editor-bridge.ts";
import type { DocumentSession } from "./session.ts";

interface Place extends Position {
  relative: RelativePosition;
}
interface Trail {
  items: Place[];
  index: number;
  muted: boolean;
}

const trails = new WeakMap<DocumentSession, Trail>();
function trail(session: DocumentSession): Trail {
  let history = trails.get(session);
  if (!history) {
    history = { items: [], index: -1, muted: false };
    trails.set(session, history);
  }
  return history;
}

function capture({ doc }: DocumentSession, at: Position): Place {
  return { ...at, relative: doc.relativePosition(doc.bodyIndex(at), 1) };
}

function resolve({ doc }: DocumentSession, place: Place): Position | null {
  const { paragraphId, offset, relative } = place;
  if (!doc.has(paragraphId)) return null;
  const point = doc.absolutePosition(relative);
  const at = point?.type === doc.body ? doc.positionAt(point.index) : null;
  if (at?.paragraphId === paragraphId) return at;
  // A split can leave the character on another line. Stay on the line the writer visited.
  return { paragraphId, offset: Math.min(offset, plainText(doc.paragraph(paragraphId).runs).length) };
}

function same(a: Position | null, b: Position): boolean {
  return a?.paragraphId === b.paragraphId && a.offset === b.offset;
}

export function recordJump(session: DocumentSession, from: Position | null, to: Position): void {
  const history = trail(session);
  if (history.muted || !from || same(from, to) || !session.doc.has(from.paragraphId) || !session.doc.has(to.paragraphId)) return;
  const previous = history.items[history.index];
  history.items.length = history.index + 1;
  if (previous?.paragraphId !== from.paragraphId || !same(resolve(session, previous), from)) {
    history.items.push(capture(session, from));
  }
  history.items.push(capture(session, to));
  if (history.items.length > 80) history.items = history.items.slice(-80);
  history.index = history.items.length - 1;
}

export function canMoveLocation(session: DocumentSession, direction: -1 | 1): boolean {
  const history = trail(session);
  return (direction < 0 ? history.items.slice(0, Math.max(0, history.index)) : history.items.slice(history.index + 1)).some((place) => session.doc.has(place.paragraphId));
}

export function moveLocation(session: DocumentSession, editor: EditorBridge | null, direction: -1 | 1): boolean {
  if (!editor) return false;
  const history = trail(session);
  for (let i = history.index + direction; i >= 0 && i < history.items.length; i += direction) {
    const at = resolve(session, history.items[i]!);
    if (!at) continue;
    history.index = i;
    history.muted = true;
    try {
      editor.revealParagraph(at.paragraphId, { select: false, offset: at.offset });
      editor.setSelection(at);
      editor.focus();
    } finally {
      history.muted = false;
    }
    return true;
  }
  return false;
}

/** Record explicit feature navigation once, even when revealing a paragraph also sets the selection. */
export function observeNavigation(session: () => DocumentSession, editor: EditorBridge, onJump = () => {}): () => void {
  const originalReveal = editor.revealParagraph.bind(editor), originalSet = editor.setSelection.bind(editor);
  let nesting = false;
  const reveal: EditorBridge["revealParagraph"] = (id, options) => {
    if (!nesting && options?.select) {
      recordJump(session(), editor.getSelection()?.head ?? null, { paragraphId: id, offset: options.offset ?? 0 });
      onJump();
    }
    const previous = nesting;
    nesting = true;
    try { originalReveal(id, options); }
    finally { nesting = previous; }
  };
  const set: EditorBridge["setSelection"] = (anchor, head) => {
    if (!nesting) {
      recordJump(session(), editor.getSelection()?.head ?? null, head ?? anchor);
      onJump();
    }
    originalSet(anchor, head);
  };
  editor.revealParagraph = reveal;
  editor.setSelection = set;
  return () => {
    if (editor.revealParagraph === reveal) editor.revealParagraph = originalReveal;
    if (editor.setSelection === set) editor.setSelection = originalSet;
  };
}
