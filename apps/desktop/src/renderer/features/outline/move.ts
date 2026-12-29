import { moveScenes } from "@screenplay/engine";
import type { DocumentSession } from "../../core/session.ts";
import { productionDraftBlock } from "../scene-operations/model.ts";
import type { SceneMove } from "./plan.ts";
import { withMoveSuggestion } from "../track-changes/moves.ts";

export function moveBlock(session: DocumentSession, olderWriter: boolean): string | undefined {
  if (session.readOnly) return "This script is read-only.";
  if (olderWriter) return "A co-writer needs to update Cold Open before you can move multiple scenes at once.";
  return productionDraftBlock(session.doc);
}

/** Recheck after flushing fields. A typing change can invalidate even a move whose scene IDs are still present. */
export function applySceneMove(session: DocumentSession, move: SceneMove, olderWriter: boolean, proposedBy?: "ai-apps"): boolean {
  if (session.script() !== move.base) throw new Error("The script changed. Check the updated page counts before moving scenes.");
  const block = moveBlock(session, olderWriter);
  if (block) throw new Error(block);
  if (move.script === move.base) return false;
  session.undo.stopCapturing();
  try {
    const moveGroup = () => session.edit(() => moveScenes(session.doc, move.sceneIds, move.beforeId));
    return proposedBy ? withMoveSuggestion(session.doc, moveGroup) : moveGroup();
  } finally {
    session.undo.stopCapturing();
  }
}
