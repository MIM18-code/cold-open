import { captureScriptNotes, hasSceneNumbers, isOmitted, moveScene, newId, pageLocks, planParagraphSplit, plainText, sceneNumbersLocked, scenesOf, type Paragraph, type Scene, type ScreenplayDoc, type TextPosition } from "@screenplay/engine";
import type { Selection } from "../../core/editor-bridge.ts";
import { ReadOnlyError, type DocumentSession } from "../../core/session.ts";
import { SCENE_HEADING_PREFIX } from "../editor/rules.ts";
import { anchorAt, createRecord, planParagraphSplit as planRecordSplit, putRecord, records, resolveAnchor } from "../rewrite/records.ts";
export type SceneOperation = {
    kind: "duplicate";
    sceneId: string;
    copyNotes: boolean;
} | {
    kind: "move";
    sceneId: string;
    before: string | null;
} | {
    kind: "split";
    sceneId: string;
    at: TextPosition;
    heading: string;
} | {
    kind: "merge";
    sceneId: string;
};
export function applySceneOperation(session: DocumentSession, operation: SceneOperation): string {
    if (session.readOnly)
        throw new ReadOnlyError();
    const doc = session.doc, ps = doc.paragraphs(), scenes = scenesOf(ps), scene = scenes.find(s => s.sceneId === operation.sceneId);
    if (!scene)
        throw new Error("That scene is no longer in the script. Choose another scene.");
    refuseProductionDraft(doc, scene);
    let result = scene.headingId, change: () => void;
    if (operation.kind === "move") {
        if (operation.before && !scenes.some(s => s.sceneId === operation.before))
            throw new Error("The destination scene is no longer in the script. Choose another scene.");
        change = () => moveScene(doc, scene.sceneId, operation.before);
    }
    else if (operation.kind === "merge") {
        const previous = scenes[scenes.indexOf(scene) - 1];
        if (!previous || previous.end !== scene.start)
            throw new Error("Only adjacent scenes within the same section can merge.");
        if (previous.paragraphIds.some(id => doc.paragraph(id).sceneNumber) || isOmitted(doc.paragraph(previous.headingId)))
            throw new Error("The previous scene is numbered or omitted.");
        // Keep the heading as an action paragraph, rather than silently deleting words or note targets.
        change = () => { doc.setType(scene.headingId, "action"); };
        result = previous.headingId;
    }
    else if (operation.kind === "split") {
        if (!scene.paragraphIds.includes(operation.at.paragraphId) || operation.at.paragraphId === scene.headingId)
            throw new Error("Place the cursor inside the scene body before splitting.");
        const trimmedHeading = operation.heading.trim();
        if (!SCENE_HEADING_PREFIX.test(trimmedHeading) || operation.heading.length > 300)
            throw new Error("Start the new heading with INT., EXT., INT./EXT., EXT./INT., I/E, or EST. followed by a location (up to 300 characters).");
        refuseSplitAt(doc, operation.at);
        const id = newId(), heading = operation.heading.trim().toUpperCase();
        result = id;
        change = () => insertHeadingAt(doc, operation.at, id, heading);
    }
    else {
        const ids = new Map(scene.paragraphIds.map(id => [id, newId()])), dual = new Map<string, string>();
        const copies = ps.slice(scene.start, scene.end).map(p => { const q: Paragraph = structuredClone(p); q.id = ids.get(p.id)!; if (q.sceneId)
            q.sceneId = ids.get(p.id)!; delete q.sceneNumber; if (q.dual) {
            if (!dual.has(q.dual.block))
                dual.set(q.dual.block, newId());
            q.dual.block = dual.get(q.dual.block)!;
        } return q; });
        // A note goes with the scene where it resolves now, not by the paragraph its record names, which a split or
        // its Undo can leave stale. One that no longer resolves goes by its stored paragraph and is copied detached.
        const all = records(doc), targets = new Map(operation.copyNotes ? all.filter(r => (r.kind === "note" || r.kind === "alternative") && r.anchor).map(r => [r.id, resolveAnchor(doc, r.anchor)]) : []);
        const attached = all.filter(r => { if (!targets.has(r.id)) return false; const target = targets.get(r.id); return ids.has(target ? target.paragraphId : r.anchor!.paragraphId); });
        const replies = all.filter(r => r.parentId && attached.some(parent => parent.id === r.parentId)), copyRecords = [...attached, ...replies];
        if (all.length + copyRecords.length > 400)
            throw new Error("Copying this scene’s notes would exceed the 400-item limit. Uncheck copying notes or delete older notes, beats, or cuts first.");
        const newRecords = new Map(copyRecords.map(r => [r.id, createRecord(r.kind, r.title, r.text, { ...r })]));
        result = copies[0]!.id;
        change = () => { copies.forEach((p, i) => doc.insertParagraph(scene.end + i, p)); for (const r of copyRecords) {
            const next = newRecords.get(r.id)!;
            const target = targets.get(r.id);
            if (target)
                next.anchor = anchorAt(doc, { paragraphId: ids.get(target.paragraphId)!, offset: target.from }, { paragraphId: ids.get(target.paragraphId)!, offset: target.to });
            else
                delete next.anchor;
            if (r.parentId)
                next.parentId = newRecords.get(r.parentId)?.id;
            putRecord(doc, next);
        } captureScriptNotes(doc, true); };
    }
    session.undo.stopCapturing();
    session.edit(change);
    session.undo.stopCapturing();
    return result;
}

/**
 * Numbered or locked production drafts, and omitted scenes, keep their structure. A draft with any numbered scene
 * is a numbered draft (hasSceneNumbers, as revision tracking decides it), not only when this scene has a number.
 */
export function productionDraftBlock(doc: ScreenplayDoc): string | undefined {
    const pagesLocked = !!pageLocks(doc)?.length;
    const numbersLocked = sceneNumbersLocked(doc);
    const hasNumbers = hasSceneNumbers(doc.paragraphs());
    if (pagesLocked || numbersLocked || hasNumbers) {
        const steps: string[] = [];
        if (pagesLocked) steps.push("use Production > Unlock Pages");
        if (numbersLocked) steps.push("turn off Production > Lock Scene Numbers");
        if (hasNumbers) steps.push("use Script > Remove Scene Numbers");
        return `This requires an unnumbered, unlocked draft. First ${steps.join(", then ")}.`;
    }
}
function refuseProductionDraft(doc: ScreenplayDoc, scene: Scene): void {
    const reason = productionDraftBlock(doc);
    if (reason) throw new Error(reason);
    if (isOmitted(doc.paragraph(scene.headingId)))
        throw new Error("Restore an omitted scene before restructuring it.");
}
function refuseSplitAt(doc: ScreenplayDoc, at: TextPosition): void {
    const p = doc.paragraph(at.paragraphId), length = plainText(p.runs).length;
    if (at.offset < 0 || at.offset > length || p.dual)
        throw new Error("Choose a position outside dual dialogue.");
}
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/**
 * The start of the character an offset falls in. Offsets count UTF-16 units, so one inside an emoji (between its
 * surrogate halves, or inside a skin-tone or flag sequence) or between a letter and its combining accent would cut
 * a character in two. The whole character goes with the text after the split.
 */
export function characterStart(text: string, offset: number): number {
    if (offset <= 0 || offset >= text.length)
        return offset;
    return graphemes.segment(text).containing(offset)?.index ?? offset;
}
/**
 * The split itself, shared by Split at cursor and New Scene at Selection: a scene heading goes in before the text
 * at `at`. A position inside a paragraph splits it first, so no words move into the heading, and notes on the text
 * after the split follow it into its new paragraph. Breakdown tags are formatting on the text and move with it.
 * Run inside one session.edit().
 */
function insertHeadingAt(doc: ScreenplayDoc, at: TextPosition, id: string, heading: string): void {
    const p = doc.paragraph(at.paragraphId), offset = characterStart(plainText(p.runs), at.offset);
    const runs = heading ? [{ text: heading }] : [];
    if (offset <= 0) {
        doc.insertParagraph(doc.indexOf(p.id), { id, sceneId: id, type: "sceneHeading", runs });
        return;
    }
    // Where every note is now, before the split changes which paragraph its words are in.
    const notes = planParagraphSplit(doc, p.id, offset), projectNotes = planRecordSplit(doc, p.id, offset);
    const tail = doc.splitParagraph(p.id, offset, p.type);
    doc.insertParagraph(doc.indexOf(tail), { id, sceneId: id, type: "sceneHeading", runs });
    notes(tail);
    projectNotes(tail);
}
/**
 * Where New Scene at Selection would put the new heading: before the first selected character. Null when the
 * selection is empty, inside one word, starts on a scene heading, or reaches into another scene or past a section.
 */
export function newSceneTarget(paragraphs: readonly Paragraph[], selection: Selection | null): { sceneId: string; at: TextPosition } | null {
    if (!selection || (selection.anchor.paragraphId === selection.head.paragraphId && selection.anchor.offset === selection.head.offset))
        return null;
    const index = new Map(paragraphs.map((p, i) => [p.id, i]));
    const order = (p: TextPosition) => [index.get(p.paragraphId) ?? -1, p.offset] as const;
    const [a, b] = [order(selection.anchor), order(selection.head)];
    if (a[0] < 0 || b[0] < 0)
        return null;
    let [from, to] = a[0] < b[0] || (a[0] === b[0] && a[1] <= b[1]) ? [a, b] : [b, a];
    const length = (i: number) => plainText(paragraphs[i]!.runs).length;
    // A selection that starts at the end of a line or ends at the start of one does not take anything from it.
    while (from[0] < to[0] && from[1] >= length(from[0]))
        from = [from[0] + 1, 0];
    while (to[0] > from[0] && to[1] === 0)
        to = [to[0] - 1, length(to[0] - 1)];
    if (from[0] === to[0] && from[1] >= to[1])
        return null;
    if (from[0] === to[0] && !/\S\s+\S/.test(plainText(paragraphs[from[0]]!.runs).slice(from[1], to[1])))
        return null;
    const scene = scenesOf(paragraphs).find(s => s.start <= from[0] && from[0] < s.end);
    if (!scene || from[0] === scene.start || to[0] >= scene.end)
        return null;
    // A section (ACT TWO) ends the scene before it as far as this goes: text after one, before the next heading,
    // belongs to no scene, and a selection may not cross one.
    if (paragraphs.slice(scene.start, to[0] + 1).some(p => p.type === "section"))
        return null;
    const text = plainText(paragraphs[from[0]]!.runs);
    return { sceneId: scene.sceneId, at: { paragraphId: paragraphs[from[0]]!.id, offset: characterStart(text, from[1]) } };
}
/**
 * New Scene at Selection: an empty scene heading before the selection, one Undo step, no words deleted. Returns the
 * heading's ID for the caret. Refuses what scene operations refuse, with the same messages.
 */
export function newSceneAtSelection(session: DocumentSession, selection: Selection | null): string {
    if (session.readOnly)
        throw new ReadOnlyError();
    const doc = session.doc, target = newSceneTarget(doc.paragraphs(), selection);
    if (!target)
        throw new Error("Select text inside a scene, after its heading.");
    const scene = scenesOf(doc.paragraphs()).find(s => s.sceneId === target.sceneId)!;
    refuseProductionDraft(doc, scene);
    refuseSplitAt(doc, target.at);
    const id = newId();
    session.undo.stopCapturing();
    session.edit(() => insertHeadingAt(doc, target.at, id, ""));
    session.undo.stopCapturing();
    return id;
}
