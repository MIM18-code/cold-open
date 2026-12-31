import { asParagraph, followUndoneScriptNotes, plainText, recordTextAnchorMoves, resolveTextAnchor, type Paragraph, type ScreenplayDoc, type TextPosition } from "@screenplay/engine";
import * as Y from "yjs";
import { simpleDiffString } from "lib0/diff";

import type { DocumentSession } from "../../core/session.ts";

export const RECORD_PREFIX = "workbench.record.";
export const SWAPPED_ALTERNATIVE = Symbol("swapped-alternative");
export const DRAFT_TEXT_PREFIX = "workbench.dialogueText.";
/**
 * Where a split puts a record's moved anchor: its own entry, `{ anchor, base }`, so moving the anchor never rewrites
 * the record a co-writer may be editing at the same moment. `base` is the digest of the record's own anchor when the
 * entry was written. While the record still has that anchor, the entry is the newer one; once anyone saves the record
 * with another anchor (an edit, a reattach, an older build), the record's own anchor is.
 */
export const RECORD_ANCHOR_PREFIX = "workbench.anchor.";
/**
 * Of two writers' changes to a record at the same moment, only one record is kept. So a change to one of FIELDS also
 * goes into an entry of its own, `{ value, id }`, and the record names the entries it was written with. One it doesn't
 * name is a change it lost, which keepFields puts into it.
 */
const RECORD_FIELD_PREFIX = "workbench.field.";
const FIELDS = ["title", "text", "resolved"] as const;
type Field = typeof FIELDS[number];
export type RecordKind = "note" | "bookmark" | "cut" | "alternative" | "beat";
export interface Anchor { paragraphId: string; from: number; to: number; quote: string; start: number[]; end: number[]; }
export interface ProjectRecord {
  id: string; revision: string; kind: RecordKind; title: string; text: string; created: string; updated: string;
  phoneReceipt?: string;
  dialogueDraft?: { paragraphId: string; base: string; textKey?: string };
  /** Position among the speech's takes, and the formatted wording from its last swap or FDX import. */
  take?: { slot: number; fdxId?: string; paragraph: Paragraph };
  anchor?: Anchor; author?: string; resolved?: boolean; parentId?: string; paragraphs?: Paragraph[];
  /** On a beat: the Brainstorm note it was made from. */
  noteId?: string;
  /** The IDs of its entries under RECORD_FIELD_PREFIX. */
  fields?: { [field in Field]?: string };
}
const kinds = new Set<RecordKind>(["note", "bookmark", "cut", "alternative", "beat"]);
const isAnchor = (value: unknown): value is Anchor => {
  const a = value as Partial<Anchor> | null;
  return !!a && typeof a === "object" && typeof a.paragraphId === "string" && Number.isSafeInteger(a.from) && Number.isSafeInteger(a.to)
    && typeof a.quote === "string" && [a.start, a.end].every((bytes) => Array.isArray(bytes) && bytes.length <= 1000 && bytes.every((b) => Number.isInteger(b) && b >= 0 && b <= 255));
};
const anchorDigest = (anchor: Anchor | undefined) => textDigest(JSON.stringify(anchor ?? null));
/** The record's anchor as it stands: a split's entry while the record still has the anchor the split moved. */
function currentAnchor(doc: ScreenplayDoc, record: ProjectRecord): Anchor | undefined {
  const entry = doc.meta.get(RECORD_ANCHOR_PREFIX + record.id) as { anchor?: unknown; base?: unknown } | undefined;
  return entry && isAnchor(entry.anchor) && entry.base === anchorDigest(record.anchor) ? entry.anchor : record.anchor;
}
const fieldKey = (id: string, field: Field | "deleted") => `${RECORD_FIELD_PREFIX}${id}.${field}`;
function keepFields(doc: ScreenplayDoc, id: string): void {
  const record = doc.meta.get(RECORD_PREFIX + id) as ProjectRecord | undefined, deleted = doc.meta.get(fieldKey(id, "deleted"));
  if (!record || typeof record !== "object") return;
  if (typeof deleted === "string" && deleted.startsWith(record.revision)) return void doc.meta.delete(RECORD_PREFIX + id);
  const next = { ...record, fields: { ...record.fields } };
  for (const field of FIELDS) {
    const entry = doc.meta.get(fieldKey(id, field)) as { value?: unknown; id?: unknown } | undefined;
    if (typeof entry?.id !== "string" || entry.id === next.fields[field] || typeof entry.value !== (field === "resolved" ? "boolean" : "string")) continue;
    // Every writer's app does this, so all of them have to come to the same revision.
    Object.assign(next, { [field]: entry.value, revision: `${next.revision}:${entry.id}` });
    next.fields[field] = entry.id;
  }
  if (next.revision !== record.revision) doc.meta.set(RECORD_PREFIX + id, next);
}
function recordText(doc: ScreenplayDoc, stored: ProjectRecord): ProjectRecord {
  if (!stored || typeof stored !== "object") return stored;
  const anchor = typeof stored.id === "string" ? currentAnchor(doc, stored) : stored.anchor;
  const record = anchor === stored.anchor ? stored : { ...stored, anchor };
  const key = record?.dialogueDraft?.textKey;
  const text = key ? doc.meta.get(DRAFT_TEXT_PREFIX + key) : undefined;
  // Snapshot restoration may have copied meta.toJSON(), which flattens Y.Text to a string.
  if (!(text instanceof Y.Text || typeof text === "string")) return record;
  const value = text.toString();
  // A draft's text changes without its record changing (typing, Undo, a co-writer), so the revision an edit form
  // checks includes the text: a form opened before any such change refuses to save over it.
  return { ...record, text: value, revision: `${record.revision}:${textDigest(value)}` };
}

// FNV-1a, enough to tell two versions of a draft apart; not a security boundary.
function textDigest(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(36) + value.length.toString(36);
}

/** Keep unchanged characters so disconnected writers retain each other's insertions. */
export function editDraftText(text: Y.Text, next: string): void {
  if (next.length > 20000) throw new Error("This item is too long. Shorten it to 20,000 characters or fewer.");
  const diff = simpleDiffString(text.toString(), next);
  if (diff.remove) text.delete(diff.index, diff.remove);
  if (diff.insert) text.insert(diff.index, diff.insert);
}

export function records(doc: ScreenplayDoc, kind?: RecordKind, includeUnchangedDrafts = false): ProjectRecord[] {
  return [...doc.meta.entries()].filter(([key]) => key.startsWith(RECORD_PREFIX))
    .map(([, value]) => recordText(doc, value as ProjectRecord))
    .filter(r => r && typeof r.id === "string" && typeof r.revision === "string" && kinds.has(r.kind)
      && typeof r.text === "string" && typeof r.title === "string" && typeof r.updated === "string"
      && typeof r.created === "string" && (!kind || r.kind === kind)
      && (includeUnchangedDrafts || !r.dialogueDraft || r.text !== r.dialogueDraft.base))
    .sort((a, b) => b.updated.localeCompare(a.updated));
}
function checkRecord(record: ProjectRecord): void {
  if (!record || !/^[a-zA-Z0-9_-]{12,80}$/.test(record.id) || !kinds.has(record.kind)
    || record.title.length > 160 || record.text.length > 20000 || JSON.stringify(record).length > 500_000) {
    throw new Error("This item is too large or couldn't be saved. Shorten it and try again.");
  }
}
export function deleteRecord(doc: ScreenplayDoc, id: string): void {
  const { revision } = doc.meta.get(RECORD_PREFIX + id) as ProjectRecord;
  // Another writer's app can be writing what keepFields wrote here. That one has to go too, but not a change of theirs.
  if (revision.includes(":")) doc.meta.set(fieldKey(id, "deleted"), revision);
  for (const key of [RECORD_PREFIX + id, RECORD_ANCHOR_PREFIX + id, ...FIELDS.map((field) => fieldKey(id, field))]) doc.meta.delete(key);
}
export function putRecord(doc: ScreenplayDoc, record: ProjectRecord, expectedRevision?: string): void {
  checkRecord(record);
  const current = doc.meta.get(RECORD_PREFIX + record.id) as ProjectRecord | undefined;
  if (expectedRevision !== undefined && (current && recordText(doc, current))?.revision !== expectedRevision) {
    throw new Error("This item changed in another window. Reopen it before applying your edits.");
  }
  if (!current && records(doc, undefined, true).length >= 400) {
    throw new Error("This script already has 400 notes, bookmarks, cuts, beats and alternate lines. Delete some first.");
  }
  if (record.dialogueDraft?.textKey) {
    const key = DRAFT_TEXT_PREFIX + record.dialogueDraft.textKey;
    const existing = doc.meta.get(key);
    const text = existing instanceof Y.Text ? existing : new Y.Text();
    if (text !== existing) doc.meta.set(key, text);
    editDraftText(text, record.text);
  }
  const next: ProjectRecord = structuredClone({
    ...record, text: record.dialogueDraft?.textKey ? "" : record.text,
    anchor: newerAnchor(doc, current && currentAnchor(doc, current), record.anchor),
    revision: crypto.randomUUID(), updated: new Date().toISOString(),
  });
  for (const field of FIELDS) {
    const key = fieldKey(record.id, field);
    if (current && next[field] !== current[field]) doc.meta.set(key, { value: next[field] ?? false, id: crypto.randomUUID() });
    const entry = doc.meta.get(key) as { id: string } | undefined;
    if (entry) next.fields = { ...next.fields, [field]: entry.id };
  }
  doc.meta.set(RECORD_PREFIX + record.id, next);
  doc.meta.delete(RECORD_ANCHOR_PREFIX + record.id);
}
/**
 * A split moves a note's anchor without changing the note, so an edit form opened before it still holds the old
 * anchor. When that copy points at the same words as the stored one, or at nothing, it is out of date: keep the
 * stored anchor. An anchor on other words is a deliberate reattachment.
 * Keeping the stored anchor also writes a split's move into the record itself. This build doesn't need that, since
 * it resolves by relative position first, but builds before the anchor entry read only the record's own anchor and
 * would otherwise show every moved note as lost.
 */
function newerAnchor(doc: ScreenplayDoc, stored: Anchor | undefined, incoming: Anchor | undefined): Anchor | undefined {
  if (!stored || !incoming || JSON.stringify(stored) === JSON.stringify(incoming)) return incoming;
  const mine = resolveAnchor(doc, incoming), theirs = resolveAnchor(doc, stored);
  if (!theirs) return incoming;
  return !mine || (mine.paragraphId === theirs.paragraphId && mine.from === theirs.from && mine.to === theirs.to) ? stored : incoming;
}
export function createRecord(kind: RecordKind, title: string, text: string, extra: Partial<ProjectRecord> = {}): ProjectRecord {
  const now = new Date().toISOString();
  return { ...extra, id: crypto.randomUUID(), revision: crypto.randomUUID(), kind, title: title.slice(0,160), text, created: now, updated: now };
}
export function anchorAt(doc: ScreenplayDoc, from: TextPosition, to = from): Anchor {
  const p = doc.paragraph(from.paragraphId), text = plainText(p.runs);
  const a = Math.max(0, Math.min(from.offset, text.length));
  const b = to.paragraphId === p.id ? Math.max(a, Math.min(to.offset, text.length)) : text.length;
  // At the end of a line that is the character before it: the one after it is the next line's and can move away with that.
  const side = a && a === text.length ? -1 : 1;
  return { paragraphId: p.id, from: a, to: b, quote: text.slice(a,b),
    start: Array.from(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(doc.body, doc.bodyIndex({ paragraphId:p.id, offset:a }), side))),
    // Both ends of a zero-width anchor follow the same character, so they cannot drift apart into different
    // paragraphs when text is inserted or a paragraph splits there.
    end: Array.from(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(doc.body, doc.bodyIndex({ paragraphId:p.id, offset:b }), a === b ? side : -1))) };
}
/** Where an anchor is now: the engine's shared resolver (the relative positions wherever they are, then the stored
 * paragraph, then the exact quote once in that paragraph or its scene). As a last resort a zero-width anchor whose
 * character is gone keeps the start of its paragraph. Ambiguous or deleted text is an explicit orphan. */
export function resolveAnchor(doc: ScreenplayDoc, anchor?: Anchor): { paragraphId: string; from: number; to: number } | null {
  if (!anchor) return null;
  const found = resolveTextAnchor(doc, { start: anchor.start, end: anchor.end, quote: anchor.quote, startParagraph: anchor.paragraphId, endParagraph: anchor.paragraphId });
  if (found) return found.from.paragraphId === found.to.paragraphId ? { paragraphId: found.from.paragraphId, from: found.from.offset, to: found.to.offset } : null;
  return !anchor.quote && doc.has(anchor.paragraphId) ? { paragraphId: anchor.paragraphId, from: 0, to: 0 } : null;
}
/**
 * After `doc` was loaded with the text of `source`, which gave every character a new ID: tie the notes, bookmarks and
 * alternatives copied from `source` to the same words in `doc`. The quote alone can't do it when the words repeat.
 */
export function reanchorRecords(source: ScreenplayDoc, doc: ScreenplayDoc): void {
  for (const [key, value] of [...source.meta.entries()]) {
    const record = value as ProjectRecord | null;
    if (!key.startsWith(RECORD_PREFIX) || !record || typeof record !== "object" || typeof record.id !== "string") continue;
    const anchor = currentAnchor(source, record), at = isAnchor(anchor) && resolveAnchor(source, anchor);
    if (!anchor || !at) continue;
    const { start, end } = anchorAt(doc, { paragraphId: at.paragraphId, offset: at.from }, { paragraphId: at.paragraphId, offset: at.to });
    doc.meta.set(key, structuredClone({ ...record, anchor: { ...anchor, start, end } }));
    // A split's entry is folded into the record, as putRecord does.
    doc.meta.delete(RECORD_ANCHOR_PREFIX + record.id);
  }
}
/** Origin of the meta writes that follow Undo: synced, and not undoable. */
const FOLLOW_UNDO = Symbol("note-anchors-follow-undo");
/**
 * Undo brings deleted text back as new characters, and only this window knows which ones. After each Undo or Redo,
 * record that for the notes on such text, so co-writers and the saved file find the same words. Also keeps what two
 * writers change in one record at the same moment.
 */
export function followUndo(session: DocumentSession): () => void {
  const { doc } = session;
  const observe = (_event: Y.YTextEvent, transaction: Y.Transaction) => {
    if (transaction.origin === session.undo) doc.ydoc.transact(() => {
      followUndoneScriptNotes(doc);
      for (const [key, value] of [...doc.meta.entries()]) {
        const record = value as ProjectRecord | null;
        if (!key.startsWith(RECORD_PREFIX) || !record || typeof record !== "object" || typeof record.id !== "string") continue;
        const anchor = currentAnchor(doc, record);
        if (isAnchor(anchor)) recordTextAnchorMoves(doc, anchor);
      }
    }, FOLLOW_UNDO);
  };
  let changed = new Set<string>();
  const observeMeta = ({ keysChanged }: Y.YMapEvent<unknown>) => {
    for (const key of keysChanged) for (const id of /^workbench\.(?:record|field)\.([^.]+)/.exec(key)?.slice(1) ?? []) changed.add(id);
  };
  // A field of a record can be missing while part of an update is.
  const keepChanged = () => {
    if (!changed.size || doc.isWaiting) return;
    const ids = changed;
    changed = new Set();
    if (!session.readOnly) doc.ydoc.transact(() => ids.forEach((id) => keepFields(doc, id)), FOLLOW_UNDO);
  };
  doc.body.observe(observe);
  doc.meta.observe(observeMeta);
  doc.ydoc.on("afterTransaction", keepChanged);
  return () => { doc.body.unobserve(observe); doc.meta.unobserve(observeMeta); doc.ydoc.off("afterTransaction", keepChanged); };
}
/** The paragraph an alternative swaps into: where its anchor resolves now, not the paragraph its record names. */
export function swapSource(doc: ScreenplayDoc, record: ProjectRecord): Paragraph {
  const source = resolveAnchor(doc, record.anchor);
  if (!source) throw new Error("The source paragraph was deleted. Reattach this alternate line before using it.");
  const p = doc.paragraph(source.paragraphId);
  if (!["action", "dialogue", "parenthetical", "lyrics"].includes(p.type)) throw new Error("The source is no longer a compatible writing element.");
  return p;
}
/** Final Draft numbers the takes from zero. Only the inactive ones are stored separately. */
export function activeSlot(items: ProjectRecord[]): number {
  const used = new Set(items.map(item => item.take?.slot));
  let index = 0;
  while (used.has(index)) index++;
  return index;
}

export function takeParagraph(record: ProjectRecord): Paragraph | undefined {
  const p = asParagraph(record.take?.paragraph);
  return p && plainText(p.runs) === record.text ? p : undefined;
}

/** Swap an alternative into its paragraph; the paragraph's wording becomes the stored alternative. Call in session.edit. */
export function swapAlternative(doc: ScreenplayDoc, record: ProjectRecord): void {
  const p = swapSource(doc, record), before = plainText(p.runs);
  const latest = doc.meta.get(RECORD_PREFIX + record.id) as ProjectRecord | undefined;
  if (!latest || recordText(doc, latest).revision !== record.revision) throw new Error("The alternate line changed. Reopen it first.");
  const takes = records(doc, "alternative").filter(item => !item.dialogueDraft && resolveAnchor(doc, item.anchor)?.paragraphId === p.id);
  const next = { ...record, text: before };
  if (p.type === "dialogue" && !record.dialogueDraft) {
    next.take = { slot: activeSlot(takes), fdxId: record.take?.fdxId, paragraph: { id: record.id, type: "general", fdx: { type: null }, runs: p.runs } };
  } else delete next.take;
  checkRecord(next);
  // A take kept as plain text gets the formatting of the words both have. Then the whole line is replaced, even where
  // the words are the same: Track Changes reviews a swap as one change.
  const formatted = takeParagraph(record);
  if (!formatted) doc.rewriteText(p.id, record.text);
  const { runs } = formatted ?? doc.paragraph(p.id);
  doc.deleteText(p.id, 0, Infinity);
  doc.matchParagraph(p.id, { ...p, runs });
  const anchor = anchorAt(doc, { paragraphId: p.id, offset: 0 }, { paragraphId: p.id, offset: p.type === "dialogue" ? 0 : record.text.length });
  putRecord(doc, { ...next, anchor }, record.revision);
  doc.ydoc._transaction?.meta.set(SWAPPED_ALTERNATIVE, record.id);
  // Replacing every character removes the other takes' anchor text. Keep them on this same speech.
  for (const item of takes) {
    if (item.id === record.id) continue;
    const stored = doc.meta.get(RECORD_PREFIX + item.id) as ProjectRecord;
    doc.meta.set(RECORD_ANCHOR_PREFIX + item.id, { anchor, base: anchorDigest(stored.anchor) });
  }
}
/**
 * Before splitParagraph(paragraphId, offset): find the notes on the text that will move into the new paragraph,
 * wherever each one resolves now (relative positions, or the unique quote a moved scene falls back to). Call the
 * result with the new paragraph's ID after the split, in the same transaction, and those notes point at the same
 * words there. A zero-width note at the split goes with the text after it. A note across the split keeps the part
 * before it, since an anchor covers one paragraph; one ending at the split stays where it is.
 */
export function planParagraphSplit(doc: ScreenplayDoc, paragraphId: string, offset: number): (created: string) => void {
  const plans: { record: ProjectRecord; from: number; to: number; moves: boolean }[] = [];
  for (const [key, value] of doc.meta.entries()) {
    const record = value as ProjectRecord;
    if (!key.startsWith(RECORD_PREFIX) || !record || typeof record.id !== "string") continue;
    const anchor = currentAnchor(doc, record), target = anchor && resolveAnchor(doc, anchor);
    if (target?.paragraphId !== paragraphId) continue;
    if (target.from >= offset) plans.push({ record, from: target.from - offset, to: target.to - offset, moves: true });
    else if (target.to > offset) plans.push({ record, from: target.from, to: offset, moves: false });
  }
  return (created) => {
    for (const { record, from, to, moves } of plans) {
      const id = moves ? created : paragraphId;
      // Only the anchor entry: the record itself (its text, title and revision) is a co-writer's to edit, and a
      // form editing it saves without a conflict. putRecord keeps this anchor over the older copy such a form holds.
      doc.meta.set(RECORD_ANCHOR_PREFIX + record.id, {
        anchor: anchorAt(doc, { paragraphId: id, offset: from }, { paragraphId: id, offset: to }), base: anchorDigest(record.anchor),
      });
    }
  };
}
