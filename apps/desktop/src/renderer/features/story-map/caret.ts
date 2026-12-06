import type { DocumentSession } from "../../core/session.ts";

export interface CaretMark {
  session: DocumentSession;
  paragraphId: string;
}

/** The scene the writer was in when they left the script view, kept so the map has a playhead. */
let lastCaret: CaretMark | null = null;

export function getLastCaret(): CaretMark | null {
  return lastCaret;
}

export function setLastCaret(next: CaretMark | null): void {
  lastCaret = next;
}
