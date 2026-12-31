import { app, type ToastAction } from "../../core/app.ts";
import type { Position } from "../../core/editor-bridge.ts";
import type { DocumentSession } from "../../core/session.ts";
import { revealScene } from "../../core/reveal-scene.ts";

type Step = DocumentSession["undo"]["undoStack"][number];
const watching = new Map<string, () => void>();

/** The edit just made, for announceEdit when the message has to wait for something else first. */
export const lastEdit = (session: DocumentSession = app.session): Step | undefined => session.undo.undoStack.at(-1);

/** Say what an edit did. The message goes once that edit is undone, when it is no longer true. */
export function announceEdit(key: string, message: string, action?: ToastAction, session: DocumentSession = app.session, step = lastEdit(session)): void {
  const { undo } = session, undone = () => !!step && !undo.undoStack.includes(step);
  watching.get(key)?.();
  if (undone()) return;
  const popped = () => {
    if (!undone()) return;
    stop();
    app.clearToast(key);
  };
  const stop = () => {
    undo.off("stack-item-popped", popped);
    if (watching.get(key) === stop) watching.delete(key);
  };
  undo.on("stack-item-popped", popped);
  watching.set(key, stop);
  app.toast(message, "success", key, action);
}

/** Text arrived in the script while the writer was elsewhere. Only the Show button takes them to it. */
export function announceInserted(key: string, message: string, at: Position): void {
  announceEdit(key, message, { label: "Show", waits: true, run: () => { if (app.session.doc.has(at.paragraphId)) revealScene(at.paragraphId, at.offset); } });
}
