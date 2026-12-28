// Revision Mode and locked scene numbers, without touching the editor: the document's body is observed, and
// after every local edit (origin LOCAL_ORIGIN, the only undoable kind) the follow-up changes run in their own
// local transaction. That transaction always joins the edit's undo step (see DocumentSession.followEdit; the capture timeout
// alone would split them when a slow listener runs in between), so one Undo takes back the typing and its
// revision marks together.
//
// While Revision Mode is on, inserted text (typed, pasted, dictated, replaced) takes the current set's
// RevisionID, and a deletion leaves a deletion mark in the paragraph where the text was, unless new text took
// its place (that text carries the mark). Deletion marks already in the script follow their text on every local
// edit, Revision Mode or not: into the new paragraph when Return splits the text after them, into the paragraph
// before when Backspace joins the two, and with a moved scene. While scene numbers are locked, a numbered scene
// that an edit removes comes back as an OMITTED heading with its number, a scene that comes back takes its
// placeholder away again, and new scenes get A-numbers once their heading has text. Pages an FDX file locked
// inside a paragraph are anchored to their first characters on the first edit, as Lock Pages anchors its own.
// Remote edits, undo and redo are left alone: they carry their own marks. After undo and redo, locked pages
// anchored to text the undo brought back are moved onto it (reanchorPageLocks).
import {
  DELETION_NODE, OMITTED, addDeletionMark, addsBodyItem, anchorFdxLocks, currentRevisionSet, deletionMarks, fdxLocksNeedAnchors, hasSceneNumbers, isOmitted,
  keepOmittedScenes, markInserted, numberAddedScenes, omittedParagraphs, plainText, reanchorPageLocks, restoreOmittedScenes, revisedRanges, revisionState, sceneNumbersLocked,
  type Paragraph, type ScreenplayDoc,
} from "@screenplay/engine";
import * as Y from "yjs";

import { LOCAL_ORIGIN, type DocumentSession } from "../../core/session.ts";

const REVISION_ATTR = "fdx:RevisionID";
/** Origin of the meta write that moves a locked page's anchor after Undo: synced, and not undoable. */
const REANCHOR_ORIGIN = Symbol("reanchor-locks");

/** One change in a body event: text inserted, or characters deleted, at a body offset after the change. */
export interface BodyEdit {
  index: number;
  insert?: string;
  /** The inserted text already carries this RevisionID. */
  revision?: unknown;
  delete?: number;
}

/** The inserts and deletes of a body event, in order. Formatting changes are not edits. */
export function editsOf(delta: Y.YTextEvent["delta"]): BodyEdit[] {
  const edits: BodyEdit[] = [];
  let index = 0;
  for (const op of delta) {
    if (op.retain !== undefined) index += op.retain;
    else if (typeof op.insert === "string") {
      edits.push({ index, insert: op.insert, revision: op.attributes?.[REVISION_ATTR] });
      index += op.insert.length;
    } else if (op.insert !== undefined) index += 1;
    else if (op.delete !== undefined) edits.push({ index, delete: op.delete });
  }
  return edits;
}

/** Map the old text once for all cuts and page locks in a compound edit.
 * A lock follows its letter. A cut at an insertion stays before the new
 * letters, even when several styled runs arrive at the same position. */
function positionsAfter(delta: Y.YTextEvent["delta"]) {
  const spans: { before: number; after: number; mark: number; deleted: boolean }[] = [];
  let before = 0, after = 0, mark = 0;
  for (const op of delta) {
    if (op.insert !== undefined) {
      after += typeof op.insert === "string" ? op.insert.length : 1;
      continue;
    }
    if (!op.retain && !op.delete) continue;
    spans.push({ before, after, mark, deleted: op.delete !== undefined });
    before += op.retain ?? op.delete!;
    after += op.retain ?? 0;
    mark = after;
  }
  spans.push({ before, after, mark, deleted: false });
  return (index: number) => {
    let lo = 0, hi = spans.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (spans[mid]!.before <= index) lo = mid;
      else hi = mid;
    }
    const span = spans[lo]!;
    const text = span.after + (span.deleted ? 0 : index - span.before);
    return { text, deleted: span.deleted, mark: index === span.before ? span.mark : text };
  };
}

/** Where a body offset from before a change is after it. */
export function mapIndex(delta: Y.YTextEvent["delta"], index: number): number {
  return positionsAfter(delta)(index).text;
}

// Edits arrive in order of their final positions. A replacement can
// put the insertion just before or just after the deletion in the delta.
function cutsOutsideInsertions(edits: readonly BodyEdit[]): number[] {
  const cuts: number[] = [];
  let lastEnd = -1;
  for (const { index, insert, delete: removed } of edits) {
    if (insert !== undefined) {
      if (cuts.at(-1) === index) cuts.pop();
      lastEnd = index + insert.length;
    } else if (removed !== undefined && index > lastEnd && cuts.at(-1) !== index) cuts.push(index);
  }
  return cuts;
}

type Mark = { offset: number; setId: string };
const markKey = (mark: Mark) => `${mark.setId}@${mark.offset}`;

/**
 * The deletion marks an edit moved, as the new mark lists of the paragraphs it changed. Each mark goes where its
 * place in the text went: past typing or deleting before it, with the text after a split into the new paragraph,
 * with a paragraph joined onto the one before it (Backspace at its start) into that one; a mark in deleted text
 * closes up to where the text was, and two marks of a set that land together become one. A paragraph the edit
 * moved keeps its marks: a scene move deletes its paragraphs and inserts them again, marks and all.
 */
function followMarks(doc: ScreenplayDoc, before: readonly Paragraph[], position: ReturnType<typeof positionsAfter>, start: number): Map<string, Mark[]> {
  const after = doc.paragraphs();
  const placed = new Map<string, Mark[]>();
  // Paragraphs whose old marks were all placed again: their marks are what landed in them.
  const replaced = new Set<string>();
  for (const paragraph of before) {
    const length = paragraph.runs.reduce((n, run) => n + run.text.length, 0);
    const marks = deletionMarks(paragraph);
    const moved = marks.length > 0 && doc.has(paragraph.id) && position(start).deleted;
    // An edit that set the paragraph's marks itself (Clear Revision Marks) has put them where they belong.
    const own = marks.length > 0 && !moved && doc.has(paragraph.id)
      && deletionMarks(after[doc.indexOf(paragraph.id)]!).map(markKey).join() !== marks.map(markKey).join();
    if (marks.length && !moved && !own) {
      if (doc.has(paragraph.id)) replaced.add(paragraph.id);
      for (const mark of marks) {
        const at = doc.positionAt(position(start + 1 + Math.min(mark.offset, length)).mark);
        if (!at) continue;
        const list = placed.get(at.paragraphId) ?? [];
        list.push({ offset: at.offset, setId: mark.setId });
        placed.set(at.paragraphId, list);
      }
    }
    start += 1 + length;
  }
  const changes = new Map<string, Mark[]>();
  for (const id of new Set([...replaced, ...placed.keys()])) {
    if (!doc.has(id)) continue;
    const current = deletionMarks(after[doc.indexOf(id)]!);
    const next: Mark[] = [];
    const seen = new Set<string>();
    for (const mark of [...(replaced.has(id) ? [] : current), ...(placed.get(id) ?? [])]) {
      if (seen.has(markKey(mark))) continue;
      seen.add(markKey(mark));
      next.push(mark);
    }
    const same = next.length === current.length && next.every((mark, k) => markKey(mark) === markKey(current[k]!));
    if (!same) changes.set(id, next);
  }
  return changes;
}

/** A body offset on a paragraph boundary: what was deleted there were whole paragraphs, or their line breaks. */
function atBoundary(doc: ScreenplayDoc, index: number): boolean {
  const here = doc.positionAt(index), next = doc.positionAt(index + 1);
  return !here || !next || here.paragraphId !== next.paragraphId;
}

const text = (paragraph: Paragraph) => plainText(paragraph.runs).trim();

/** A lost number can only come from a heading the edit touched. */
function lostNumbers(before: readonly Paragraph[], headings: readonly Paragraph[], ignore: ReadonlySet<string>): boolean {
  if (!before.some((p) => p.type === "sceneHeading" && p.sceneNumber)) return false;
  const present = new Set(headings.map((p) => p.sceneNumber));
  return before.some((p) => p.type === "sceneHeading" && p.sceneNumber && !present.has(p.sceneNumber) && !ignore.has(p.sceneNumber));
}

function hasDeletionMarks(paragraphs: readonly Paragraph[]): boolean {
  return paragraphs.some((paragraph) => paragraph.fdx?.after?.some((node) => node.name === DELETION_NODE));
}

// A co-writer or an import can leave repeated marks or shorten a line past its last mark.
// The next structural edit puts those marks back in bounds. Check each unchanged line just once.
const checked = new WeakSet<Paragraph>();
function marksFit(paragraph: Paragraph): boolean {
  if (!paragraph.fdx?.after?.length || checked.has(paragraph)) return true;
  const marks = deletionMarks(paragraph);
  if (marks.length) {
    const length = paragraph.runs.reduce((n, run) => n + run.text.length, 0);
    if (marks.some(m => m.offset < 0 || m.offset > length) || new Set(marks.map(markKey)).size !== marks.length) return false;
  }
  checked.add(paragraph);
  return true;
}

/** An OMITTED placeholder whose number a live heading carries again. */
function returned(headings: readonly Paragraph[]): boolean {
  const omitted = new Set(headings.filter((p) => p.sceneNumber && isOmitted(p) && text(p).toUpperCase() === OMITTED).map((p) => p.sceneNumber));
  return omitted.size > 0 && headings.some((p) => p.sceneNumber && omitted.has(p.sceneNumber) && !isOmitted(p));
}

/**
 * Paragraphs back, word for word, from a scene omitted in this same set. The pages issued before the set have them as
 * they are, so they keep the marks they had. Restoring a scene omitted in an earlier set changes those pages, and so
 * can an older version of the scene from Draft History.
 */
function restoredInSet(doc: ScreenplayDoc, before: readonly Paragraph[], setId: string): Set<string> {
  return new Set(before.filter((p) => isOmitted(p) && !doc.has(p.id)
    && revisedRanges(p).some((range) => range.setId === setId && range.from === 0 && range.to >= OMITTED.length))
    .flatMap((p) => {
      const kept = omittedParagraphs(p);
      if (!kept.every(({ id }) => doc.has(id))) return [];
      return kept.filter((was) => {
        const now = doc.paragraph(was.id);
        return now.type === was.type && plainText(now.runs) === plainText(was.runs);
      }).map(({ id }) => id);
    }));
}

const TRACKING_META_KEYS = ["revisions", "sceneNumbersLocked", "pageLocks", "fdx"] as const;

/** Whether a transaction inserted a revision run attribute or deletion mark into `doc.body`. */
export function transactionAddsRevision(doc: ScreenplayDoc, transaction: Y.Transaction): boolean {
  return addsBodyItem(doc, transaction, ({ content }) => {
    if (!(content instanceof Y.ContentFormat)) return false;
    const { key, value } = content;
    if (key === REVISION_ATTR && typeof value === "string" && value !== "0") return true;
    if (key !== "fdx" || !value || typeof value !== "object" || !("after" in value) || !Array.isArray(value.after)) return false;
    return value.after.some((node) => node?.name === DELETION_NODE);
  });
}

/** Start following a session's edits. Returns a function that stops. */
export function trackSession(session: DocumentSession): () => void {
  const doc = session.doc;
  // The paragraphs as they were before the edit being observed, to find scenes it removed.
  let snapshot: readonly Paragraph[] = [];
  let active = false;
  // A-numbers given out while this document was open. A scene numbered and removed in the same sitting was never
  // on a printed page, so it leaves no OMITTED placeholder.
  const assigned = new Set<string>();
  const needsTracking = (): boolean =>
    revisionState(doc).tracking
    || sceneNumbersLocked(doc)
    || !!doc.meta.get("pageLocks")
    || fdxLocksNeedAnchors(doc)
    || hasDeletionMarks(doc.paragraphs());
  const sync = (): void => {
    const need = needsTracking();
    if (need === active) return;
    active = need;
    snapshot = need ? doc.paragraphs() : [];
  };
  const observer = (event: Y.YTextEvent, transaction: Y.Transaction) => {
    if (!active) {
      // Non-local body edits (remote sync, Undo) or rich pastes carrying revision metadata can wake an idle doc.
      if (transaction.origin !== LOCAL_ORIGIN || transactionAddsRevision(doc, transaction)) sync();
      return;
    }
    const before = snapshot;
    snapshot = doc.paragraphs();
    // Undo brings deleted text back as new characters; a locked page anchored to that text moves onto them, in
    // the shared meta, so co-writers read the same page start (Undo's link to the old text is this replica's own).
    // Not an edit of its own: undo leaves it alone, and the redo stack stays.
    if (transaction.origin === session.undo) {
      if (doc.meta.get("pageLocks")) doc.ydoc.transact(() => reanchorPageLocks(doc), REANCHOR_ORIGIN);
      return;
    }
    if (transaction.origin !== LOCAL_ORIGIN) return;
    if (session.isWholeDraft(transaction)) return sync();
    const state = revisionState(doc);
    const set = state.tracking ? currentRevisionSet(state) : undefined;
    const locked = sceneNumbersLocked(doc);
    // Pages an FDX file locked inside a paragraph get anchored to their text on the first edit.
    const followUp = session.isFollowUp(transaction);
    const anchorLocks = !followUp && fdxLocksNeedAnchors(doc);
    const sleepIfIdle = (paragraphs: readonly Paragraph[]): void => {
      if (!set && !locked && !anchorLocks && !doc.meta.get("pageLocks") && !hasDeletionMarks(paragraphs)) {
        active = false;
        snapshot = [];
      }
    };
    // The previous edit already followed the marks. Check for new text before looking for
    // cuts in the snapshot, which now includes the follow-up itself.
    if (followUp && (!set || !addsBodyItem(doc, transaction, item => item.countable))) {
      sleepIfIdle(snapshot);
      return;
    }
    // Nothing to follow (most scripts): skip the event's delta, which Yjs works out by walking the whole text.
    // For a split or join, follow marks from the old lines starting at the first new line's
    // break. Removing an empty line can take its ID away. Moves and compound edits use the full list.
    const patch = doc.lead() === 0 && (before.length === snapshot.length || before.every(marksFit))
      ? doc.changedRange(before, snapshot) : undefined;
    const affected = patch ? before.slice(patch.from, patch.to) : before;
    const hadMarks = hasDeletionMarks(affected);
    if (!set && !locked && !anchorLocks && !hadMarks) {
      sleepIfIdle(snapshot);
      return;
    }
    // Scene numbering compares headings in the two lists. Only marks and page anchors need the splices.
    const edits = set || anchorLocks || hadMarks ? editsOf(event.delta) : [];
    const restored = set ? restoredInSet(doc, affected, set.id) : undefined;
    const inserted = set ? edits.filter((edit) => edit.insert !== undefined && edit.revision !== set.id
      && !(restored?.size && restored.has(doc.positionAt(edit.index)?.paragraphId ?? ""))) : [];
    if (followUp) {
      if (inserted.length) session.followEdit(() => markAll(inserted));
      return;
    }
    // Deletion marks already in the script keep to their text.
    const position = anchorLocks || hadMarks ? positionsAfter(event.delta) : undefined;
    const marks = edits.length && hadMarks && position
      ? followMarks(doc, affected, position, patch ? doc.range(snapshot[patch.from]!.id).start - 1 : 0)
      : new Map<string, Mark[]>();
    // A returned or unnumbered heading can also come from an earlier co-writer's edit.
    const headings = locked ? doc.sceneHeadings() : undefined;
    const omitted = headings && lostNumbers(affected, headings, assigned);
    // Text that replaced the deleted text carries the mark; an OMITTED placeholder stands where whole scenes went.
    const deleted = !set ? [] : cutsOutsideInsertions(edits).filter(index => !omitted || !atBoundary(doc, index));
    const restore = headings && returned(headings);
    const unnumbered = headings && headings.some((p) => p.sceneNumber === undefined && text(p)) && hasSceneNumbers(headings);
    if (!marks.size && !inserted.length && !deleted.length && !omitted && !restore && !unnumbered && !anchorLocks) {
      sleepIfIdle(snapshot);
      return;
    }
    session.followEdit(() => {
      // First, while the body is as the edit left it.
      if (anchorLocks && position) anchorFdxLocks(doc, before, index => position(index).text, index => position(index).deleted);
      for (const [paragraphId, list] of marks) if (doc.has(paragraphId)) doc.setDeletionMarks(paragraphId, list);
      markAll(inserted);
      for (const index of deleted) {
        const at = doc.positionAt(index);
        if (at) addDeletionMark(doc, at.paragraphId, at.offset, set!.id);
      }
      if (omitted) keepOmittedScenes(doc, before, assigned);
      if (restore) restoreOmittedScenes(doc);
      if (unnumbered) {
        const waiting = doc.sceneHeadings().filter((p) => p.sceneNumber === undefined).map((p) => p.id);
        numberAddedScenes(doc);
        for (const id of waiting) {
          const number = doc.has(id) ? doc.paragraph(id).sceneNumber : undefined;
          if (number) assigned.add(number);
        }
      }
    });
    snapshot = doc.paragraphs();
    sleepIfIdle(snapshot);

    function markAll(list: readonly BodyEdit[]): void {
      for (const { index, insert } of list) markInserted(doc, index, insert!, set!.id);
    }
  };
  const onMeta = (event: Y.YMapEvent<unknown>): void => {
    if (TRACKING_META_KEYS.some((key) => event.keysChanged.has(key))) sync();
  };
  // Deep observers run after direct text observers. Let Track Changes anchor every splice before
  // inserting OMITTED headings, which shift the positions of later edits in the same transaction.
  const afterText = (events: Y.YEvent<Y.AbstractType<unknown>>[], transaction: Y.Transaction) => {
    for (const event of events) if (event instanceof Y.YTextEvent && event.target === doc.body) observer(event, transaction);
  };
  sync();
  doc.body.observeDeep(afterText);
  doc.meta.observe(onMeta);
  return () => {
    doc.body.unobserveDeep(afterText);
    doc.meta.unobserve(onMeta);
  };
}
