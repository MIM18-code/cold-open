import { app } from "../../core/app.ts";
import type { DocumentSession } from "../../core/session.ts";

export interface CaretMark {
  session: DocumentSession;
  paragraphId: string;
}

/** The scene the writer was in when they left the script view, kept so the map has a playhead. */
let lastCaret: CaretMark | null = null;

/** The caret's paragraph, or while a planning view stands in for the editor, the one the writer left it in. */
export function caretParagraph(session: DocumentSession): string | null {
  if (app.editor) return app.editor.currentParagraphId();
  return lastCaret?.session === session ? lastCaret.paragraphId : null;
}

export function setLastCaret(next: CaretMark | null): void {
  lastCaret = next;
}
