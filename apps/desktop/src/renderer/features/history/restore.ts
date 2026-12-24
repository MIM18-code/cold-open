// Put a stored version in place of the open script. Kept apart from the panel so tests can load it without React.
import { captureScriptNotes, reanchorLoadedPageLocks, scenesOf, type ScreenplayDoc } from "@screenplay/engine";

import { HISTORY_ID_KEY, type DocumentSession } from "../../core/session.ts";
import { reanchorRecords } from "../rewrite/records.ts";
import { reanchorChanges } from "../track-changes/model.ts";

/**
 * Restore a whole version as one undoable edit. Loading its text gives every character a new ID, so whatever its
 * metadata ties to a place in the text is looked up in the version and tied to the same place in the script.
 * (load() does that itself for script notes.)
 */
export function restoreDraft(session: DocumentSession, version: ScreenplayDoc): void {
  const { doc } = session, source = version.toScript();
  session.replaceDraft(() => {
    const metadata = version.meta.toJSON();
    for (const key of [...doc.meta.keys()]) if (key !== HISTORY_ID_KEY) doc.meta.delete(key);
    for (const [key, value] of Object.entries(metadata)) if (key !== HISTORY_ID_KEY) doc.meta.set(key, structuredClone(value));
    doc.load(source);
    reanchorChanges(version, doc);
    reanchorRecords(version, doc);
    reanchorLoadedPageLocks(version, doc);
  });
}

/**
 * Put one scene of a version in place of the same scene in the open script, as one undoable edit. Only what differs
 * changes, so notes, bookmarks, page starts and tracked changes on the rest keep their places, and Track Changes and
 * Revision Mode mark just those words, as when the writer types them.
 */
export function restoreScene(session: DocumentSession, version: ScreenplayDoc, sceneId: string): void {
  const { doc } = session, source = version.paragraphs();
  session.undo.stopCapturing();
  session.edit(() => {
    const wanted = scenesOf(source).find((s) => s.sceneId === sceneId);
    const present = doc.paragraphs(), current = scenesOf(present).find((s) => s.sceneId === sceneId);
    if (!wanted || !current) throw new Error("This scene is no longer in the script. Restore the whole draft, or copy the scene from the version’s text.");
    if (present.slice(current.start, current.end).some((p) => p.sceneNumber)) throw new Error("This scene has its own scene number, so it can’t be restored alone. Restore the whole draft, or copy the scene from the version’s text.");
    const parts = source.slice(wanted.start, wanted.end);
    if (parts.some((p) => !current.paragraphIds.includes(p.id) && doc.has(p.id))) throw new Error("Part of this scene is now in another scene. Restore the whole draft, or copy the scene from the version’s text.");
    // Paragraphs whose order changed, and any between them, are replaced as one block, which Track Changes can reject.
    const now = current.paragraphIds.filter((id) => wanted.paragraphIds.includes(id)), then = wanted.paragraphIds.filter((id) => now.includes(id));
    const from = now.findIndex((id, i) => id !== then[i]), to = now.findLastIndex((id, i) => id !== then[i]);
    const stay = new Set(now.filter((_id, i) => from < 0 || i < from || i > to));
    for (const id of [...current.paragraphIds].reverse()) if (!stay.has(id)) doc.deleteParagraph(id);
    parts.forEach((p, i) => stay.has(p.id) ? doc.matchParagraph(p.id, p) : doc.insertParagraph(current.start + i, p));
    // A script note that came back with its paragraph gets its place.
    captureScriptNotes(doc, true);
  });
  session.undo.stopCapturing();
}
