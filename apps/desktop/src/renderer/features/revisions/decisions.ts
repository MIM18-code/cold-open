// Undo in the Scene Move Conflicts dialog. The script is behind the dialog, so there only what was decided in it goes back.
import { app } from "../../core/app.ts";
import type { DocumentSession } from "../../core/session.ts";

type Action = "undo" | "redo";
/** The script's Undo and Redo steps that are decisions from the dialog. */
const steps = new WeakSet<object>();
const top = (action: Action) => app.session.undo[`${action}Stack`].at(-1);

/** Make a decision, and note its Undo step unless it changed nothing. */
export function decide({ undo }: DocumentSession, run: () => void): void {
  const before = undo.undoStack.at(-1);
  undo.stopCapturing();
  run();
  undo.stopCapturing();
  const step = undo.undoStack.at(-1);
  if (step && step !== before) steps.add(step);
}

/** Whether a decision is the next thing Undo (or Redo) takes back: nothing was done in the script since. */
export function isDecisionNext(action: Action): boolean {
  const step = top(action);
  return !!step && steps.has(step);
}

/** Whether Undo (or Redo) from the dialog takes back a decision. */
export const canUndoDecision = (action: Action): boolean =>
  app.ui.modal?.id === "revisions.moveConflicts" && !app.session.readOnly && isDecisionNext(action);

/** Take back the decision and nothing else. A co-writer can have left nothing of it to take back. */
export function undoDecision(action: Action): void {
  const other = action === "undo" ? "redo" : "undo", before = top(other);
  app.session.undo.onlyLast(action);
  const step = top(other);
  if (step && step !== before) steps.add(step);
}
