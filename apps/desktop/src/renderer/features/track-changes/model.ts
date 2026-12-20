// One record per proposed edit. The draft always contains the new wording. Only the review record holds
// deleted text, including formatting and any paragraph breaks needed to put it back.
import {
  asParagraph, asRun, cutRuns, isOmitted, newId, OMITTED, plainText, type BodyFragment, type Paragraph, type ScreenplayDoc,
} from "@screenplay/engine";
import { equalFlat } from "lib0/array";
import * as Y from "yjs";

import { LOCAL_ORIGIN, type DocumentSession } from "../../core/session.ts";
import { records, resolveAnchor, swapAlternative, SWAPPED_ALTERNATIVE, type ProjectRecord } from "../rewrite/records.ts";

export const TRACKING = "trackChanges.enabled";
export const CHANGE = "trackChanges.edit.";
const MOVED = "trackChanges.anchor.";
const REANCHOR = Symbol("track-changes-reanchor");

type Source = [client: number, clock: number, length: number];

interface Edit {
  id: string;
  revision: string;
  author: string;
  sessionId: string;
  time: number;
  added: string;
  removed: BodyFragment;
  /** Original character IDs distinguish concurrent replacements from edits to adjacent words. */
  sources?: Source[];
  conflict?: boolean;
  /** IDs of the actual paragraph breaks in added (a soft return has no ID). */
  breaks: string[];
  start: number[];
  end: number[];
  left?: number[];
  right?: number[];
  paragraphId: string;
  swapId?: string;
}

interface Range { from: number; to: number }
export interface Change extends Edit { range?: Range }

export const tracking = (doc: ScreenplayDoc) => doc.meta.get(TRACKING) === true;

export function setTracking(session: DocumentSession, enabled: boolean): void {
  session.undo.stopCapturing();
  session.edit(() => {
    if (enabled) session.doc.meta.set(TRACKING, true);
    else session.doc.meta.delete(TRACKING);
  });
  session.undo.stopCapturing();
}

export function fragmentText(fragment: BodyFragment): string {
  return plainText(fragment.runs) + fragment.paragraphs.map(p => "\n" + plainText(p.runs)).join("");
}

/** Body offsets count the break at the start of each paragraph. Keep the original IDs and rich runs. */
function fragment(paragraphs: readonly Paragraph[], from: number, to: number): BodyFragment {
  const result: BodyFragment = { runs: [], paragraphs: [] };
  if (from === to) return result;
  let at = 0;
  for (const p of paragraphs) {
    if (at >= to) break;
    const end = at + 1 + plainText(p.runs).length;
    if (from < end) {
      const runs = cutRuns(p.runs, Math.max(0, from - at - 1), to - at - 1);
      if (at >= from) result.paragraphs.push({ ...p, runs });
      else result.runs = runs;
    }
    at = end;
  }
  return result;
}

function append(target: BodyFragment, part: BodyFragment): void {
  const runs = target.paragraphs.at(-1)?.runs ?? target.runs;
  for (const run of part.runs) runs.push(run);
  for (const p of part.paragraphs) target.paragraphs.push({ ...p, runs: [...p.runs] });
}

const bytes = (value: unknown): value is number[] => Array.isArray(value) && value.length <= 1000 &&
  value.every(n => Number.isInteger(n) && n >= 0 && n < 256);

// Metadata also arrives from co-writers. Never replay arbitrary Yjs operations from a shared value.
function readEdit(key: string, value: unknown): Edit | undefined {
  const e = value as Edit | null;
  if (!e || typeof e !== "object" || typeof e.id !== "string" || key !== CHANGE + e.id || typeof e.revision !== "string" ||
    typeof e.author !== "string" || typeof e.sessionId !== "string" || typeof e.paragraphId !== "string" ||
    typeof e.added !== "string" || (e.swapId !== undefined && typeof e.swapId !== "string") ||
    (e.sources !== undefined && (!Array.isArray(e.sources) || !e.sources.every(s =>
      Array.isArray(s) && s.length === 3 && s.every(Number.isSafeInteger)))) ||
    !Number.isFinite(e.time) || !bytes(e.start) || !bytes(e.end) ||
    !Array.isArray(e.breaks) || !e.breaks.every(id => typeof id === "string") ||
    !Array.isArray(e.removed?.runs) || !Array.isArray(e.removed.paragraphs)) return;
  const runs = e.removed.runs.map(asRun).filter(r => !!r);
  const paragraphs = e.removed.paragraphs.map(asParagraph).filter(p => !!p);
  if (runs.length !== e.removed.runs.length || paragraphs.length !== e.removed.paragraphs.length) return;
  return { ...e, removed: { runs, paragraphs } };
}

function anchor(doc: ScreenplayDoc, index: number, assoc: number): number[] {
  return Array.from(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(doc.body, index, assoc)));
}

function position(doc: ScreenplayDoc, key: number[]): number | undefined {
  try {
    const at = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(Uint8Array.from(key)), doc.ydoc);
    if (at?.type === doc.body) return at.index;
  } catch { /* A damaged anchor is never a reason to replace other text. */ }
}

function attached(doc: ScreenplayDoc, key: number[]): boolean {
  try {
    const item = Y.decodeRelativePosition(Uint8Array.from(key)).item;
    if (!item) return false;
    // The two sides of a live character differ by one, even when Undo gave it a new ID.
    const before = Y.createAbsolutePositionFromRelativePosition(new Y.RelativePosition(null, null, item, 0), doc.ydoc);
    const after = Y.createAbsolutePositionFromRelativePosition(new Y.RelativePosition(null, null, item, -1), doc.ydoc);
    return before?.type === doc.body && after?.index === before.index + 1;
  } catch { return false; }
}

function locate(doc: ScreenplayDoc, e: Edit, body: string): Range | undefined {
  if (e.conflict) return;
  let from = position(doc, e.start), to = position(doc, e.end);
  // Rejecting a co-writer's replacement puts the earlier proposal back with new character IDs.
  // The original neighbours must still enclose exactly that proposal. Never search for a similar line.
  if (e.added && (from === undefined || to === undefined || to - from !== e.added.length) &&
    bytes(e.left) && bytes(e.right) && (attached(doc, e.left) || attached(doc, e.right))) {
    from = position(doc, e.left);
    to = position(doc, e.right);
  }
  if (from === undefined || to === undefined || to < from) return;
  if (!e.added && from < to) {
    // A locked scene leaves its own placeholder between the gap's anchors. Reject replaces just
    // those placeholders. Any other writing in the gap still prevents a destructive rejection.
    const gap = fragment(doc.paragraphs(), from, to);
    if (gap.runs.length || !gap.paragraphs.length || !gap.paragraphs.every(p =>
      isOmitted(p) && plainText(p.runs) === OMITTED && e.removed.paragraphs.some(old =>
        old.type === "sceneHeading" && old.sceneNumber === p.sceneNumber && (old.sceneId ?? old.id) === p.sceneId))) return;
  } else if (to - from !== e.added.length || body.slice(from, to) !== e.added) return;
  // A split or a join can take the gap into another paragraph, still between the very same letters.
  if (!e.added && (doc.positionAt(from)?.paragraphId ?? "") !== e.paragraphId &&
    !attached(doc, e.start) && !attached(doc, e.end)) return;
  if (e.added.includes("\n")) {
    const actual = fragment(doc.paragraphs(), from, to).paragraphs;
    if (actual.length !== e.breaks.length || actual.some((p, i) => p.id !== e.breaks[i])) return;
  } else if (e.breaks.length) return;
  // Restoring a paragraph another writer has already put back would duplicate it.
  if (e.removed.paragraphs.some(p => doc.has(p.id) && !e.breaks.includes(p.id))) return;
  return { from, to };
}

export function changes(doc: ScreenplayDoc, writer?: { sessionId: string; author: string }): Change[] {
  const list: Change[] = [];
  let body: string | undefined;
  for (const [key, value] of doc.meta) {
    if (!key.startsWith(CHANGE)) continue;
    if (writer) {
      const entry = value as Partial<Edit> | null;
      if (entry?.sessionId !== writer.sessionId || entry.author !== writer.author || entry.swapId) continue;
    }
    const edit = readEdit(key, value);
    if (!edit) continue;
    const moved = doc.meta.get(MOVED + edit.id) as Partial<Edit> | undefined;
    if (moved?.revision === edit.revision && bytes(moved.start) && bytes(moved.end)) {
      edit.start = moved.start;
      edit.end = moved.end;
    }
    list.push({ ...edit, range: locate(doc, edit, body ??= doc.body.toString()) });
  }
  // A deletion at the start of another edit precedes it. Rejecting the edits walks this order backwards.
  return list.sort((a, b) => (a.range?.from ?? Infinity) - (b.range?.from ?? Infinity) ||
    (a.range?.to ?? Infinity) - (b.range?.to ?? Infinity) || a.time - b.time);
}

// Yjs restores words with new character IDs. Only the replica doing Undo knows their old IDs. Publish
// those positions separately so a save or sync keeps them, without overwriting the entry Redo depends on.
function reanchor(doc: ScreenplayDoc): void {
  const updates: [string, { revision: string; start: number[]; end: number[] }][] = [];
  for (const { id, revision, range, start, end, added } of changes(doc)) {
    if (!range) continue;
    const next = { revision, start: anchor(doc, range.from, added ? 1 : -1), end: anchor(doc, range.to, added ? -1 : 1) };
    if (!equalFlat(start, next.start) || !equalFlat(end, next.end)) updates.push([MOVED + id, next]);
  }
  if (updates.length) doc.ydoc.transact(() => { for (const [key, value] of updates) doc.meta.set(key, value); }, REANCHOR);
}

interface Splice extends Range { added: string; at: number; sources: Source[] }

/** A replacement may arrive in either order and as several styled inserts. Retains separate independent edits. */
function splices(event: Y.YTextEvent): Splice[] {
  let from = 0, at = 0;
  const list: Splice[] = [];
  let edit: Splice | undefined;
  for (const op of event.delta) {
    if (op.retain) {
      from += op.retain;
      at += op.retain;
      edit = undefined;
      continue;
    }
    if (!edit) list.push(edit = { from, to: from, at, added: "", sources: [] });
    if (op.delete) edit.to = from += op.delete;
    if (typeof op.insert === "string") {
      edit.added += op.insert;
      at += op.insert.length;
    }
  }
  // Yjs still has the deleted items in reading order until observers finish. Match them to
  // the deletions in this event, excluding text both created and deleted during the edit.
  const cuts = list.filter(e => e.to > e.from);
  let index = 0, count = 0;
  for (let item = event.target._start; item && index < cuts.length; item = item.right) {
    if (!item.deleted || !item.countable || !event.deletes(item) || event.adds(item)) continue;
    const cut = cuts[index]!;
    cut.sources.push([item.id.client, item.id.clock, item.length]);
    count += item.length;
    if (count === cut.to - cut.from) { index++; count = 0; }
  }
  return list;
}

type Located = Change & { range: Range };
interface Before { paragraphs: readonly Paragraph[]; author: string; own: Located[] }

/** Selection, Backspace and Delete can remove the same letters in different orders and sizes.
 * Count only original letters, excluding corrections to the writer's own proposed text. */
function originalSources(edit: Splice, previous: Located[] = []): Source[] {
  const spans = previous.flatMap(c => c.sources ?? []);
  let at = edit.from;
  for (const [client, clock, length] of edit.sources) {
    const end = at + length;
    let start = at;
    for (const { range } of previous) {
      if (range.from >= end) break;
      if (range.to <= start) continue;
      if (start < range.from) spans.push([client, clock + start - at, range.from - start]);
      start = range.to;
    }
    if (start < end) spans.push([client, clock + start - at, end - start]);
    at = end;
  }
  const result: Source[] = [];
  for (const [client, clock, length] of spans.sort(([a, i], [b, j]) => a - b || i - j)) {
    const last = result.at(-1);
    if (last && last[0] === client && last[1] + last[2] === clock) last[2] += length;
    else result.push([client, clock, length]);
  }
  return result;
}

/** Keep a typing run together. Correcting an earlier insertion by this writer updates its proposal too. */
function combine(before: Before, edit: Splice, time: number) {
  const previous = before.own.filter(c => {
    const { from, to } = c.range;
    // Typing or replacing a selection at an earlier deletion's gap completes that replacement.
    if (from === to && edit.from <= from && from <= edit.to) return true;
    if (edit.from < to && edit.to > from) return true;
    const adjacent = edit.from === to || edit.to === from;
    // Don't copy an entire pasted scene into Undo and sync again for every subsequent keystroke.
    return adjacent && c.added.length < 512 && time - c.time < 2500 && !edit.added.includes("\n") &&
      (edit.from === edit.to || !c.added && !edit.added);
  });
  if (!previous.length) return;
  const from = Math.min(edit.from, previous[0]!.range.from), to = Math.max(edit.to, previous.at(-1)!.range.to);
  const removed: BodyFragment = { runs: [], paragraphs: [] };
  let cursor = from;
  for (const c of previous) {
    if (c.range.from < cursor) return;
    append(removed, fragment(before.paragraphs, cursor, c.range.from));
    append(removed, c.removed);
    cursor = c.range.to;
  }
  append(removed, fragment(before.paragraphs, cursor, to));
  return { previous, removed, start: from, end: to + edit.added.length - (edit.to - edit.from) };
}

const reviewing = new WeakSet<DocumentSession>();

/** Follow only this window's writing. Remote edits, production bookkeeping, review decisions and Undo
 * already carry their own metadata. The paragraphs in a snapshot stay immutable through the edit. */
export function watchChanges(session: DocumentSession, name: () => string): () => void {
  const doc = session.doc;
  const snapshots = new WeakMap<Y.Transaction, Before>();
  let recording = false;
  const beforeEdit = (tx: Y.Transaction) => {
    if (tx.origin !== LOCAL_ORIGIN || recording || !tracking(doc) || reviewing.has(session)) return;
    const author = name().trim() || "Writer";
    const own = changes(doc, { sessionId: session.id, author }).filter((c): c is Located => !!c.range);
    snapshots.set(tx, { author, paragraphs: doc.paragraphs(), own });
  };
  const observe = (event: Y.YTextEvent, tx: Y.Transaction) => {
    if (tx.origin === session.undo) return reanchor(doc);
    const before = snapshots.get(tx);
    if (!before || session.isFollowUp(tx)) return;
    const edits = splices(event);
    if (!edits.length) return;
    const swapId = tx.meta.get(SWAPPED_ALTERNATIVE);
    const time = Date.now(), body = doc.body.toString();
    recording = true;
    try { session.followEdit(() => {
      for (const edit of edits) {
        const merged = !swapId && edits.length === 1 ? combine(before, edit, time) : undefined;
        const start = merged?.start ?? edit.at, end = merged?.end ?? edit.at + edit.added.length;
        const added = body.slice(start, end);
        const removed = merged?.removed ?? fragment(before.paragraphs, edit.from, edit.to);
        const removedText = fragmentText(removed);
        const sources = removedText ? originalSources(edit, merged?.previous) : [];
        const breaks = added.includes("\n") ? fragment(doc.paragraphs(), start, end).paragraphs.map(p => p.id) : [];
        const id = merged?.previous[0]?.id ?? newId();
        for (const old of merged?.previous ?? []) {
          if (old.id !== id) doc.meta.delete(CHANGE + old.id);
          doc.meta.delete(MOVED + old.id);
        }
        if (removedText === added && !breaks.length && !removed.paragraphs.length) {
          doc.meta.delete(CHANGE + id);
          continue;
        }
        const proposed: Edit = {
          id, revision: newId(), sessionId: session.id, author: before.author, time, added, removed, breaks,
          ...(sources.length ? { sources } : {}),
          // For insertions both ends point inward. A deletion needs an intact gap between its neighbours.
          start: anchor(doc, start, added ? 1 : -1), end: anchor(doc, end, added ? -1 : 1),
          ...(added ? { left: anchor(doc, start, -1), right: anchor(doc, end, 1) } : {}),
          paragraphId: doc.positionAt(start)?.paragraphId ?? "",
          ...(swapId ? { swapId } : {}),
        };
        doc.meta.set(CHANGE + id, proposed);
      }
    }); } finally { recording = false; }
  };
  doc.ydoc.on("beforeTransaction", beforeEdit);
  doc.body.observe(observe);
  return () => {
    doc.ydoc.off("beforeTransaction", beforeEdit);
    doc.body.unobserve(observe);
  };
}

// Two writers can replace the same source while apart. After sync their insertions sit side by side.
// Only the last rejection should restore those words. Accepting either keeps the original removed.
function resolveSharedDeletions(doc: ScreenplayDoc, chosen: Change[], current: Map<string, Change>, decision: "accept" | "reject") {
  const updates = new Map<string, Edit | null>(chosen.map(item => [item.id, null]));
  if (decision === "accept") for (const item of chosen) current.delete(item.id);
  for (const item of chosen) {
    current.delete(item.id);
    const sources = item.sources;
    if (!sources?.length) continue;
    let restoreElsewhere = false;
    for (const other of current.values()) {
      if (!other.sources?.some(([client, at, n]) => sources.some(([id, start, len]) =>
        id === client && start < at + n && at < start + len))) continue;
      const same = !item.swapId && !other.swapId && JSON.stringify(sources) === JSON.stringify(other.sources) &&
        fragmentText(item.removed) === fragmentText(other.removed);
      if (decision === "reject") {
        // A deletion with no replacement can still be reviewed if this edit alone fills its gap.
        const opensGap = !other.added && !other.conflict && !other.removed.paragraphs.length && item.range &&
          position(doc, other.start) === item.range.from && position(doc, other.end) === item.range.to;
        if (!same || !other.range && !opensGap) {
          throw new Error("The passage changed in overlapping edits. Edit the wording you want, then accept the changes.");
        }
        restoreElsewhere = true;
      } else if (same && !other.added) {
        // Accepting this replacement also settles a proposal to delete those exact letters.
        current.delete(other.id);
        updates.set(other.id, null);
      } else {
        if (same) {
          other.removed = { runs: [], paragraphs: [] };
          delete other.sources;
        } else other.conflict = true;
        const { range, ...remaining } = other;
        updates.set(other.id, remaining);
      }
    }
    if (restoreElsewhere) item.removed = { runs: [], paragraphs: [] };
  }
  return updates;
}

/** Decide exactly the edits shown to the writer. Validate the whole batch before touching any text. */
export function decide(session: DocumentSession, selected: Change[], decision: "accept" | "reject"): void {
  const doc = session.doc;
  const current = new Map(changes(doc).map(c => [c.id, c]));
  const chosen = selected.map(item => {
    const now = current.get(item.id);
    if (!now || now.revision !== item.revision) throw new Error("The change was updated. Review it again.");
    return now;
  }).sort((a, b) => (b.range?.from ?? 0) - (a.range?.from ?? 0) || (b.range?.to ?? 0) - (a.range?.to ?? 0));
  const updates = resolveSharedDeletions(doc, chosen, current, decision);
  // Two identical deletions clear two review entries but only one restores text.
  const restore = decision === "reject" ? chosen.filter(c => c.added || c.removed.runs.length || c.removed.paragraphs.length) : [];
  const swaps = new Map<string, ProjectRecord>();
  if (restore.length) {
    let limit = doc.body.length;
    let lastGap: number | undefined;
    const restoredIds = new Set<string>();
    for (const item of restore) {
      if (!item.range || item.range.to > limit || item.range.from === lastGap ||
        item.removed.paragraphs.some(p => restoredIds.has(p.id))) {
        throw new Error("The passage changed again. Review the overlapping edits individually.");
      }
      for (const p of item.removed.paragraphs) restoredIds.add(p.id);
      // A swap exchanged two lines. Replacing just the active text would discard the other take.
      if (item.swapId) {
        const take = records(doc, "alternative", true).find(r => r.id === item.swapId);
        const at = doc.positionAt(item.range.from);
        if (!take || take.text !== fragmentText(item.removed) || !at || at.offset !== 0 ||
          resolveAnchor(doc, take.anchor)?.paragraphId !== at.paragraphId ||
          plainText(doc.paragraph(at.paragraphId).runs) !== item.added) {
          throw new Error("The alternative or its line changed. Review both versions before swapping them back.");
        }
        swaps.set(item.id, take);
      }
      lastGap = item.added ? undefined : item.range.from;
      limit = item.range.from;
    }
  }
  session.undo.stopCapturing();
  reviewing.add(session);
  try {
    session.edit(() => {
      for (const item of restore) {
        const swap = swaps.get(item.id);
        if (swap) swapAlternative(doc, swap);
        else doc.replaceFragment(item.range!.from, item.range!.to, item.removed);
      }
      for (const [id, edit] of updates) {
        if (edit) doc.meta.set(CHANGE + id, { ...edit, revision: newId() });
        else doc.meta.delete(CHANGE + id);
        doc.meta.delete(MOVED + id);
      }
    });
  } finally {
    reviewing.delete(session);
    session.undo.stopCapturing();
  }
}
