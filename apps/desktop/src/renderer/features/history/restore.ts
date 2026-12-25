// Put a stored version in place of the open script. Kept apart from the panel so tests can load it without React.
import {
  captureScriptNotes, increasing, MOVE_KNOWLEDGE_PREFIX, moveParagraphs, PROJECT_TAG_PREFIX, reanchorLoadedPageLocks, scenesOf, type Paragraph, type ScreenplayDoc,
} from "@screenplay/engine";

import { HISTORY_ID_KEY, type DocumentSession } from "../../core/session.ts";
import { reanchorRecords } from "../rewrite/records.ts";
import { reanchorChanges } from "../track-changes/model.ts";

/**
 * Give the script these paragraphs. Those that it has already stay, and only what differs in them changes, so what a
 * co-writer types meanwhile stays in its line. Those in another order are moved, which typing follows too.
 */
function matchParagraphs(doc: ScreenplayDoc, wanted: readonly Paragraph[]): void {
  doc.absorbLead();
  const shared = wanted.flatMap((p, index) => doc.has(p.id) ? { id: p.id, index } : []), places = new Map(shared.map(({ id }, i) => [id, i]));
  const now = doc.paragraphs().flatMap((p) => places.get(p.id) ?? []), stay = new Set(increasing(now).map((i) => now[i]));
  for (let i = shared.length - 1; i >= 0; i--) {
    if (stay.has(i)) continue;
    const last = shared[i]!.id, before = shared[i + 1]?.id ?? null;
    while (i && !stay.has(i - 1) && doc.indexOf(shared[i - 1]!.id) === doc.indexOf(shared[i]!.id) - 1) i--;
    moveParagraphs(doc, shared[i]!.id, last, before);
  }
  const gaps = Array.from({ length: shared.length + 1 }, (_, i) => {
    const above = shared[i - 1], below = shared[i];
    return { from: above ? doc.range(above.id).end : 0, to: below ? doc.range(below.id).start - 1 : doc.body.length, paragraphs: wanted.slice(above ? above.index + 1 : 0, below?.index) };
  });
  // From the end backwards, so the places before stay valid.
  for (const { from, to, paragraphs } of gaps.reverse()) if (from < to || paragraphs.length) doc.replaceFragment(from, to, { runs: [], paragraphs });
  for (const { id, index } of shared) doc.matchParagraph(id, wanted[index]!);
}

/** Keep the draft, then change it. What someone writes while it is being kept has to be kept too, so then it is kept again. */
export async function keepThen(session: DocumentSession, keep: () => Promise<unknown>, change: () => void): Promise<void> {
  for (let tries = 0; tries < 5; tries++) {
    const saving = keep(), { version } = session;
    await saving;
    if (session.version === version) return change();
  }
  throw new Error("Nothing was restored because co-writers kept typing while the app tried to save the current draft. Wait for them to pause, then try again.");
}

/**
 * Restore a whole version as one undoable edit. Text that comes back has new character IDs, so whatever the version's
 * metadata ties to a place in the text is looked up in the version and tied to the same place in the script.
 */
export function restoreDraft(session: DocumentSession, version: ScreenplayDoc): void {
  const { doc } = session, source = version.toScript();
  // The records of moves are about the text of the open script. The version's tags are in its FDX data.
  const stays = (key: string) => key === HISTORY_ID_KEY || key.startsWith(MOVE_KNOWLEDGE_PREFIX);
  session.replaceDraft(() => {
    for (const key of [...doc.meta.keys()]) if (!stays(key)) doc.meta.delete(key);
    doc.sceneCopies.clear();
    // Before the version's tracked changes are there, which would follow the moves.
    matchParagraphs(doc, source.paragraphs);
    for (const [key, value] of Object.entries({ ...version.meta.toJSON(), ...(source.fdx && { fdx: source.fdx }) }))
      if (!stays(key) && !key.startsWith(PROJECT_TAG_PREFIX)) doc.meta.set(key, structuredClone(value));
    captureScriptNotes(doc);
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
