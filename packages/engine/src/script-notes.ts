/** Final Draft ScriptNotes are preserved XML, with native relative-position anchors for editable ranges.
 * Range is a zero-based [start,end) pair in FDX's printed character count. Unknown representations
 * remain visible and unchanged; a formerly valid range that loses its source must be reattached.
 */
import * as Y from "yjs";
import type { ScreenplayDoc, TextPosition } from "./doc.ts";
import { recordTextAnchorMoves, resolveTextAnchor } from "./anchors.ts";
import { fdxOffset, fdxPositionLookup, fdxPositions } from "./fdx.ts";
import { plainText, type Paragraph, type Script, type XmlNode } from "./model.ts";
import { DEFAULT_EXTRAS } from "./revisions.ts";
import { readOnce, storedFdx } from "./shapes.ts";
import { asXmlNode, attr, textOf } from "./xml.ts";
/**
 * Each note's anchor is its own entry in this root Y.Map, keyed by note key. Co-writers changing different notes
 * (a split moving one, a reattach of another) write different entries, which Yjs merges; two changes to the same
 * note keep the later writer's. A removed note's entry is null. A root type, so two copies that create it at once
 * still share one map. Session undo tracks it with the body and meta.
 */
export const SCRIPT_NOTE_ANCHOR_MAP = "scriptNoteAnchors";
/**
 * Set in the map once anchors live there, so a map emptied by removing the last note is not taken for one never
 * filled, which would bring the removed notes back from the older single value. Note keys always contain a scope
 * before their first colon, so no note has this key.
 */
const MIGRATED = ":migrated";
/**
 * Where builds before the map kept every anchor, as one value. It is read once into the map (see
 * prepareScriptNoteAnchors), and every change to the map writes it again, so an older build in the same co-writing
 * session still sees where notes are. A note an older build attaches or edits is read from here until it is changed.
 */
export const SCRIPT_NOTE_ANCHORS = "fdx.scriptNoteAnchors.v1";
// The Inklot... FDX attribute names (also InklotDetachedKey, InklotTagId) keep the old app name: Backlot reads them from saved files.
export const ORPHAN_NOTE_ATTR = "InklotUnresolvedNote";
interface EndPoint {
    paragraphId: string;
    offset: number;
    relative: number[];
}
interface RangeAnchor {
    start: EndPoint;
    end: EndPoint;
    quote: string;
    rawRange?: string;
    signature: string;
    originalNode?: XmlNode;
    scope?: string;
}
type Anchors = Record<string, RangeAnchor>;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/**
 * Bytes that decode to a position in the body, by character or (at its end) by the body's name. Resolving a position
 * that names another root type creates that type in the Y.Doc, and Yjs throws on one that names neither.
 */
function inBody(relative: unknown): boolean {
    if (!Array.isArray(relative) || !Array.from(relative).every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255))
        return false;
    try {
        const position = Y.decodeRelativePosition(Uint8Array.from(relative));
        return position.type === null && (position.item !== null ? position.tname === null : position.tname === "body");
    }
    catch {
        return false;
    }
}
const isEndPoint = (value: unknown): value is EndPoint => isRecord(value) && typeof value.paragraphId === "string" && Number.isSafeInteger(value.offset)
    && inBody(value.relative);
function asAnchor(anchor: unknown): RangeAnchor | undefined {
    if (!isRecord(anchor) || !isEndPoint(anchor.start) || !isEndPoint(anchor.end) || typeof anchor.quote !== "string" || typeof anchor.signature !== "string")
        return undefined;
    const originalNode = asXmlNode(anchor.originalNode);
    const point = ({ paragraphId, offset, relative }: EndPoint): EndPoint => ({ paragraphId, offset, relative: Array.from(relative) });
    return { start: point(anchor.start), end: point(anchor.end), quote: anchor.quote, signature: anchor.signature,
        ...(typeof anchor.rawRange === "string" ? { rawRange: anchor.rawRange } : {}), ...(originalNode ? { originalNode } : {}),
        ...(typeof anchor.scope === "string" ? { scope: anchor.scope } : {}) };
}
/** The anchors as captureScriptNotes writes them. The meta value syncs, so anchors of another shape are left out. */
function asAnchors(value: unknown): Anchors | undefined {
    if (!isRecord(value))
        return undefined;
    const anchors: Anchors = {};
    for (const [key, entry] of Object.entries(value)) {
        const parsed = asAnchor(entry);
        if (parsed)
            anchors[key] = parsed;
    }
    return anchors;
}
const anchorCache = new WeakMap<object, Anchors | undefined>();
const noteAnchorCache = new WeakMap<object, RangeAnchor | undefined>();
const anchorMap = (doc: ScreenplayDoc) => doc.ydoc.getMap<unknown>(SCRIPT_NOTE_ANCHOR_MAP);
const legacyAnchors = (doc: ScreenplayDoc) => readOnce(anchorCache, doc.meta.get(SCRIPT_NOTE_ANCHORS), asAnchors);
/** The map's entries, without malformed ones. */
function ownAnchors(doc: ScreenplayDoc): Anchors {
    const anchors: Anchors = {};
    for (const [key, value] of anchorMap(doc).entries()) {
        const anchor = readOnce(noteAnchorCache, value, asAnchor);
        if (anchor)
            anchors[key] = anchor;
    }
    return anchors;
}
/** Whether anchors live in the map: marked so, or (written before the mark) holding any entry. */
const migrated = (doc: ScreenplayDoc) => anchorMap(doc).size > 0;
/** Whether this document has stored anchors at all, in the map or (from an older build) the single value. */
export function hasScriptNoteAnchors(doc: ScreenplayDoc): boolean {
    return migrated(doc) || doc.meta.has(SCRIPT_NOTE_ANCHORS);
}
/** An anchor this note can use: made for the same note, and agreeing with its Range unless the Range is stale XML. */
function fits(doc: ScreenplayDoc, printedRange: PrintedRange, found: Found, anchor: RangeAnchor): boolean {
    if (anchor.signature !== found.signature)
        return false;
    const range = attr(found.node, "Range");
    if (range === anchor.rawRange)
        return true;
    const target = resolved(doc, anchor);
    return !!target && range === printedRange(target.from, target.to);
}
/**
 * Each note's anchor: its entry in the map. Before the map has any entries, the single value an older build wrote.
 * After, the single value still answers for a note the map has no fitting entry for: one an older build in the same
 * session attached, reattached or edited.
 */
function effectiveAnchors(doc: ScreenplayDoc, script: Script = rawScript(doc), found: Found[] = findNotes(script), printedRange = printedRanges(script)): Anchors {
    const legacy = legacyAnchors(doc);
    if (!migrated(doc))
        return { ...legacy };
    const own = ownAnchors(doc);
    if (!legacy)
        return own;
    const anchors = { ...own };
    for (const note of found) {
        const old = legacy[note.key], mine = own[note.key];
        if (!old || (mine && fits(doc, printedRange, note, mine)))
            continue;
        if (!mine || fits(doc, printedRange, note, old))
            anchors[note.key] = old;
    }
    return anchors;
}
/** A deleted paragraph took the XML with it. Its note can still be reattached. */
function detached(doc: ScreenplayDoc, anchor: RangeAnchor): anchor is RangeAnchor & { originalNode: XmlNode; scope: string } {
    return !!anchor.originalNode && !!anchor.scope && anchor.scope !== "document" && !doc.has(anchor.scope);
}
/**
 * Copy an older build's single value into the map and mark it, once: only while the map has never been filled.
 * Every copy writes the same entries. Called before every write to the map.
 */
function migrate(doc: ScreenplayDoc): void {
    const map = anchorMap(doc), legacy = legacyAnchors(doc);
    if (map.has(MIGRATED))
        return;
    if (!map.size && legacy) {
        // Undo can leave the single value one edit behind the note XML. Promoting
        // that stale entry would make repairScriptNotes add the deleted note back.
        const present = new Set(findNotes(rawScript(doc)).map(note => note.key));
        for (const [key, anchor] of Object.entries(legacy))
            if (present.has(key) || detached(doc, anchor))
                map.set(key, structuredClone(anchor));
    }
    map.set(MIGRATED, true);
}
/** Set one note's entry, writing nothing when it already holds that anchor. A note without a place keeps the entry it has, unless that says it was removed. */
function putAnchor(doc: ScreenplayDoc, key: string, anchor: RangeAnchor | null): void {
    const map = anchorMap(doc), next = structuredClone(anchor);
    if (!next && map.get(key) === null)
        map.delete(key);
    if (next && JSON.stringify(map.get(key)) !== JSON.stringify(next))
        map.set(key, next);
}
/** Mark the entries of all other notes as removed. */
function dropOthers(doc: ScreenplayDoc, notes: Found[]): void {
    const map = anchorMap(doc), present = new Set(notes.map((found) => found.key));
    for (const [key, value] of [...map.entries()])
        if (key !== MIGRATED && value !== null && !present.has(key))
            map.set(key, null);
}
/** Write the single value older builds read from what the map now says. */
function mirror(doc: ScreenplayDoc, script: Script = rawScript(doc), found: Found[] = findNotes(script)): void {
    const anchors = effectiveAnchors(doc, script, found);
    if (found.length || Object.keys(anchors).length) {
        if (JSON.stringify(doc.meta.get(SCRIPT_NOTE_ANCHORS)) !== JSON.stringify(anchors))
            doc.meta.set(SCRIPT_NOTE_ANCHORS, anchors);
    }
    else if (doc.meta.has(SCRIPT_NOTE_ANCHORS))
        doc.meta.delete(SCRIPT_NOTE_ANCHORS);
}
/**
 * When a document is opened: read an older build's single value into the map, or, with no anchors stored at all,
 * capture them from the notes' Ranges.
 */
export function prepareScriptNoteAnchors(doc: ScreenplayDoc): void {
    if (migrated(doc))
        return;
    if (doc.meta.has(SCRIPT_NOTE_ANCHORS))
        doc.ydoc.transact(() => migrate(doc));
    else
        captureScriptNotes(doc);
}
export interface ScriptNoteInfo {
    key: string;
    node: XmlNode;
    text: string;
    author: string;
    /** Final Draft's note Name, shown as the note's heading when present. */
    title: string;
    color: string;
    scope: string;
    state: "anchored" | "unmapped" | "orphan";
    from?: TextPosition;
    to?: TextPosition;
}
interface Found {
    key: string;
    scope: string;
    node: XmlNode;
    parent: (XmlNode | string)[];
    index: number;
    signature: string;
}
function signature(node: XmlNode): string {
    return JSON.stringify({ ...node, attrs: node.attrs.filter(([k]) => k !== "Range" && k !== ORPHAN_NOTE_ATTR) });
}
function hash(text: string): string {
    let value = 14695981039346656037n;
    for (let i = 0; i < text.length; i++)
        value = BigInt.asUintN(64, (value ^ BigInt(text.charCodeAt(i))) * 1099511628211n);
    return value.toString(16);
}
function findNotes(script: Script): Found[] {
    const result: Found[] = [], counts = new Map<string, number>();
    const walk = (children: (XmlNode | string)[], scope: string): void => {
        children.forEach((node, index) => {
            if (typeof node === "string")
                return;
            if (node.name === "ScriptNote") {
                const sig = signature(node), base = `${scope}:${hash(sig)}`, occurrence = counts.get(base) ?? 0;
                counts.set(base, occurrence + 1);
                result.push({ key: attr(node, "InklotDetachedKey") ?? `${base}:${occurrence}`, scope, node, parent: children, index, signature: sig });
            }
            else if (node.name !== "TitlePage")
                walk(node.children, scope);
        });
    };
    walk(script.fdx?.before ?? [], "document");
    walk(script.fdx?.after ?? [], "document");
    for (const p of script.paragraphs) {
        walk(p.fdx?.before ?? [], p.id);
        walk(p.fdx?.after ?? [], p.id);
    }
    return result;
}
function rawScript(doc: ScreenplayDoc): Script {
    return { titlePage: [], paragraphs: structuredClone([...doc.paragraphs()]), fdx: structuredClone(storedFdx(doc)) };
}
/** The stored extras with the notes' current ranges written in, and none of the other projections toScript() adds. */
export function storedFdxWithNotes(doc: ScreenplayDoc): Script["fdx"] {
    return projectScriptNotes(doc, rawScript(doc)).fdx;
}
function rangeOf(positionAt: ReturnType<typeof fdxPositionLookup>, found: Found): {
    from: TextPosition;
    to: TextPosition;
} | null {
    if (found.scope !== "document") {
        // Legacy paragraph ScriptNotes without a global Range belong to that paragraph.
        if (attr(found.node, "Range") !== undefined)
            return null;
        return { from: { paragraphId: found.scope, offset: 0 }, to: { paragraphId: found.scope, offset: 0 } };
    }
    const match = /^(\d+),(\d+)$/.exec((attr(found.node, "Range") ?? "").trim());
    if (!match)
        return null;
    const start = Number(match[1]), end = Number(match[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end)
        return null;
    const from = positionAt(start), to = positionAt(end);
    return from && to ? { from, to } : null;
}
function point(doc: ScreenplayDoc, at: TextPosition, assoc: number): EndPoint {
    return { ...at, relative: Array.from(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(doc.body, doc.bodyIndex(at), assoc))) };
}
function quote(doc: ScreenplayDoc, from: TextPosition, to: TextPosition, body = doc.body.toString()): string {
    return body.slice(doc.bodyIndex(from), doc.bodyIndex(to));
}
/** The anchor a note's own Range gives, if it has a usable one. `body` is the document's text, read once for all its notes. */
function captured(doc: ScreenplayDoc, body: string, positionAt: ReturnType<typeof fdxPositionLookup>, found: Found): RangeAnchor | null {
    const range = rangeOf(positionAt, found);
    if (!range || attr(found.node, ORPHAN_NOTE_ATTR))
        return null;
    const { from, to } = range;
    return { start: point(doc, from, 1), end: point(doc, to, from.paragraphId === to.paragraphId && from.offset === to.offset ? 1 : -1), originalNode: structuredClone(found.node), scope: found.scope, quote: quote(doc, from, to, body), signature: found.signature,
        ...(attr(found.node, "Range") !== undefined ? { rawRange: attr(found.node, "Range") } : {}) };
}
/**
 * Called in the same transaction as loading FDX or explicitly editing note XML. Never changes script text.
 * Without preserveExisting it captures every anchor afresh from the notes' Ranges (a newly loaded script). With it,
 * only notes that have no anchor get one, and nothing is removed (a duplicated scene's copied notes).
 */
export function captureScriptNotes(doc: ScreenplayDoc, preserveExisting = false): void {
    const script = rawScript(doc), notes = findNotes(script), positionAt = fdxPositionLookup(script.paragraphs), body = notes.length ? doc.body.toString() : "";
    let pending = notes;
    if (preserveExisting) {
        if (!notes.length)
            return;
        migrate(doc);
        const anchors = effectiveAnchors(doc, script, notes);
        // Newly duplicated legacy notes need anchors; existing global ranges may be stale XML
        // after typing or insertion and must keep their relative positions.
        pending = notes.filter(found => !anchors[found.key]);
    }
    else {
        // A script with no notes and nothing stored is left untouched, so opening it writes nothing.
        if (!anchorMap(doc).has(MIGRATED) && (notes.length || hasScriptNoteAnchors(doc)))
            anchorMap(doc).set(MIGRATED, true);
        dropOthers(doc, notes);
    }
    // Resolve every range before writing anchors. During a load the body is still
    // changing, so interleaving map writes and reads rebuilds the paragraph list for each note.
    const capturedNotes = pending.map(found => ({ key: found.key, anchor: captured(doc, body, positionAt, found) }));
    for (const { key, anchor } of capturedNotes)
        putAnchor(doc, key, anchor);
    mirror(doc, script, notes);
}
/**
 * After an explicit note edit (changeScriptNote): give a fresh anchor from its Range to the edited note, and to notes
 * whose anchor doesn't fit; a note whose key changed only because an identical note before it went (`renamed`, new
 * key to old) keeps its anchor. Drop the entries of notes that are gone. Every other note's entry is left alone, so
 * a co-writer moving it at the same time keeps the move.
 */
function recaptureEdited(doc: ScreenplayDoc, edited: string | undefined, renamed: ReadonlyMap<string, string>): void {
    migrate(doc);
    const script = rawScript(doc), notes = findNotes(script), positionAt = fdxPositionLookup(script.paragraphs), body = notes.length ? doc.body.toString() : "";
    const printedRange = printedRanges(script), anchors = effectiveAnchors(doc, script, notes, printedRange);
    for (const found of notes) {
        const previous = renamed.get(found.key), anchor = anchors[previous ?? found.key];
        if (found.key === edited || (anchor && !fits(doc, printedRange, found, anchor)))
            putAnchor(doc, found.key, captured(doc, body, positionAt, found));
        else if (anchor && previous !== undefined)
            putAnchor(doc, found.key, anchor);
    }
    dropOthers(doc, notes);
    mirror(doc, script, notes);
}
/** The keys of notes that an Undo took out: of "fdx", or only of the entries because "fdx" has changed since. */
export interface UndoneNotes { from: "fdx" | "entries"; keys: Set<string | null> }
/** Undo can't take back what a co-writer has changed since: of a note that its step made, either "fdx" or the entry. */
export function undoneNotes(doc: ScreenplayDoc, after: Y.Transaction): UndoneNotes[] {
    const changed = after.changed as Map<unknown, Set<string | null>>, step = after.origin instanceof Y.UndoManager ? after.origin.currStackItem : null;
    if (!step)
        return [];
    const undone: UndoneNotes[] = [];
    if (changed.get(doc.meta)?.has("fdx")) {
        const keysOf = (fdx: Script["fdx"]) => findNotes({ titlePage: [], paragraphs: [], fdx }).map(({ key }) => key), now = new Set(keysOf(storedFdx(doc)));
        const before = new Y.YMapEvent(doc.meta, after, new Set(["fdx"])).keys.get("fdx")?.oldValue as Script["fdx"];
        undone.push({ from: "fdx", keys: new Set(keysOf(before).filter((key) => !now.has(key))) });
    }
    const keys = changed.get(anchorMap(doc));
    let isWritten = false;
    Y.iterateDeletedStructs(after, step.insertions, (item) => { isWritten ||= item instanceof Y.Item && item.parent === doc.meta && item.parentSub === "fdx"; });
    if (keys && isWritten)
        undone.push({ from: "entries", keys });
    return undone;
}
/**
 * All notes are in the one value "fdx", so of two writers' changes at once it keeps one. The entries keep both: put
 * back a note that has only its entry, and take out one whose entry says that it was removed. Written, not worked out
 * by each reader, because beta 43 reads the notes from "fdx" and drops the entries of those it doesn't find there.
 * Of identical notes only the first (":0"): the entries don't tell which of them a co-writer meant.
 */
export function repairScriptNotes(doc: ScreenplayDoc, undone: readonly UndoneNotes[] = []): void {
    const map = anchorMap(doc), script: Script = { titlePage: [], paragraphs: [], fdx: structuredClone(storedFdx(doc)) };
    const notes = findNotes(script), keys = new Set(notes.map((found) => found.key));
    const wasUndone = (key: string, from: UndoneNotes["from"]) => undone.some((step) => step.from === from && step.keys.has(key));
    const lost = Object.entries(ownAnchors(doc)).flatMap(([key, { originalNode: node }]) =>
        node && !keys.has(key) && key === `document:${hash(signature(node))}:0` ? [{ key, node }] : []).filter(({ key }) => {
        if (!wasUndone(key, "fdx"))
            return true;
        map.set(key, null);
        return false;
    });
    const removed = notes.filter(({ key }) => key.endsWith(":0") && (map.get(key) === null || (wasUndone(key, "entries") && !map.has(key))));
    if (!lost.length && !removed.length)
        return;
    for (const { parent, index } of removed.reverse())
        parent.splice(index, 1);
    for (const { node } of lost.sort((a, b) => (a.key < b.key ? -1 : 1)))
        addNote(script, node);
    doc.meta.set("fdx", script.fdx);
}
/** Add a note to the script's own ones. */
function addNote(script: Script, node: XmlNode): void {
    const fdx = script.fdx ??= { rootAttrs: [["DocumentType", "Script"], ["Template", "No"], ["Version", "3"]], contentAttrs: [], before: [], after: [] };
    let group = [...fdx.before, ...fdx.after].find((n) => n.name === "ScriptNotes");
    if (!group) {
        group = { name: "ScriptNotes", attrs: [], children: [] };
        fdx.after.push(group);
    }
    group.children.push(node);
}
/**
 * Before splitParagraph(paragraphId, offset): find the notes on the text that will move into the new paragraph,
 * wherever each one resolves now (its relative positions, or the exact quote a moved scene falls back to). Call the
 * result with the new paragraph's ID once the split and anything inserted with it are done, in the same transaction:
 * those notes then point at the same words in the new paragraph. A note ending at the split keeps the text before
 * it; a zero-width note at the split goes with the text after it. Only the moved notes' entries change, so
 * co-writers splitting at once keep each other's moves. Never changes script text.
 */
export function planParagraphSplit(doc: ScreenplayDoc, paragraphId: string, offset: number): (created: string) => void {
    const anchors = effectiveAnchors(doc), plans: { key: string; anchor: RangeAnchor; from: TextPosition; to: TextPosition; moveFrom: boolean; moveTo: boolean; zero: boolean }[] = [];
    for (const [key, anchor] of Object.entries(anchors)) {
        const target = resolved(doc, anchor);
        if (!target)
            continue;
        const { from, to } = target, zero = from.paragraphId === to.paragraphId && from.offset === to.offset;
        const moveFrom = from.paragraphId === paragraphId && from.offset >= offset;
        const moveTo = to.paragraphId === paragraphId && (to.offset > offset || (zero && to.offset === offset));
        if (moveFrom || moveTo)
            plans.push({ key, anchor, from, to, moveFrom, moveTo, zero });
    }
    return (created) => {
        if (!plans.length)
            return;
        migrate(doc);
        for (const { key, anchor, from, to, moveFrom, moveTo, zero } of plans) {
            const a = moveFrom ? { paragraphId: created, offset: from.offset - offset } : from;
            const b = moveTo ? { paragraphId: created, offset: to.offset - offset } : to;
            putAnchor(doc, key, { ...anchor, start: point(doc, a, 1), end: point(doc, b, zero ? 1 : -1), quote: quote(doc, a, b) });
        }
        mirror(doc);
    };
}
/** After an Undo or Redo: keep the notes on text it brought back, also in the saved file (see recordAnchorMove). */
export function followUndoneScriptNotes(doc: ScreenplayDoc): void {
    // Both stores, without working out which one answers for a note: that reads the whole script, on every Undo.
    for (const { start, end } of [...Object.values(ownAnchors(doc)), ...Object.values(legacyAnchors(doc) ?? {})])
        recordTextAnchorMoves(doc, { start: start.relative, end: end.relative });
}
/** The shared resolver (relative positions first, then paragraph IDs, then the unique quote), then a multi-paragraph
 * range whose stored offsets still cover the same text. Anything else becomes an explicit orphan. */
function resolved(doc: ScreenplayDoc, anchor: RangeAnchor): {
    from: TextPosition;
    to: TextPosition;
} | null {
    const found = resolveTextAnchor(doc, { start: anchor.start.relative, end: anchor.end.relative, quote: anchor.quote, startParagraph: anchor.start.paragraphId, endParagraph: anchor.end.paragraphId });
    if (found)
        return found;
    if (anchor.start.paragraphId !== anchor.end.paragraphId && doc.has(anchor.start.paragraphId) && doc.has(anchor.end.paragraphId) && doc.indexOf(anchor.start.paragraphId) < doc.indexOf(anchor.end.paragraphId)) {
        const from = { paragraphId: anchor.start.paragraphId, offset: anchor.start.offset }, to = { paragraphId: anchor.end.paragraphId, offset: anchor.end.offset };
        if (from.offset <= plainText(doc.paragraph(from.paragraphId).runs).length && to.offset <= plainText(doc.paragraph(to.paragraphId).runs).length && quote(doc, from, to) === anchor.quote)
            return { from, to };
    }
    return null;
}
type PrintedRange = (from: TextPosition, to: TextPosition) => string | null;
/** Gives the Final Draft Range of a stretch of text. It indexes the paragraphs once, so their text must not change. */
function printedRanges(script: Script): PrintedRange {
    let positions: Map<string, number> | undefined;
    const byId = new Map<string, Paragraph>();
    const at = ({ paragraphId, offset }: TextPosition) => {
        if (!positions) {
            positions = fdxPositions(script.paragraphs);
            for (const paragraph of script.paragraphs) if (!byId.has(paragraph.id)) byId.set(paragraph.id, paragraph);
        }
        const start = positions.get(paragraphId), paragraph = byId.get(paragraphId);
        return start === undefined || !paragraph ? null : start + fdxOffset(paragraph, offset);
    };
    return (from, to) => {
        const start = at(from), end = at(to);
        return start !== null && end !== null && start <= end ? `${start},${end}` : null;
    };
}
export function scriptNotes(doc: ScreenplayDoc): ScriptNoteInfo[] {
    const script = rawScript(doc), foundNotes = findNotes(script), printedRange = printedRanges(script), anchors = effectiveAnchors(doc, script, foundNotes, printedRange);
    const result: ScriptNoteInfo[] = foundNotes.map((found) => {
        const anchor = anchors?.[found.key], target = anchor?.signature === found.signature ? resolved(doc, anchor) : null;
        const currentRange = target && printedRange(target.from, target.to);
        // If an unobserved writer changed an indistinguishable note's Range, do not reuse another note's anchor.
        const compatible = anchor && (attr(found.node, "Range") === anchor.rawRange || attr(found.node, "Range") === currentRange);
        const state = attr(found.node, ORPHAN_NOTE_ATTR) ? "orphan" : !anchor || !compatible ? "unmapped" : target && (found.scope !== "document" || currentRange) ? "anchored" : "orphan";
        const paragraphs = found.node.children.filter((n): n is XmlNode => typeof n !== "string" && n.name === "Paragraph");
        return { key: found.key, scope: found.scope, node: structuredClone(found.node), text: paragraphs.length ? paragraphs.map(textOf).join("\n") : textOf(found.node),
            author: authorOf(found.node), title: attr(found.node, "Name") ?? "", color: attr(found.node, "Color") ?? "", state,
            ...(state === "anchored" && target ? target : {}) };
    });
    // Paragraph-scoped notes must survive deletion of the paragraph that carried their XML.
    // Keep their captured contents as explicit detached notes until the writer reattaches/removes them.
    const keys = new Set(foundNotes.map((n) => n.key));
    for (const [key, anchor] of Object.entries(anchors)) {
        if (keys.has(key) || !detached(doc, anchor))
            continue;
        const node = structuredClone(anchor.originalNode), paragraphs = node.children.filter((n): n is XmlNode => typeof n !== "string" && n.name === "Paragraph");
        result.push({ key, scope: anchor.scope, node, text: paragraphs.length ? paragraphs.map(textOf).join("\n") : textOf(node), author: authorOf(node), title: attr(node, "Name") ?? "", color: attr(node, "Color") ?? "", state: "orphan" });
    }
    return result;
}
/** Pure export projection: the Y.Doc and original XML never change just because a preview is opened. */
export function projectScriptNotes(doc: ScreenplayDoc, script: Script): Script {
    return project(doc, script, () => true);
}
/** projectScriptNotes, writing the current Range only into the notes `ranges` accepts. */
function project(doc: ScreenplayDoc, script: Script, ranges: (key: string) => boolean): Script {
    if (!hasScriptNoteAnchors(doc))
        return script;
    const notes = scriptNotes(doc);
    if (!notes.length)
        return script;
    const byKey = new Map(notes.map((n) => [n.key, n])), printedRange = printedRanges(script);
    for (const found of findNotes(script)) {
        const info = byKey.get(found.key);
        if (!info || info.state === "unmapped")
            continue;
        if (info.state === "orphan") {
            found.node.attrs = found.node.attrs.filter(([k]) => k !== ORPHAN_NOTE_ATTR);
            found.node.attrs.push([ORPHAN_NOTE_ATTR, "Yes"]);
        }
        else if (found.scope === "document" && info.from && info.to && ranges(found.key)) {
            const range = printedRange(info.from, info.to);
            if (range)
                found.node.attrs = found.node.attrs.map(([k, v]) => [k, k === "Range" ? range : v]);
        }
    }
    const present = new Set(findNotes(script).map((n) => n.key));
    for (const info of notes)
        if (!present.has(info.key) && info.state === "orphan") {
            const node = structuredClone(info.node);
            node.attrs = node.attrs.filter(([k]) => k !== ORPHAN_NOTE_ATTR && k !== "InklotDetachedKey");
            node.attrs.push([ORPHAN_NOTE_ATTR, "Yes"], ["InklotDetachedKey", info.key]);
            (script.fdx ??= structuredClone(DEFAULT_EXTRAS)).after.push({ name: "ScriptNotes", attrs: [], children: [node] });
        }
    return script;
}
export interface NoteEdit {
    text: string;
    author: string;
    color: string;
}
const authorOf = (node: XmlNode) => attr(node, "WriterName") || attr(node, "Author") || "";
function editNode(node: XmlNode, edit: NoteEdit, previousText: string): void {
    if (edit.text.length > 20000 || edit.author.length > 160 || !/^(?:#[0-9a-fA-F]{6}|#[0-9a-fA-F]{12}|)$/.test(edit.color))
        throw new Error("Invalid note text, author or color.");
    const set = (key: string, value: string) => {
        const at = node.attrs.findIndex(([k]) => k === key);
        if (at >= 0)
            node.attrs[at] = [key, value];
        else if (value)
            node.attrs.push([key, value]);
    };
    // Final Draft keeps the author in WriterName and only twelve-digit colors; it drops Author and blackens #rrggbb.
    node.attrs = node.attrs.filter(([k]) => k !== "Author");
    set("WriterName", edit.author);
    set("Color", edit.color.length === 7 ? "#" + [1, 3, 5].map((i) => edit.color.slice(i, i + 2).repeat(2)).join("") : edit.color);
    if (edit.text !== previousText) {
        // Editing the plain body explicitly replaces its paragraph text. Unknown non-paragraph data stays intact.
        const others = node.children.filter((n) => typeof n !== "string" && n.name !== "Paragraph" && n.name !== "Text");
        node.children = [...edit.text.split("\n").map((text): XmlNode => ({ name: "Paragraph", attrs: [], children: [{ name: "Text", attrs: [], children: [text] }] })), ...others];
    }
}
/** Caller supplies its session/version guard and wraps this in a local undo transaction. */
export function changeScriptNote(doc: ScreenplayDoc, key: string | null, edit: NoteEdit | null, attach?: {
    from: TextPosition;
    to: TextPosition;
}): void {
    // The stored extras with only the notes projected: toScript() would also copy locked pages, revisions and tags,
    // which live in their own meta keys, into "fdx" and bring them back after they are undone or removed. Only the
    // edited note's Range is brought up to date: every other note keeps the Range its anchor was made with, so its
    // anchor still fits after a co-writer's split or an Undo moves the text again.
    const source = project(doc, rawScript(doc), (k) => k === key), infos = scriptNotes(doc), selected = key ? infos.find((n) => n.key === key) : undefined;
    if (key && !selected)
        throw new Error("This ScriptNote changed. Reopen it.");
    if (key && selected?.state === "orphan" && !attach && edit)
        throw new Error("Reattach this note before saving its changes, or remove it.");
    const before = new Map(findNotes(source).map((n) => [n.node, n.key]));
    const found = key ? findNotes(source).find((n) => n.key === key) : undefined;
    if (key && !found)
        throw new Error("This ScriptNote is no longer available.");
    let node: XmlNode | undefined;
    if (!edit) {
        if (!found)
            return;
        found.parent.splice(found.index, 1);
    }
    else {
        if (found)
            node = found.node;
        else {
            if (!attach)
                throw new Error("Select a source location for the new note.");
            node = { name: "ScriptNote", attrs: [["Id", crypto.randomUUID()]], children: [] };
            addNote(source, node);
        }
        editNode(node, edit, selected?.text ?? "");
        if (attach) {
            if (!doc.has(attach.from.paragraphId) || !doc.has(attach.to.paragraphId))
                throw new Error("The selected source was removed.");
            for (const point of [attach.from, attach.to])
                if (point.offset < 0 || point.offset > plainText(doc.paragraph(point.paragraphId).runs).length)
                    throw new Error("Invalid note range.");
            const range = printedRanges(source)(attach.from, attach.to);
            if (!range)
                throw new Error("A ScriptNote must target printable screenplay text in forward order.");
            if (found && found.scope !== "document") {
                // Legacy notes stay paragraph-bound. A cross-paragraph attachment uses a new global representation.
                found.parent.splice(found.index, 1);
                const group: XmlNode = { name: "ScriptNotes", attrs: [], children: [node] };
                (source.fdx ??= structuredClone(DEFAULT_EXTRAS)).after.push(group);
            }
            node.attrs = node.attrs.filter(([k]) => k !== "Range" && k !== ORPHAN_NOTE_ATTR && k !== "InklotDetachedKey");
            node.attrs.push(["Range", range]);
        }
    }
    const after = findNotes(source), renamed = new Map<string, string>();
    for (const n of after) {
        const previous = before.get(n.node);
        if (n.node !== node && previous !== undefined && previous !== n.key)
            renamed.set(n.key, previous);
    }
    // At once, or repairScriptNotes sees the one without the other.
    doc.ydoc.transact(() => {
        // Preserve orphan records while another note is edited: their marker prevents recapturing a stale Range.
        if (source.fdx)
            doc.meta.set("fdx", source.fdx);
        for (const p of source.paragraphs)
            if (JSON.stringify(p.fdx) !== JSON.stringify(doc.paragraph(p.id).fdx))
                doc.setField(p.id, "fdx", p.fdx);
        recaptureEdited(doc, node && after.find((n) => n.node === node)?.key, renamed);
    });
}
