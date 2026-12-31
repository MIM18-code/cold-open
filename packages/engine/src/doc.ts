// The collaborative screenplay document. The whole script is one Y.Text. Each paragraph starts with
// a line break, and the paragraph's ID, type and other fields are formatting attributes on that line
// break. A paragraph's identity lives on its own leading break and is never copied: splitting inserts
// a new break with a new ID, joining deletes a break. Concurrent splits, joins and typing therefore
// merge without losing text or duplicating IDs. Scenes are derived from scene headings.
//
// Layout inside the Y.Doc (schema 2):
//   meta  Y.Map   schema, titlePage, fdx (document-level FDX data kept for export); the production state
//                 (revisions, pageLocks, fdxDeletedText) has keys of its own, see revisions.ts
//   scriptNoteAnchors  Y.Map  one Final Draft ScriptNote anchor per note key (script-notes.ts)
//   body  Y.Text  "\n" + text for each paragraph. Characters carry run attributes (bold, italic,
//                 underline, strikeout, allCaps, styleExtra, note, "fdx:<attr>"); each leading "\n"
//                 carries paragraph attributes (id, type, sceneId, sceneNumber, silentCast, dual, alignment,
//                 startsNewPage, depth, boneyard, fdx). A line break inside a paragraph is a "\n"
//                 with the attribute soft: true.
//
// Reading the paragraph list means walking the whole Y.Text, which is too slow to do on every keystroke
// of a long script. The list is cached and the cache is stamped with the Y.Doc's clock and the body's
// length (every insert advances the clock and every delete of text shortens the body). Deleting only
// formatting moves neither (undoing Bold, or a co-writer clearing a field), so a body change in a
// transaction the cache did not record also marks it stale. A clock moved only by the metadata does not.
// Local edits inside a paragraph, splits and joins can patch the cache in place. So can a co-writer's typing
// and a one-line Undo (takeOver). Other changes rebuild it, keeping the objects of paragraphs that did not change.
//
// Repeated and missing paragraph IDs. Yjs has no move, so moving a scene (structure.ts) deletes it and inserts a
// copy with the same IDs. Two writers moving the same scene at once leave two copies. Undo makes more: undoing a
// move deletes the copy and puts back the deleted text, and two writers who both undo put it back twice, the two
// restorations interleaved item by item, sometimes with a line break whose ID attribute was not restored.
//
// The repair never deletes. After any transaction that adds or restores a line break or changes an ID attribute,
// each peer gives every later copy of an ID, and every line break without one, a new ID made from the Yjs ID of
// that line break's own character ("y<client>-<clock>"). Every peer has the same characters, so every peer makes
// the same IDs, and two peers making the same change at once converge. Which copy keeps an ID: the paragraph
// whose own line break that ID was made from, if it is there, otherwise the first in document order (Yjs orders
// items the same way on every peer). A heading that gets a new ID takes it as its scene ID too, and a repeated
// scene ID is replaced the same way. The repair reports both copies to onRepair listeners.
//
// The ID a line was written with stays in the text, in the marker directly before its line break (body-text.ts). A line
// break that Undo restored can lose sight of it when a co-writer's lines come between the two. It then takes that ID
// back instead of a new one, if no other line has it. So does a line that a co-writer's repair has renamed: two Macs
// that hadn't met can each have renamed the copy that the other one kept.
//
// Lost paragraph types. Before body-text.ts, a deletion removed markers that it made redundant, and a co-writer's text
// could land between a marker and the line break it belonged to, so scripts from older versions can have a line break
// with no type, which reads as General on every peer. The repair then gives it a type back, in the same
// formatting-only way: the type of another copy of the paragraph if there is one, otherwise sceneHeading when it has a
// scene ID and section when it has a depth, so a scene heading or an act or sequence title keeps its place in the
// structure. Any other paragraph stays General.
//
// No repair writes while Yjs holds back part of an update because something it builds on has not arrived, as in the
// first moment after reconnecting. What the update deletes is gone by then and what replaces it is still missing: a
// line whose type someone changed has none, and can read the scene ID of a heading above whose line break is yet to
// come, and the Final Draft fields are empty between two versions. What a repair wrote then would stay, over the real
// thing. That goes for the script notes (script-notes.ts) and the ends of marks (body-text.ts) too. What arrives
// meanwhile is noted down, and the repairs run once everything is there (owe and settle). Until then a repeated or
// missing ID is only read as the one that the repair would give it now, so a writer can go on and their edit reaches
// the line they mean. That edit still mends a script with no line break (see below): the break belongs to what they
// typed.
//
// Text with no line break. When one writer deletes every paragraph while another types in one, the merged text has
// characters and no line break. It is read as one General paragraph whose text is all lead (see readEntries), with an
// ID made from the Yjs ID of the text's first character, so every peer, a read-only follower and a copy opened from
// a saved file read the same well-formed paragraph without writing anything. The next local edit first gives it its
// line break (mend): one insert at the start of the text, with that ID. No character moves and the paragraph list
// reads the same before and after, and from then on the document is an ordinary one. The app's session calls mend()
// before it opens the undoable edit, so the line break is in a transaction of its own that undo never takes back,
// that a view hears of apart from the edit, and that comes before the caller works out any body offset (they all
// grow by one). The editing methods below call it too, for a caller that did not. Never done on read, on load or by
// the repair, where every peer acts at once and each would add a line break. Not put at the end of the text either,
// which would leave the text as lead: two peers who then split it or add a paragraph above would each move it
// (absorbLead) and double it.
//
// Two peers can each need that line break before either receives the other's repair. Both write the same seven
// Yjs items for the same first character (mendBreak in body-text.ts). The second update then adds no second
// break. Later typing, formatting and Undo all address the same paragraph, even if a third peer receives the
// changes out of order. No peer has to delete an empty line that someone else may already have edited.
//
// Older versions made separate line breaks. So does a repair inside someone else's undoable transaction, or
// when no unused repair ID fits. They carry a "mend" attribute. Of several such breaks the last holds the
// original text and keeps its ID. Each other one gets its own ID and loses the attribute. The winner keeps it
// so that when two groups meet, the last of their winners keeps the ID. No typing, type or field is discarded.
//
// Rejected designs. Deleting all copies but the first (the first version) loses text: it deleted a copy holding
// accepted typing when an undo put an older copy back ahead of it, and it lets a later undo or redo, which
// recorded the copy the repair deleted, remove the last copy of a scene. Deleting only copies identical to the
// kept one fails the same way: the kept copy can then go by an undo whose redo no longer brings back what the
// repair deleted. Merging the copies' differing text into one has no clear answer when two restorations
// interleave item by item. Undoing a move as a reverse move would avoid the restorations, but typing undone after
// it refers to the characters the move deleted, which only Yjs's own undo brings back. The document keeps both
// copies. A writer's session can later withdraw its own verified duplicate together with its isolated Undo step
// (withdrawCopies in the desktop app). Edited versions remain available for comparison.
import * as Y from "yjs";
import { applyTextUpdate } from "./bulk-text.ts";
import { changedSpan, diffWords } from "./compare.ts";
import { deleteSetOf, linkMoves, MOVE_KNOWLEDGE_PREFIX, moveHistory, newMoves, recordLead, recordedMoves, type DeleteSet, type RecordedMove, type Unwanted } from "./move-knowledge.ts";

import { clockOf, deletions, deltaOf, endMarks, followTyping, indexedText, markedInsertion, mendBreak, nearText, onlyMapWritesSince, ownMarkers, replaceBackwards, sceneIdForAnotherLine, undoLine } from "./body-text.ts";
import { DELETION_NODE } from "./fdx.ts";
import { newId } from "./ids.ts";
import type { Change } from "./moved-marks.ts";
import {
  MARKS, type ElementType, type FdxParagraphExtras, type Paragraph, type Run, type Scene, type Script, type XmlNode, isElementType, normalizeRuns, plainText, scenesOf,
} from "./model.ts";
import { fdxExtras } from "./revisions.ts";
import { captureScriptNotes, prepareScriptNoteAnchors, projectScriptNotes, repairScriptNotes, SCRIPT_NOTE_ANCHOR_MAP, undoneNotes, type UndoneNotes } from "./script-notes.ts";
import { asTitlePage, paragraphField, paragraphFields } from "./shapes.ts";
import { isTemplateId } from "./template-rules.ts";
import { isXmlName } from "./xml.ts";

import { projectTags, PROJECT_TAG_PREFIX } from "./tags.ts";

export const SCHEMA_VERSION = 2;

const OPTIONAL_FIELDS = ["sceneId", "sceneNumber", "silentCast", "dual", "alignment", "startsNewPage", "depth", "boneyard", "fdx"] as const;
type OptionalField = (typeof OPTIONAL_FIELDS)[number];
const FDX_PREFIX = "fdx:";

/** Transaction origin of the ID repair. Not a local edit, so undo leaves it alone. */
export const REPAIR_ORIGIN = Symbol("repair");

/** What one ID repair changed (see the top of this file). */
export interface RepairReport {
  /** New IDs of paragraphs that were a second copy of another paragraph's ID. Their text is unchanged. */
  copies: string[];
  /** The text of the scene headings among those copies, so the writer can be told which scenes are doubled. */
  headings: string[];
  /** A repaired heading and the heading whose ID it shared. */
  scenes?: [copy: string, original: string][];
  /** Line breaks that had no ID and got one. */
  missing: number;
  /** Paragraphs that had lost their type and got it back (see the top of this file); left out when none did. */
  types?: number;
}

/** Paragraph attributes whose change can repeat or drop an ID, or drop a type. */
const ID_KEYS = new Set(["id", "sceneId", "soft", "type"]);

/** The ID made from a line break's own Yjs character ID: the same on every peer, and never a UUID. */
function idFromItem(client: number, clock: number): string {
  return `y${client}-${clock}`;
}

export type Marks = Partial<Record<(typeof MARKS)[number], boolean>>;
type Attributes = Record<string, unknown>;

/** A caret position in the script: a paragraph and a character offset into its text. */
export interface TextPosition {
  paragraphId: string;
  offset: number;
}

/** A range of the body. The first runs are in the existing paragraph. Each following paragraph
 * includes its leading break (ID, element type and other fields), even if it has no text. */
export interface BodyFragment {
  runs: Run[];
  paragraphs: Paragraph[];
}

interface Passage { from: number; to: number; runs: Run[] }

function runAttributes(run: Run): Attributes {
  const attributes: Attributes = {};
  for (const mark of MARKS) if (run[mark]) attributes[mark] = true;
  if (run.styleExtra) attributes.styleExtra = run.styleExtra;
  if (run.note) attributes.note = true;
  for (const [key, value] of Object.entries(run.fdx ?? {})) attributes[FDX_PREFIX + key] = value;
  return attributes;
}

function toRun(text: string, attributes: Attributes = {}): Run {
  const run: Run = { text };
  for (const [key, value] of Object.entries(attributes)) {
    if (value === null || value === undefined || value === false) continue;
    // Marks and notes count only as the app writes them, true: a co-writer's note: {} would hide ordinary text.
    if ((MARKS as readonly string[]).includes(key)) {
      if (value === true) run[key as (typeof MARKS)[number]] = true;
    } else if (key === "styleExtra" && typeof value === "string") run.styleExtra = value;
    else if (key === "note") {
      if (value === true) run.note = true;
    }
    // The name becomes an attribute name in FDX (see shapes.ts).
    else if (key.startsWith(FDX_PREFIX) && typeof value === "string" && isXmlName(key.slice(FDX_PREFIX.length))) (run.fdx ??= {})[key.slice(FDX_PREFIX.length)] = value;
  }
  return run;
}

/** Delta inserts for run text: "\n" inside a paragraph becomes a soft line break. */
function textInserts(text: string, attributes: Attributes): { insert: string; attributes: Attributes }[] {
  return text.split(/(\n)/).filter(Boolean).map((part) => ({ insert: part, attributes: part === "\n" ? { ...attributes, soft: true } : attributes }));
}

function paragraphAttributes(paragraph: Paragraph): Attributes {
  const attributes: Attributes = { id: paragraph.id, type: paragraph.type };
  for (const field of OPTIONAL_FIELDS) {
    if (paragraph[field] !== undefined) attributes[field] = structuredClone(paragraph[field]);
  }
  return attributes;
}

/** The runs between two character offsets. */
export function cutRuns(runs: readonly Run[], from: number, to = Infinity): Run[] {
  const out: Run[] = [];
  let at = 0;
  for (const run of runs) {
    const start = Math.max(from, at), end = Math.min(to, at + run.text.length);
    if (end > start) out.push({ ...run, text: run.text.slice(start - at, end - at), ...(run.fdx ? { fdx: { ...run.fdx } } : {}) });
    at += run.text.length;
  }
  return out;
}

function equalValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
  const ak = Object.keys(a), bk = Object.keys(b);
  return ak.length === bk.length && ak.every((key) => equalValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

function cloneParagraph(paragraph: Paragraph): Paragraph {
  const copy: Paragraph = { ...paragraph, runs: paragraph.runs.map((run) => ({ ...run, ...(run.fdx ? { fdx: { ...run.fdx } } : {}) })) };
  if (paragraph.dual) copy.dual = { ...paragraph.dual };
  if (paragraph.silentCast) copy.silentCast = { ...paragraph.silentCast };
  if (paragraph.fdx) copy.fdx = structuredClone(paragraph.fdx);
  return copy;
}

const hasLoneSurrogate = ({ text }: Run) => /[\uD800-\uDFFF]/u.test(text);

interface Entry {
  paragraph: Paragraph;
  /** Offset of the paragraph's leading line break, and one past its last character. */
  start: number;
  end: number;
  /** Its line break has no element type (see the top of this file); it reads as General. */
  untyped?: boolean;
  /** The text has no line break (see the top of this file): it is all lead, and start is the end of the text. */
  open?: boolean;
  /** Its line break was added by mend() for the text that had this ID, and has not lost that ID to another such line break (see the top of this file). */
  mended?: string;
  /** Body offsets of any non-string embeds inside this paragraph (including entry 0's lead), kept sorted for read-only offset mapping. */
  embeds?: number[];
}

/** Shift the following lines up to the next edit. An edit on a break belongs to the preceding line. */
function shiftLines(entries: Entry[], index: number, shift: number, until = Infinity): number {
  while (index + 1 < entries.length) {
    const entry = entries[index + 1]!;
    if (entry.start + shift >= until) break;
    entry.start += shift;
    entry.end += shift;
    index++;
  }
  return index;
}

/** The type a paragraph that lost it gets back when no other copy of it has one, or undefined to stay General. */
function structuralType(paragraph: Paragraph): ElementType | undefined {
  if (paragraph.sceneId !== undefined) return "sceneHeading";
  if (paragraph.depth !== undefined) return "section";
  return undefined;
}

interface Cache {
  entries: Entry[];
  /** The first entry for each ID. */
  ids: Map<string, number>;
  /** Some paragraph ID appears more than once or is missing, a scene ID repeats or a type was lost: the repair has work. */
  repeats: boolean;
  /** The body holds a non-string embed that must be stripped before edits. */
  embeds: boolean;
  clock: number;
  length: number;
  paragraphs?: Paragraph[];
  headings?: Paragraph[];
  /** Live character positions from the last single-line Undo or Redo. */
  restored?: { start: number; end: number; offsets: Map<Y.Item, number>; backwards: Map<Y.Item, Y.Item> };
  breaks?: {
    byId: Map<string, Y.Item>;
    byItem: WeakMap<Y.Item, string>;
    offsets: WeakMap<Entry, WeakMap<Y.Item, number>>;
  };
  /** Lines in the previous list touched by in-place edits or by one split or join. */
  patch?: { previous: readonly Paragraph[]; from: number; to: number };
}

function newEntry(attributes: Attributes, start: number): Entry & { runs: Run[] } {
  const type = attributes.type;
  // Co-writers can set any attribute to any value: fields of the wrong shape read as absent (see shapes.ts).
  const fields = paragraphFields(attributes);
  // The only field that can still be the document's own object. Cloning every paragraph's made each Return slow.
  if (fields.fdx) fields.fdx = structuredClone(fields.fdx);
  const paragraph: Paragraph = {
    id: typeof attributes.id === "string" ? attributes.id : "", type: isElementType(type) ? type : "general", runs: [], ...fields,
  };
  return { paragraph, start, end: start, runs: [], ...(isElementType(type) ? {} : { untyped: true }), ...(typeof attributes.mend === "string" ? { mended: attributes.mend } : {}) };
}

/** A paragraph's fields after a format() of its line break, as newEntry would read them back. */
function withAttributes(paragraph: Paragraph, change: Attributes): Paragraph {
  const next: Paragraph = { ...paragraph };
  for (const [key, value] of Object.entries(change)) {
    if (key === "type") {
      next.type = value as ElementType;
      continue;
    }
    // Through the same guard as newEntry, so a depth of 40 reads as 32 here too.
    const field = (OPTIONAL_FIELDS as readonly string[]).includes(key) ? paragraphField(key as OptionalField, value) : value;
    if (field === null || field === undefined) delete (next as unknown as Record<string, unknown>)[key];
    else (next as unknown as Record<string, unknown>)[key] = structuredClone(field);
  }
  return next;
}

/** A pasted copy of a paragraph: new IDs, no scene number, dual blocks renamed through `blocks`. */
function freshCopy(paragraph: Paragraph, blocks: Map<string, string>): Paragraph {
  const copy = cloneParagraph(paragraph);
  copy.id = newId();
  delete copy.sceneNumber;
  if (copy.type === "sceneHeading") copy.sceneId = copy.id;
  else delete copy.sceneId;
  if (copy.dual) {
    const block = blocks.get(copy.dual.block) ?? newId();
    blocks.set(copy.dual.block, block);
    copy.dual = { block, side: copy.dual.side };
  }
  if (copy.fdx?.dualWrapper) delete copy.fdx.dualWrapper;
  return copy;
}

/** Look only at items the transaction added, even when the edit is near the end of the script. */
export function addsBodyItem(doc: ScreenplayDoc, transaction: Y.Transaction, matches: (item: Y.Item) => boolean): boolean {
  for (const [client, end] of transaction.afterState) {
    const start = transaction.beforeState.get(client) ?? 0;
    if (end <= start) continue;
    const structs = doc.ydoc.store.clients.get(client);
    if (!structs?.length) continue;
    for (let i = Y.findIndexSS(structs, start); i < structs.length; i++) {
      const struct = structs[i]!;
      if (struct.id.clock >= end) break;
      if (struct instanceof Y.Item && struct.parent === doc.body && matches(struct)) return true;
    }
  }
  return false;
}

/** Changes that came one after the other, as one. */
function together(parts: readonly Arrived[]): Arrived {
  const [first, last] = [parts[0]!, parts.at(-1)!];
  return first === last ? first : {
    beforeState: first.beforeState, afterState: last.afterState, deleteSet: Y.mergeDeleteSets(parts.map(({ deleteSet }) => deleteSet)),
    moves: () => parts.flatMap(({ moves }) => moves()),
  };
}

/** What a transaction added to the text and deleted from it. */
function changedItems(transaction: Y.Transaction, body: Y.Text): { added: Y.Item[]; deleted: Y.Item[] } {
  const added: Y.Item[] = [], deleted: Y.Item[] = [], isInText = (item: unknown): item is Y.Item => item instanceof Y.Item && item.parent === body;
  for (const [client, clock] of transaction.afterState) {
    const from = transaction.beforeState.get(client) ?? 0;
    if (clock <= from) continue;
    const structs = transaction.doc.store.clients.get(client)!;
    for (const item of structs.slice(Y.findIndexSS(structs, from))) if (isInText(item)) added.push(item);
  }
  Y.iterateDeletedStructs(transaction, transaction.deleteSet, (item) => { if (isInText(item)) deleted.push(item); });
  return { added, deleted };
}

/** A revision color or deletion mark changes neither the text nor its paragraph identities. */
export function onlyFormatsBody(transaction: Y.Transaction, body: Y.Text): boolean {
  if (transaction.changed.size !== 1 || !(transaction.changed as Map<unknown, unknown>).has(body)) return false;
  const { added, deleted } = changedItems(transaction, body);
  const format = ({ content }: Y.Item) => content instanceof Y.ContentFormat && !ID_KEYS.has(content.key);
  return added.every(format) && deleted.every(format);
}

/**
 * The transaction may have repeated or dropped a paragraph or scene ID: it added a line break (typed, pasted or put
 * back by undo), or added or removed an ID attribute. Typing inside a paragraph does neither, so it skips the repair.
 */
export function touchesIds(transaction: Y.Transaction, body: Y.Text): boolean {
  const { added, deleted } = changedItems(transaction, body), isId = ({ content }: Y.Item) => content instanceof Y.ContentFormat && ID_KEYS.has(content.key);
  return added.some((item) => isId(item) || (item.content instanceof Y.ContentString ? item.content.str.includes("\n") : item.countable)) || deleted.some(isId);
}

/** The transaction only typed and deleted inside lines: all other text keeps its formatting, and every line its place. */
function typingDelta(transaction: Y.Transaction, body: Y.Text) {
  const { added, deleted } = changedItems(transaction, body), changes = [...added, ...deleted];
  if (added.some(item => item.deleted)) return;
  const marked = !deleted.length ? markedInsertion(added) : undefined;
  if (!marked && !changes.every(({ content }) => content instanceof Y.ContentString && !content.str.includes("\n"))) return;
  return deltaOf(new Y.YTextEvent(body, transaction, new Set()), marked ?? (changes.length === 1 ? changes[0] : undefined));
}

/** The ID or scene ID that a line break was inserted with: a marker that its writer wrote directly before it, though a co-writer's lines can have come between. */
function insertedWith({ store }: Y.Doc, { client, clock }: Y.ID, key: "id" | "sceneId", includeDeleted = false): string | undefined {
  const structs = store.clients.get(client)!, at = Y.findIndexSS(structs, clock);
  for (let index = structs[at]!.id.clock === clock ? at - 1 : -1; index >= 0; index--) {
    const item = structs[index]!;
    if (!(item instanceof Y.Item && item.content instanceof Y.ContentFormat)) break;
    if (item.content.key === key) return item.deleted && !includeDeleted ? undefined : item.content.value as unknown as string ?? undefined;
  }
  return undefined;
}

/** What the repairs need to know of a co-writer's changes: one transaction's, or all that came while something was missing. */
interface Arrived { beforeState: Map<number, number>; afterState: Map<number, number>; deleteSet: DeleteSet; moves(): RecordedMove[] }

/** The repairs that something asked for. */
interface Owed { anchors?: boolean; notes?: boolean; ids?: boolean; undone: UndoneNotes[]; arrived: Arrived[] }

export interface DocOptions {
  /** Give repeated and missing paragraph IDs new IDs after transactions that can cause them (see the top of this file and setRepairs). Default true. */
  repair?: boolean;
}

export class ScreenplayDoc {
  readonly ydoc: Y.Doc;
  /** Earlier local sessions and how far they wrote before closing. Never shared with a peer. */
  readonly previousWrites = new Map<number, number>();
  /** This Mac's cuts, by character ID. Like previousWrites, these are local and never sent to a peer. */
  localCuts: DeleteSet = Y.createDeleteSet();
  /** The same cuts repeated here on arriving copies, kept apart from edits to just one visible copy. */
  carriedCuts: DeleteSet = Y.createDeleteSet();
  /** Local style and line-type edits follow the same characters when a co-writer moves them. */
  readonly localMarks: Change[] = [];
  private cache: Cache | undefined;
  private readonly deletionNodes = new Map<string, XmlNode>();
  /** Transactions whose body changes were recorded in the cache, with how much each had deleted by then. */
  private readonly patched = new WeakMap<Y.Transaction, number>();
  /** Transactions still running, or waiting for an earlier one's observers: their body changes have marked nothing stale yet. */
  private readonly open = new Set<Y.Transaction>();
  private repairs: boolean;
  private owed: Owed | undefined;
  /** What co-writers deleted while part of an update was missing, kept from Yjs's garbage collection until it is there. */
  deletedMeanwhile: DeleteSet | undefined;
  /** The IDs that lines with a repeated one are read with meanwhile, by their line break. */
  private readonly readAs = new Map<string, Pick<Paragraph, "id" | "sceneId">>();
  /** The transaction in which deleteParagraph deleted the only paragraph and left its lead (see insertParagraph). */
  private leadLeft: Y.Transaction | null = null;
  private readonly repairListeners = new Set<(report: RepairReport) => void>();
  /**
   * Called in a move's own transaction before the text moves, with the paragraph index ranges and the index they go to.
   * What a listener returns runs in that transaction once the text has moved.
   */
  readonly moveListeners = new Set<(ranges: readonly [number, number][], anchor: number) => (() => void) | undefined>();

  constructor(ydoc: Y.Doc = new Y.Doc(), options: DocOptions = {}) {
    this.ydoc = ydoc;
    this.repairs = options.repair !== false;
    // Register the shared text before the first applyUpdate so transaction.changed tracks this Y.Text instance.
    void this.body;
    // Typing before a deletion mark moves it on the paragraph's leading
    // break. Keep that break within reach even far into a long paragraph.
    ownMarkers(this.body, index => {
      const cache = this.fresh();
      if (!cache?.entries.length) return;
      const line = cache.entries[this.entryAt(index)]!;
      if (line.paragraph.fdx?.after?.some(node => node.name === DELETION_NODE)) return line.start;
    });
    moveHistory(this);
    void this.sceneCopies;
    void this.scriptNoteAnchors;
    // Before observers run, so a view reading paragraphs() in its observer never sees the old list.
    ydoc.on("beforeTransaction", (transaction: Y.Transaction) => { this.open.add(transaction); });
    ydoc.on("beforeObserverCalls", (transaction: Y.Transaction) => {
      this.open.delete(transaction);
      if (this.isWaiting || this.deletedMeanwhile) {
        ydoc.gc = false;
        this.deletedMeanwhile = Y.mergeDeleteSets([this.deletedMeanwhile ?? Y.createDeleteSet(), ...transaction.local ? [] : [transaction.deleteSet]]);
      }
      const changed = transaction.changed as Map<unknown, unknown>;
      // Anything written after the last patch may have changed the text too.
      if (this.cache && changed.has(this.body) && !this.patchCurrent(transaction, clockOf(this.ydoc)) &&
        !this.takeOver(transaction)) this.cache.clock = -1;
    });
    // Local, remote and undo transactions alike. Typing touches no ID, so it skips the check.
    ydoc.on("afterTransaction", (transaction: Y.Transaction) => {
      const changed = transaction.changed as Map<unknown, Set<string | null>>;
      if (!this.repairs || transaction.origin === REPAIR_ORIGIN) return;
      if (changed.has(this.scriptNoteAnchors) || changed.get(this.meta)?.has("fdx")) this.owe({ notes: true }).undone.push(...undoneNotes(this, transaction));
      if (changed.has(this.body) && touchesIds(transaction, this.body)) {
        const owed = this.owe({ ids: true });
        if (!transaction.local) this.noteArrival(owed, transaction);
      }
      this.settle();
    });
    ydoc.on("afterTransactionCleanup", () => {
      if (!this.deletedMeanwhile || this.isWaiting) return;
      ydoc.gc = true;
      Y.tryGc(this.deletedMeanwhile, ydoc.store, ydoc.gcFilter);
      this.deletedMeanwhile = undefined;
      this.readAs.clear();
    });
  }

  /** Ask for repairs, which settle() makes: at once, or when the rest of an update is there. */
  private owe(due: Omit<Owed, "undone" | "arrived">): Owed { return this.owed = { undone: [], arrived: [], ...this.owed, ...due }; }

  private noteArrival({ arrived }: Owed, transaction: Y.Transaction): void {
    const { beforeState, afterState, deleteSet } = transaction, last = arrived.at(-1), { clientID } = this.ydoc;
    // Which moves are new can't be told later.
    const moves = this.isWaiting ? newMoves(this, transaction) : undefined;
    const next: Arrived = { beforeState, afterState, deleteSet, moves: () => moves ?? newMoves(this, transaction) };
    // What came before and what came after an edit of this writer stays apart: only the later one can be in a mark of theirs on purpose.
    if (last && last.afterState.get(clientID) === afterState.get(clientID)) arrived[arrived.length - 1] = together([last, next]);
    else arrived.push(next);
  }

  private settle(): void {
    const { owed } = this;
    if (!owed || !this.repairs || this.isWaiting) return;
    this.owed = undefined;
    if (this.cache?.repeats) this.cache.clock = -1;
    if (owed.anchors) this.ydoc.transact(() => prepareScriptNoteAnchors(this), REPAIR_ORIGIN);
    if (owed.notes) this.ydoc.transact(() => repairScriptNotes(this, owed.undone), REPAIR_ORIGIN);
    if (!owed.ids) return;
    if (owed.arrived.length) this.ydoc.transact((repair) => {
      for (const arrived of owed.arrived) endMarks(this.body, arrived, repair);
      const all = together(owed.arrived);
      this.keepLineFields(all);
      this.takeBackIds(all);
    }, REPAIR_ORIGIN);
    this.repairDuplicates();
  }

  /**
   * Whether this copy repairs repeated and missing paragraph IDs itself (on by default). A read-only follower turns
   * it off: its repairs never reach the writers, and the copy it keeps an ID on can differ from theirs when it saw a
   * different set of copies. The writers' repairs reach it instead. Turning it on repairs at once.
   */
  setRepairs(on: boolean): void {
    const was = this.repairs;
    this.repairs = on;
    if (on && !was) {
      this.owe({ notes: true, ids: true });
      this.settle();
    }
  }

  /** Yjs holds back part of an update until what it builds on arrives. Nothing may be written then because of how the script looks. */
  get isWaiting(): boolean {
    const { store } = this.ydoc;
    return !!(store.pendingStructs || store.pendingDs);
  }

  /** Which edits are missing, to tell one gap from another. Null while none are. */
  get gap(): string | null {
    const { pendingStructs, pendingDs } = this.ydoc.store;
    if (!this.isWaiting) return null;
    return `${[...pendingStructs?.missing ?? []].sort(([a], [b]) => a - b).join(" ")}/${pendingDs ?? ""}`;
  }

  /**
   * One of the values that are replaced as a whole. When the old one is gone and the new one is still on its way, the
   * old one counts: what a writer changes meanwhile would otherwise be all that is left of it.
   */
  stored(key: "fdx" | "titlePage"): unknown {
    return (this.isWaiting ? this.deletedValue(key) : undefined) ?? this.meta.get(key);
  }

  /** The value that co-writers deleted last while part of an update was missing, before any that is there or in `own`. */
  deletedValue(key: "fdx" | "titlePage", own?: DeleteSet, item = this.meta._map.get(key) ?? null): unknown {
    const { deletedMeanwhile } = this;
    if (deletedMeanwhile) for (; item?.deleted; item = item.left) {
      const { id: { client, clock }, content } = item;
      // Yjs joins one writer's old values into one item.
      const value = content instanceof Y.ContentAny ? content.arr.findLast((_, at) => {
        const id = Y.createID(client, clock + at);
        return Y.isDeleted(deletedMeanwhile, id) && !(own && Y.isDeleted(own, id));
      }) : undefined;
      if (value !== undefined) return value;
    }
    return undefined;
  }

  static fromScript(script: Script, ydoc?: Y.Doc): ScreenplayDoc {
    const doc = new ScreenplayDoc(ydoc);
    doc.load(script);
    return doc;
  }

  /** A file opened for editing also needs a base for incremental saves
   * and positions for the first edit. Previews and copies need neither. */
  static fromUpdate(update: Uint8Array | [base: Uint8Array, changes: Uint8Array], forEditing?: (vector: Uint8Array) => void): ScreenplayDoc {
    const doc = new ScreenplayDoc();
    // The original file ends here. ID repairs and new note anchors belong to the next save.
    if (forEditing) doc.ydoc.once("beforeObserverCalls", transaction => {
      if (doc.isWaiting) return;
      const opened = indexedText(doc.body);
      if (opened) doc.entries(opened);
      forEditing(Y.encodeStateVector(transaction.afterState));
    });
    // A review can send the saved state and subsequent changes separately.
    // Read each once. Repairs and observers must see only the combined state.
    if (Array.isArray(update)) Y.transact(doc.ydoc, () => {
      for (const part of update) Y.applyUpdate(doc.ydoc, part);
    }, undefined, false);
    else doc.applyUpdate(update);
    // An update has the moves, but doesn't lead from the characters they took to their copies.
    doc.ydoc.transact(transaction => linkMoves(doc, transaction, recordedMoves(doc, true)));
    if (doc.isWaiting) doc.owe({ anchors: true });
    else prepareScriptNoteAnchors(doc);
    return doc;
  }

  get meta(): Y.Map<unknown> {
    return this.ydoc.getMap("meta");
  }

  /** Final Draft ScriptNote anchors, one entry per note (script-notes.ts). Undo tracks it with body and meta. */
  get scriptNoteAnchors(): Y.Map<unknown> {
    return this.ydoc.getMap(SCRIPT_NOTE_ANCHOR_MAP);
  }

  /** Unresolved concurrent scene moves. Keyed by the repaired heading, with no copy of the text. */
  get sceneCopies(): Y.Map<unknown> { return this.ydoc.getMap("sceneCopies"); }

  /** The script text. Editor bindings attach here. */
  get body(): Y.Text {
    return this.ydoc.getText("body");
  }

  /** Replace the whole document with a script, in one transaction. */
  load(script: Script): void {
    this.ydoc.transact(() => {
      for (const key of this.meta.keys()) if (key.startsWith(PROJECT_TAG_PREFIX) || key.startsWith(MOVE_KNOWLEDGE_PREFIX)) this.meta.delete(key);
      moveHistory(this).clear();
      this.sceneCopies.clear();
      this.meta.set("schema", SCHEMA_VERSION);
      this.meta.set("titlePage", structuredClone(script.titlePage));
      if (script.fdx) this.meta.set("fdx", structuredClone(script.fdx));
      else this.meta.delete("fdx");
      if (script.template) this.meta.set("template", script.template);
      else this.meta.delete("template");
      this.body.delete(0, this.body.length);
      const delta: { insert: string; attributes: Attributes }[] = [];
      for (const paragraph of script.paragraphs) {
        delta.push({ insert: "\n", attributes: paragraphAttributes(paragraph) });
        // One at a time: spreading a run's inserts as arguments overflowed the stack past about 125,000 soft returns.
        for (const run of normalizeRuns(paragraph.runs)) for (const insert of textInserts(run.text, runAttributes(run))) delta.push(insert);
      }
      this.body.applyDelta(delta);
      captureScriptNotes(this);
    });
  }

  /** A local edit can record review anchors after updating the line. If nothing
   * else was deleted, check only the items added since the patch. */
  private patchCurrent(tx: Y.Transaction, clock: number): boolean {
    const { cache } = this;
    return !!cache && cache.clock >= 0 && this.patched.get(tx) === deletions(tx) && onlyMapWritesSince(tx, cache.clock, clock);
  }

  private fresh(): Cache | undefined {
    const cache = this.cache;
    if (!cache || cache.clock === -1 || cache.length !== this.body.length) return undefined;
    // beforeObserverCalls has already checked completed writes. Only a pending
    // body edit can make a line stale. Counting every past writer for each
    // review anchor gets expensive after many sessions on the same script.
    let clock: number | undefined;
    for (const tx of this.open) {
      if (!(tx.changed as Map<unknown, unknown>).has(this.body)) continue;
      clock ??= clockOf(this.ydoc);
      if (clock === cache.clock) return cache;
      if (!this.patchCurrent(tx, clock)) return undefined;
    }
    if (clock !== undefined) cache.clock = clock;
    return cache;
  }

  /** The cached paragraph list, rebuilt when the document changed since it was read. */
  private entries(opened?: ReturnType<typeof indexedText>): Entry[] {
    const cached = this.fresh();
    if (cached) return cached.entries;
    const previous = this.cache?.entries;
    const { entries, embeds, isRenamed } = this.readEntries(opened?.runs);
    if (previous) {
      // Most paragraphs are as far from the start or the end of the script as they were. Only a longer move needs the map.
      let old: Map<string, Paragraph> | undefined;
      const grown = entries.length - previous.length;
      entries.forEach((entry, index) => {
        const { id } = entry.paragraph;
        let before: Paragraph | undefined = previous[index]?.paragraph;
        if (before?.id !== id) before = previous[index - grown]?.paragraph;
        if (before?.id !== id) before = (old ??= new Map(previous.map(({ paragraph }) => [paragraph.id, paragraph]))).get(id);
        if (before && equalValue(before, entry.paragraph)) entry.paragraph = before;
      });
    }
    const ids = new Map<string, number>();
    const scenes = new Set<string>();
    let repeats = isRenamed;
    entries.forEach((entry, index) => {
      const { id, type, sceneId } = entry.paragraph;
      if (!id || ids.has(id)) repeats = true;
      if (entry.untyped) repeats = true;
      // A paragraph with no ID stays reachable as "" until the repair gives it one: a read-only follower never does.
      if (!ids.has(id)) ids.set(id, index);
      if (type === "sceneHeading" && sceneId !== undefined) {
        if (scenes.has(sceneId)) repeats = true;
        scenes.add(sceneId);
      }
    });
    this.cache = { entries, ids, repeats, embeds, clock: clockOf(this.ydoc), length: this.body.length };
    if (opened && !repeats) this.cache.breaks = { byId: opened.byId, byItem: opened.byItem, offsets: new WeakMap() };
    return entries;
  }

  /**
   * Every paragraph with its position. Text before the first line break (the lead) appears when one writer removes
   * or moves the first paragraph or scene while another types in it. It is read as the start of the first paragraph,
   * so every peer agrees and nothing is lost, and text offsets in that paragraph count it too, as it is drawn (see
   * bodyAt). The first entry's start is still the offset of its line break, after the lead. A body with no line
   * break at all reads as one paragraph that is all lead, as if its line break were at the end of the text (see the
   * top of this file).
   */
  private readEntries(runs: { insert?: unknown; attributes?: Attributes }[] = this.body.toDelta()): { entries: Entry[]; embeds: boolean; isRenamed: boolean } {
    const entries: Entry[] = [];
    const orphan: Run[] = [];
    const orphanEmbeds: number[] = [];
    let current: (Entry & { runs: Run[] }) | undefined;
    let offset = 0;
    let embeds = false;
    const add = (run: Run) => (current ? current.runs : orphan).push(run);
    const finish = () => {
      if (!current) return;
      current.end = offset;
      current.paragraph.runs = normalizeRuns(current.runs);
      entries.push({
        paragraph: current.paragraph, start: current.start, end: current.end,
        ...(current.untyped ? { untyped: true } : {}),
        ...(current.mended !== undefined ? { mended: current.mended } : {}),
        ...(current.embeds?.length ? { embeds: current.embeds } : {}),
      });
    };
    for (const op of runs) {
      if (typeof op.insert !== "string") {
        embeds = true;
        (current ? (current.embeds ??= []) : orphanEmbeds).push(offset);
        offset += 1;
        continue;
      }
      // Only true, as textInserts writes it: anything else would let a co-writer merge two paragraphs. reports.ts and
      // structural-move-conflicts.ts read it the same way, so all three agree where paragraphs start.
      if (op.attributes?.soft === true) {
        add(toRun(op.insert, op.attributes));
        offset += op.insert.length;
        continue;
      }
      op.insert.split("\n").forEach((part, k) => {
        if (k > 0) {
          finish();
          current = newEntry(op.attributes ?? {}, offset);
          if (!entries.length) {
            current.runs.push(...orphan);
            if (orphanEmbeds.length) current.embeds = [...orphanEmbeds];
          }
          offset += 1;
        }
        if (part) add(toRun(part, op.attributes));
        offset += part.length;
      });
    }
    finish();
    if (!entries.length && orphan.length) {
      entries.push({
        paragraph: { id: this.firstCharacterId(), type: "general", runs: normalizeRuns(orphan) },
        start: offset, end: offset + 1, open: true,
        ...(orphanEmbeds.length ? { embeds: orphanEmbeds } : {}),
      });
    }
    if (this.isWaiting) this.typeMeanwhile(entries);
    return { entries, embeds, isRenamed: this.repairs && this.isWaiting && this.renameMeanwhile(entries) };
  }

  /** A line whose new type is still on its way reads as the type it had, and keeps that if it is moved now. */
  private typeMeanwhile(entries: readonly Entry[]): void {
    const { deletedMeanwhile } = this, untyped = deletedMeanwhile ? entries.filter((entry) => entry.untyped) : [];
    const breaks = this.lineBreaks(untyped.map((entry) => entry.start));
    for (const entry of untyped) {
      const at = breaks.get(entry.start);
      for (let item = at ? Y.getItem(this.ydoc.store, at).left : null; item; item = item.left) {
        const { content } = item;
        if (!(content instanceof Y.ContentFormat) || content.key !== "type" || item.deleted && !Y.isDeleted(deletedMeanwhile!, item.id)) continue;
        const type: unknown = content.value;
        if (item.deleted && isElementType(type)) entry.paragraph = { ...entry.paragraph, type };
        break;
      }
    }
  }

  /**
   * Read repeated and missing IDs as the repair would leave them, while it has to wait. Which of two lines keeps an ID
   * goes by their order, so a line keeps the name it was read with when a writer moves the other one.
   */
  private renameMeanwhile(entries: readonly Entry[]): boolean {
    const { readAs } = this, written = entries.map((entry) => entry.paragraph), count = new Map<string, number>();
    let isRenamed = false;
    if (readAs.size) {
      for (const { id } of written) count.set(id, (count.get(id) ?? 0) + 1);
      const repeated = entries.filter(({ paragraph: { id } }) => !id || count.get(id)! > 1);
      for (const [start, { client, clock }] of this.lineBreaks(repeated.map((entry) => entry.start))) {
        const name = readAs.get(`${client} ${clock}`), entry = name && repeated.find((entry) => entry.start === start);
        if (!entry) continue;
        entry.paragraph = { ...entry.paragraph, ...name };
        isRenamed = true;
      }
    }
    for (let pass = 0; pass < entries.length + 2; pass++) {
      const names = new Map(this.idChanges(entries, { copies: [], headings: [], missing: 0 }).flatMap(({ start, attributes: { id, sceneId } }) =>
        id !== undefined || sceneId !== undefined ? [[start, { ...(id !== undefined ? { id } : {}), ...(sceneId !== undefined ? { sceneId } : {}) } as Partial<Paragraph>]] : []));
      if (!names.size) break;
      isRenamed = true;
      for (const entry of entries) if (names.has(entry.start)) entry.paragraph = { ...entry.paragraph, ...names.get(entry.start) };
    }
    const named = new Map(entries.flatMap(({ start, paragraph }, at) => paragraph.id !== written[at]!.id ? [[start, paragraph]] : []));
    for (const [start, { client, clock }] of this.lineBreaks([...named.keys()])) {
      const { id, sceneId } = named.get(start)!;
      readAs.set(`${client} ${clock}`, { id, ...(sceneId !== undefined ? { sceneId } : {}) });
    }
    return isRenamed;
  }

  /** The ID of text with no line break, made from its first character: the same on every peer (see the top of this file). */
  private firstCharacterId(): string {
    for (let item = this.body._start; item; item = item.right) if (!item.deleted && item.countable && item.content instanceof Y.ContentString) return idFromItem(item.id.client, item.id.clock);
    return "";
  }

  /** Remove non-string embeds from the body: this app never writes them, and they would shift character offsets. */
  private stripEmbeds(): boolean {
    const ranges: [number, number][] = [];
    let index = 0;
    for (let item = this.body._start; item; item = item.right) {
      if (item.deleted || !item.countable) continue;
      if (!(item.content instanceof Y.ContentString)) ranges.push([index, item.length]);
      index += item.length;
    }
    if (!ranges.length) return false;
    this.ydoc.transact(() => {
      for (const [at, length] of ranges.reverse()) this.body.delete(at, length);
    }, REPAIR_ORIGIN);
    return true;
  }

  /**
   * Give text with no line break its line break, at the start, with the ID and type it is read with (see the top of
   * this file), and say whether one was added. The paragraph list does not change; body offsets taken before it are
   * one too low after it. Call it before opening an undoable transaction, and before working out body offsets for
   * an edit: outside a transaction it is one of its own that undo leaves alone, inside one it is part of that one.
   * Every editing method calls it first too. Only for a local edit, never on a read or by the repair.
   */
  mend(): boolean {
    let first = this.entries()[0];
    if (this.cache!.embeds) {
      this.stripEmbeds();
      first = this.entries()[0];
    }
    if (!first?.open) return false;
    const { id, type } = first.paragraph;
    this.ydoc.transact(transaction => {
      // A surrounding Undo step must not own a co-writer's break.
      if (transaction.origin === REPAIR_ORIGIN && mendBreak(this.body, transaction)) return;
      this.body.applyDelta([{ insert: "\n", attributes: { id, type, mend: id } }]);
    }, REPAIR_ORIGIN);
    return true;
  }

  /**
   * Record an edit inside one paragraph in the cache: its new fields and runs, and how far the
   * paragraphs after it moved. Call inside the edit's transaction, right after the change. Returns false if the text
   * has to be read again instead.
   */
  private patch(index: number, change: Paragraph, shift: number, typed = false): boolean {
    if (!this.patchLine(index, change, shift, typed)) return false;
    const cache = this.cache!;
    if (shift) shiftLines(cache.entries, index, shift);
    this.recordPatch(cache);
    return true;
  }

  /** Update this line alone. A batch of incoming edits advances the later lines as it reaches them. */
  private patchLine(index: number, change: Paragraph, shift: number, typed = false): boolean {
    const cache = this.cache!;
    const entry = cache.entries[index]!;
    // The first paragraph's lead is in its runs but not between its start and end (see readEntries). And Yjs replaces
    // both halves of a letter that an edit cuts in two, such as an emoji.
    if (index === 0 && entry.start > 0 || change.runs.some(hasLoneSurrogate)) {
      cache.clock = -1;
      return false;
    }
    const paragraph = { ...change, runs: normalizeRuns(change.runs) };
    // A heading that now repeats another heading's scene ID gives the repair work (see repairDuplicates).
    const { type, sceneId } = paragraph;
    if (type === "sceneHeading" && sceneId !== undefined && (entry.paragraph.type !== type || entry.paragraph.sceneId !== sceneId)
      && cache.entries.some((other, i) => i !== index && other.paragraph.type === type && other.paragraph.sceneId === sceneId)) cache.repeats = true;
    if (type === "sceneHeading" || entry.paragraph.type === "sceneHeading") cache.headings = undefined;
    cache.entries[index] = { paragraph, start: entry.start, end: entry.end + shift, ...(entry.untyped && !typed ? { untyped: true } : {}), ...(entry.mended !== undefined ? { mended: entry.mended } : {}) };
    if (cache.paragraphs) {
      cache.patch = { previous: cache.paragraphs, from: index, to: index + 1 };
      cache.paragraphs = undefined;
    } else if (cache.patch && cache.patch.previous.length !== cache.entries.length) {
      // A break and another edit together can touch different lines in the old and new lists.
      cache.patch = undefined;
    } else if (cache.patch) {
      cache.patch.from = Math.min(cache.patch.from, index);
      cache.patch.to = Math.max(cache.patch.to, index + 1);
    }
    return true;
  }

  private recordPatch(cache: Cache): void {
    cache.restored = undefined;
    cache.clock = clockOf(this.ydoc);
    cache.length = this.body.length;
    if (this.ydoc._transaction) this.patched.set(this.ydoc._transaction, deletions(this.ydoc._transaction));
  }

  /** Write one hard break or remove it. The caller locates both lines in the same transaction. */
  private editBreak(index: number, at: number, attributes?: Attributes): void {
    const cache = this.cache!, { store, clientID } = this.ydoc;
    const first = attributes && cache.breaks ? Y.getState(store, clientID) : undefined;
    if (attributes) this.body.insert(at, "\n", attributes);
    else this.body.delete(at, 1);
    // Leave repairs, lead text and non-string embeds to readEntries().
    if (cache.repeats || cache.embeds || cache.entries[0]!.start || !Number.isInteger(at)) return;
    const { entries, ids } = cache;
    const left = entries[index]!;
    // This is the only edit that can reuse an entry while changing its text.
    cache.breaks?.offsets.delete(left);
    this.lineKeys.delete(left);
    let moved: number;
    if (attributes) {
      const { paragraph: tail, untyped } = newEntry(attributes, at);
      if (untyped || !tail.id || ids.has(tail.id)) return;
      if (tail.sceneId && entries.some(({ paragraph }) => paragraph.sceneId === tail.sceneId)) return;
      // At the start of a nonempty line, insert an empty line above it so the text keeps its ID.
      const above = at === left.start;
      const end = (above ? at : left.end) + 1;
      if (!above && at !== left.end) {
        const offset = at - left.start - 1;
        const runs = cutRuns(left.paragraph.runs, 0, offset);
        tail.runs = cutRuns(left.paragraph.runs, offset);
        // Splitting a surrogate pair replaces both halves in Yjs.
        if (runs.some(hasLoneSurrogate) || tail.runs.some(hasLoneSurrogate)) return;
        left.paragraph = { ...left.paragraph, runs };
        left.end = at;
      }
      if (left.paragraph.type === "sceneHeading" || tail.type === "sceneHeading") cache.headings = undefined;
      const added = above ? index : index + 1;
      entries.splice(added, 0, { paragraph: tail, start: at, end });
      ids.set(tail.id, added);
      // Otherwise anchors in every new paragraph walk back to the last line
      // that existed when the index was built. Only inspect this insert's items.
      if (first !== undefined && cache.breaks) {
        const items = store.clients.get(clientID)!;
        for (let i = items.length - 1; i >= 0 && items[i]!.id.clock >= first; i--) {
          const item = items[i]!;
          if (item instanceof Y.Item && item.parent === this.body && item.content instanceof Y.ContentString && item.content.str === "\n") {
            cache.breaks.byId.set(tail.id, item);
            cache.breaks.byItem.set(item, tail.id);
            break;
          }
        }
      }
      moved = added + 1;
    } else {
      const right = entries[index + 1]!;
      // An empty preceding paragraph loses its own break. Otherwise it keeps both texts.
      if (at !== left.start) {
        if (right.paragraph.runs.length) left.paragraph = { ...left.paragraph, runs: normalizeRuns([...left.paragraph.runs, ...right.paragraph.runs]) };
        left.end = right.end - 1;
      }
      if (left.paragraph.type === "sceneHeading" || right.paragraph.type === "sceneHeading") cache.headings = undefined;
      moved = at === left.start ? index : index + 1;
      const id = entries[moved]!.paragraph.id;
      ids.delete(id);
      cache.breaks?.byId.delete(id);
      entries.splice(moved, 1);
    }
    const shift = attributes ? 1 : -1;
    for (let i = moved; i < entries.length; i++) {
      const entry = entries[i]!;
      entry.start += shift;
      entry.end += shift;
      ids.set(entry.paragraph.id, i);
    }
    // Revision marks follow the text of one original line on a split, two on a join.
    cache.patch = cache.paragraphs && { previous: cache.paragraphs, from: index, to: index + (attributes ? 1 : 2) };
    cache.paragraphs = undefined;
    this.recordPatch(cache);
  }

  /** Update the pre-transaction cache for a co-writer's typing or an Undo step confined to one line. */
  private takeOver(transaction: Y.Transaction): boolean {
    const { body, ydoc } = this, cache = this.cache!, { entries, embeds, clock } = cache;
    const before = [...transaction.beforeState.values()].reduce((sum, at) => sum + at, 0);
    // For one from inside another's observers, the text can have changed again and Yjs has merged some of what it added.
    if (ydoc._transactionCleanups[0] !== transaction || clock === -1 || clock > before || embeds) return false;
    if (transaction.local) {
      if (!(transaction.origin instanceof Y.UndoManager) || this.patched.has(transaction) || cache.repeats) return false;
      const { added, deleted } = changedItems(transaction, body);
      const line = undoLine(body, transaction, [...added, ...deleted]);
      if (!line) return false;
      const next = newEntry(line.attributes, line.start), index = cache.ids.get(next.paragraph.id);
      if (index === undefined || next.untyped) return false;
      const old = entries[index]!, shift = body.length - cache.length;
      if (old.start !== line.start || old.end + shift !== line.end || old.mended !== next.mended) return false;
      next.paragraph.runs = line.runs.map(({ text, attributes }) => toRun(text, attributes));
      if (!this.patch(index, next.paragraph, shift)) return false;
      // Resolving the review anchors immediately afterwards would walk the
      // same deleted copies once for each end of every restored word.
      const offsets = new Map<Y.Item, number>();
      let at = line.start + 1;
      for (const { item, text } of line.runs) {
        offsets.set(item, at);
        at += text.length;
      }
      const backwards = new Map<Y.Item, Y.Item>();
      for (const [first, last] of line.deleted) backwards.set(last, first);
      cache.restored = { start: line.start + 1, end: line.end, offsets, backwards };
      return true;
    }
    const delta = typingDelta(transaction, body);
    if (!delta) return false;
    const changes: Passage[] = [];
    let at = 0;
    for (const { retain, insert = "", delete: length = 0, attributes } of delta) {
      if (retain) at += retain;
      else {
        changes.push({ from: at, to: at + length, runs: [toRun(insert as string, attributes)] });
        at += length;
      }
    }
    if (!this.patchPassages(cache, changes)) return false;
    followTyping(body, transaction, delta);
    return true;
  }

  /** Incoming edits and restored passages both use the original offsets.
   * Carry the shift forward in reading order, visiting later lines once. */
  private patchPassages(cache: Cache, changes: readonly Passage[]): boolean {
    const { entries } = cache;
    let index = -1, shift = 0;
    for (const { from, to, runs: added } of changes) {
      const at = from + shift;
      index = shift ? shiftLines(entries, index, shift, at) : this.entryAt(at);
      const line = entries[index];
      if (!line || at <= line.start || to + shift > line.end) return false;
      const { paragraph, start } = line, offset = at - start - 1;
      const runs = [...cutRuns(paragraph.runs, 0, offset), ...added, ...cutRuns(paragraph.runs, offset + to - from)];
      const by = added.reduce((n, run) => n + run.text.length, from - to);
      if (!this.patchLine(index, { ...paragraph, runs }, by)) return false;
      shift += by;
    }
    if (shift) shiftLines(entries, index, shift);
    if (entries.at(-1)?.end !== this.body.length) return false;
    this.recordPatch(cache);
    return true;
  }

  private locate(id: string): Entry & { index: number; entries: Entry[] } {
    const entries = this.entries();
    const index = this.cache!.ids.get(id);
    if (index === undefined) throw new RangeError(`No paragraph with ID ${id}.`);
    return { ...entries[index]!, index, entries };
  }

  /**
   * The paragraphs in order, read-only and shared: do not modify them. A paragraph keeps the same
   * object until it changes, so a view can compare lists by identity to find what to redraw.
   */
  paragraphs(): readonly Paragraph[] {
    const entries = this.entries();
    const cache = this.cache!;
    if (cache.paragraphs) return cache.paragraphs;
    const patch = cache.patch;
    if (!patch || patch.previous.length !== entries.length) return cache.paragraphs = entries.map((entry) => entry.paragraph);
    const list = patch.previous.slice();
    for (let i = patch.from; i < patch.to; i++) list[i] = entries[i]!.paragraph;
    return cache.paragraphs = list;
  }

  /** Locked numbering needs current headings, even after a co-writer changed a different scene. */
  sceneHeadings(): readonly Paragraph[] {
    const paragraphs = this.paragraphs();
    return this.cache!.headings ??= paragraphs.filter(p => p.type === "sceneHeading");
  }

  /** The half-open range of the old list touched by an edit. On a split or join, its first
   * line starts at the same body offset in both lists, even when a different line keeps the ID. */
  changedRange(previous: readonly Paragraph[], next: readonly Paragraph[]): { from: number; to: number } | undefined {
    const patch = this.cache?.patch;
    if (patch?.previous === previous && this.cache?.paragraphs === next) return { from: patch.from, to: patch.to };
  }

  /** A view that depends on paragraph IDs staying in place must compare the lists after a break. */
  patchedRange(previous: readonly Paragraph[], next: readonly Paragraph[]): { from: number; to: number } | undefined {
    if (previous.length === next.length) return this.changedRange(previous, next);
  }

  /** The plain script, with Final Draft's revision and locked page elements written from the production state. */
  toScript(): Script {
    const fdx = fdxExtras(this);
    const template = this.meta.get("template");
    return projectScriptNotes(this, projectTags(this, {
      titlePage: asTitlePage(this.stored("titlePage")),
      paragraphs: this.entries().map((entry) => cloneParagraph(entry.paragraph)),
      ...(fdx ? { fdx: structuredClone(fdx) as Script["fdx"] } : {}),
      ...(isTemplateId(template) ? { template } : {}),
    }));
  }

  encodeState(): Uint8Array {
    return Y.encodeStateAsUpdate(this.ydoc);
  }

  applyUpdate(update: Uint8Array, origin?: unknown): void {
    applyTextUpdate(this.body, update, origin);
  }

  scenes(): Scene[] {
    return scenesOf(this.entries().map((entry) => entry.paragraph));
  }

  indexOf(id: string): number {
    return this.locate(id).index;
  }

  has(id: string): boolean {
    this.entries();
    return this.cache!.ids.has(id);
  }

  paragraph(id: string): Paragraph {
    return cloneParagraph(this.locate(id).paragraph);
  }

  /**
   * Where a paragraph's text after its line break sits in the body: from start (just after the line break) up to
   * end. The first paragraph's lead (see readEntries) comes before this range; lead() says how long it is. Text with
   * no line break is all lead, and its range is empty, at the end of the text.
   */
  range(id: string): { start: number; end: number } {
    const { start, end, open } = this.locate(id);
    return open ? { start, end: start } : { start: start + 1, end };
  }

  /**
   * How much text sits before the first line break (see readEntries). It is drawn, and counted in text offsets, as
   * the start of the first paragraph.
   */
  lead(): number {
    return this.entries()[0]?.start ?? 0;
  }

  /** Where a body offset of this document is in a copy made by load(toScript()), which puts the lead after its line break. */
  loadedIndex(index: number): number {
    const lead = this.lead();
    return lead && index <= lead ? index + 1 : index;
  }

  /** Length of a paragraph's text as drawn: for the first paragraph, with its lead. */
  private textLength(entry: Entry, index: number): number {
    return entry.end - entry.start - 1 + (index === 0 ? entry.start : 0) - (entry.embeds?.length ?? 0);
  }

  /**
   * The body offset of a text offset in a paragraph: just after its line break, plus the offset. In the first
   * paragraph, offsets inside its lead are body offsets as they are, and the rest skip the line break after it.
   */
  private bodyAt(entry: Entry, index: number, offset: number): number {
    const embeds = entry.embeds;
    if (!embeds?.length) {
      const lead = index === 0 ? entry.start : 0;
      return offset < lead ? offset : entry.start + 1 + offset - lead;
    }
    let leadEmbeds = 0;
    if (index === 0) for (const at of embeds) if (at < entry.start) leadEmbeds++;
    const leadText = (index === 0 ? entry.start : 0) - leadEmbeds;
    if (offset < leadText) {
      let pos = offset;
      for (const at of embeds) if (at < entry.start && at <= pos) pos++;
      return pos;
    }
    let pos = entry.start + 1 + (offset - leadText);
    for (const at of embeds) if (at > entry.start && at <= pos) pos++;
    return pos;
  }

  /** The body ranges a text range covers: two in the first paragraph when it spans the line break after the lead. */
  private bodyRanges(entry: Entry, index: number, from: number, to: number): [number, number][] {
    const lead = index === 0 ? entry.start : 0;
    if (from >= lead || to <= lead) return [[this.bodyAt(entry, index, from), this.bodyAt(entry, index, to - 1) + 1]];
    return [[from, lead], [entry.start + 1, entry.start + 1 + to - lead]];
  }

  /**
   * Move the lead to just after the first line break, in the current transaction, so a change to the paragraph
   * structure there (a paragraph above, a split inside the lead, a deletion across the line break) works on plain
   * offsets. The text keeps its formatting and the line break keeps its ID; what is drawn does not change. Only
   * those local edits call it, never the repair: two peers moving the same text at once would each insert a copy.
   */
  absorbLead(): void {
    const lead = this.lead();
    if (!lead) return;
    const runs: { insert: string; attributes: Attributes }[] = [];
    let taken = 0;
    for (const op of this.body.toDelta() as { insert?: unknown; attributes?: Attributes }[]) {
      if (taken >= lead) break;
      if (typeof op.insert !== "string") {
        taken += 1;
        continue;
      }
      // Soft line breaks in the lead are text, and stay soft.
      const part = op.insert.slice(0, lead - taken);
      runs.push({ insert: part, attributes: { ...(op.attributes ?? {}) } });
      taken += part.length;
    }
    // The lead can be a co-writer's typing that is about to follow a move.
    recordLead(this, lead, () => {
      this.body.delete(0, lead);
      this.body.applyDelta([{ retain: 1 }, ...runs]);
    });
  }

  /**
   * Index just the leading breaks. A break keeps its character
   * when typing shifts its line, and the paragraph cache already knows the new offset.
   * Local splits add their new breaks to the same index.
   */
  private indexedBreaks() {
    const cache = this.fresh();
    if (!cache || cache.repeats || cache.embeds) return;
    if (!cache.breaks) {
      const byId = new Map<string, Y.Item>(), byItem = new WeakMap<Y.Item, string>();
      for (let item = this.body._start, at = 0, i = 0; item; item = item.right) {
        if (item.deleted || !item.countable) continue;
        while (i < cache.entries.length && cache.entries[i]!.start < at) i++;
        const line = cache.entries[i];
        if (line?.start === at && item.length === 1 && item.content instanceof Y.ContentString && item.content.str === "\n") {
          byId.set(line.paragraph.id, item);
          byItem.set(item, line.paragraph.id);
        }
        at += item.length;
      }
      cache.breaks = { byId, byItem, offsets: new WeakMap() };
    }
    return cache.breaks;
  }

  /** A live starting point for reading the text at a body offset. */
  bodyCursor(index: number): { item: Y.Item | null; start: number } {
    const restored = this.cache?.restored;
    if (restored && index >= restored.start && index < restored.end && this.fresh()) {
      for (const [item, start] of restored.offsets) {
        if (start > index) break;
        if (start + item.length > index && !item.deleted && Y.getItem(this.ydoc.store, item.id) === item) return { item, start };
      }
    }
    const nearby = nearText(this.body, index);
    if (nearby) return nearby;
    const breaks = index > 0 && this.indexedBreaks();
    if (breaks) for (let i = this.entryAt(index + 1); i >= 0; i--) {
      const { paragraph, start } = this.cache!.entries[i]!;
      const item = breaks.byId.get(paragraph.id);
      // Yjs can merge or split items without a text change.
      if (item && !item.deleted && start <= index && Y.getItem(this.ydoc.store, item.id) === item) return { item, start };
    }
    return { item: this.body._start, start: 0 };
  }

  private readonly lineKeys = new WeakMap<Entry, object>();

  /** Positions strictly inside a line can follow its start while the same
   * characters remain there. A full reread gets new keys even if the text
   * is unchanged, since Undo may have replaced every character ID. */
  linePosition(id: string) {
    const cache = this.fresh();
    if (!cache || cache.repeats || cache.embeds || cache.entries[0]?.start !== 0) return;
    const index = cache.ids.get(id);
    if (index === undefined) return;
    const entry = cache.entries[index]!;
    let key = this.lineKeys.get(entry);
    if (!key) this.lineKeys.set(entry, key = {});
    return { key, start: entry.start + 1, end: entry.end };
  }

  /** The preceding text item. For a cut, the other letters just deleted still count. */
  previousCharacter(item: Y.Item, cut?: Y.Transaction): Y.Item | null {
    let { left } = item;
    const backwards = this.cache?.restored && this.fresh()?.restored?.backwards;
    while (left && !(left.countable && (!left.deleted || cut && Y.isDeleted(cut.deleteSet, left.id)))) {
      const first = backwards?.get(left);
      left = first && Y.getItem(this.ydoc.store, first.id) === first ? first.left : left.left;
    }
    return left;
  }

  /** The position of the first character, or the gap left when the item was deleted. */
  itemStart(item: Y.Item): number | undefined {
    if (item.parent !== this.body) return;
    const restored = this.cache?.restored?.offsets.get(item);
    if (restored !== undefined && !item.deleted && this.fresh()) return restored;
    const breaks = this.indexedBreaks();
    // Review resolves the same characters on every key. Offsets within a line
    // survive edits above it, and an edit to the line replaces its entry.
    const live = !item.deleted && item.countable;
    const prior = live && breaks?.byItem.get(item);
    if (breaks && prior) {
      const i = this.cache!.ids.get(prior);
      if (i !== undefined) {
        const line = this.cache!.entries[i]!;
        const at = breaks.offsets.get(line)?.get(item);
        if (at !== undefined) return line.start + at;
      }
    }
    let offset = 0;
    for (let left: Y.Item | null = item; left; left = left.left) {
      if (left.deleted || !left.countable) continue;
      if (left !== item) offset += left.length;
      const id = breaks?.byItem.get(left);
      if (id && breaks && breaks.byId.get(id) === left) {
        const i = this.cache!.ids.get(id);
        if (i === undefined) continue;
        const line = this.cache!.entries[i]!;
        const at = line.start + offset;
        if (live && item !== left && at < line.end) {
          let positions = breaks.offsets.get(line);
          if (!positions) breaks.offsets.set(line, positions = new WeakMap());
          positions.set(item, offset);
          breaks.byItem.set(item, id);
        }
        return at;
      }
    }
    return offset;
  }

  /** Resolve a shared character ID without following this replica's private Undo links. */
  characterIndex(id: Y.ID, assoc: number): number | undefined {
    return this.indexedCharacter(id, assoc, false);
  }

  /** Local selections follow Undo. Let Yjs follow its private chain of replacement IDs.
   * Ordinary characters only need the nearest indexed paragraph break. */
  absolutePosition(relative: Y.RelativePosition, followUndo = true): Y.AbsolutePosition | null {
    const { item, assoc } = relative;
    if (item) {
      const index = this.indexedCharacter(item, assoc, followUndo);
      if (index !== undefined) return new Y.AbsolutePosition(this.body, index, assoc);
    }
    return Y.createAbsolutePositionFromRelativePosition(relative, this.ydoc, followUndo);
  }

  private indexedCharacter(id: Y.ID, assoc: number, followUndo: boolean): number | undefined {
    const { store } = this.ydoc;
    if (id.clock >= Y.getState(store, id.client)) return;
    const item = Y.getItem(store, id);
    if (!(item instanceof Y.Item) || (followUndo && item.redone)) return;
    const start = this.itemStart(item);
    if (start === undefined || item.deleted || !item.countable) return start;
    return start + (id.clock - item.id.clock) + (assoc < 0 ? 1 : 0);
  }

  /** Tracked insertions usually need just a few words from one line of the shared text. */
  bodySlice(from: number, to: number): string {
    if (from === to) return "";
    const cache = this.fresh();
    if (!cache || cache.embeds || cache.entries[0]?.start !== 0 || from < 0 || to < from ||
      !Number.isInteger(from) || !Number.isInteger(to)) return this.body.toString().slice(from, to);
    // A paragraph owns its leading break. A tracked Return often asks for just that one character.
    let text = "";
    for (let i = this.entryAt(from + 1); i < cache.entries.length; i++) {
      const { start, end, paragraph } = cache.entries[i]!;
      if (start >= to) break;
      if (start >= from) text += "\n";
      if (to > start + 1 && from < end) text += plainText(paragraph.runs).slice(Math.max(0, from - start - 1), to - start - 1);
      if (to <= end) break;
    }
    return text;
  }

  /** The editor holds the selection before every transaction, usually right beside the last edit. */
  relativePosition(index: number, assoc: number): Y.RelativePosition {
    const body = this.body, at = assoc < 0 ? index - 1 : index;
    if (index === body.length && assoc >= 0) return new Y.RelativePosition(null, "body", null, assoc);
    if (at >= 0 && at < body.length) {
      for (let { item, start } = this.bodyCursor(at); item; item = item.right) {
        if (item.deleted || !item.countable) continue;
        if (at < start + item.length) return new Y.RelativePosition(null, "body", Y.createID(item.id.client, item.id.clock + at - start), assoc);
        start += item.length;
      }
    }
    return Y.createRelativePositionFromTypeIndex(body, index, assoc);
  }

  /** The body offset of a text position. With Y.RelativePosition this follows concurrent edits. */
  bodyIndex(at: TextPosition): number {
    const entry = this.locate(at.paragraphId);
    // The end of text with no line break (see readEntries) is the end of the body.
    return Math.min(this.body.length, this.bodyAt(entry, entry.index, Math.max(0, Math.min(at.offset, this.textLength(entry, entry.index)))));
  }

  /** The last cached entry whose line break is before a body offset, or the first. */
  private entryAt(index: number): number {
    const { entries } = this.cache!;
    let low = 0, high = entries.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (entries[mid]!.start < index) low = mid;
      else high = mid - 1;
    }
    return low;
  }

  /** The text position at a body offset. An offset on a paragraph's line break reads as the end of the paragraph before it. */
  positionAt(index: number): TextPosition | null {
    const entries = this.entries();
    if (!entries.length) return null;
    const low = this.entryAt(index), entry = entries[low]!;
    // The first paragraph's lead counts from the start of the body.
    let offset = low > 0 ? index - entry.start - 1 : index <= entry.start ? index : index - 1;
    if (entry.embeds) {
      for (const at of entry.embeds) if (at < index) offset--;
    }
    return { paragraphId: entry.paragraph.id, offset: Math.max(0, Math.min(offset, this.textLength(entry, low))) };
  }

  /** Insert a paragraph at an index and return its ID. Scene headings get a scene ID equal to their own ID. */
  insertParagraph(index: number, init: Omit<Partial<Paragraph>, "runs"> & { type: ElementType; runs?: Run[] }): string {
    const paragraph: Paragraph = { ...init, id: init.id ?? newId(), runs: init.runs ?? [] };
    if (paragraph.type === "sceneHeading") paragraph.sceneId ??= paragraph.id;
    this.ydoc.transact(() => {
      // Lead that this same transaction left with no line break, by deleting the only paragraph (deleteParagraph,
      // as Restore Omitted Scene does), is not a paragraph to give a line break to: it joins the paragraph put in
      // that one's place, at its end, and is the lead of one put after it.
      const left = this.leadLeft !== null && this.leadLeft === this.ydoc._transaction && !!this.entries()[0]?.open;
      if (!left) this.mend();
      // Above the first paragraph its lead stays with it, rather than becoming the new paragraph's text.
      if (index <= 0 && !left) this.absorbLead();
      const entries = this.entries();
      const at = left ? (index <= 0 ? 0 : this.body.length) : index < entries.length ? entries[index]!.start : this.body.length;
      this.body.applyDelta([
        ...(at > 0 ? [{ retain: at }] : []),
        { insert: "\n", attributes: paragraphAttributes(paragraph) },
        ...normalizeRuns(paragraph.runs).flatMap((run) => textInserts(run.text, runAttributes(run))),
      ]);
    });
    return paragraph.id;
  }

  /**
   * Delete a paragraph from its line break to its end. The first paragraph's lead (see readEntries) stays and reads as
   * the start of the next paragraph: it is usually a co-writer's typing, and a program deleting this paragraph (Restore
   * Omitted Scene deleting the OMITTED line, say) has not seen it.
   */
  deleteParagraph(id: string): void {
    this.mend();
    const { start, end, index, entries } = this.locate(id);
    if (index === 0 && start > 0 && entries.length === 1) this.leadLeft = this.ydoc._transaction;
    this.body.delete(start, end - start);
  }

  /** Change a paragraph's element type. The ID stays; a heading's scene ID is kept even if it is retyped and back. */
  setType(id: string, type: ElementType): void {
    this.mend();
    const { start, paragraph, index } = this.locate(id);
    const change: Attributes = { type };
    if (type === "sceneHeading" && paragraph.sceneId === undefined) change.sceneId = id;
    this.ydoc.transact(() => {
      this.body.format(start, 1, change);
      this.patch(index, withAttributes(paragraph, change), 0, true);
    });
  }

  setField<K extends OptionalField>(id: string, field: K, value: Paragraph[K] | undefined): void {
    this.writeField(id, field, value === undefined ? null : structuredClone(value));
  }

  /** Every keystroke before a cut moves it. Undo and scene moves remember each position,
   * so share the immutable XML for equal marks. Public paragraphs still get their own copies. */
  private deletionNode(offset: number, setId: string): XmlNode {
    const key = `${offset}:${setId}`;
    const saved = this.deletionNodes.get(key);
    if (saved) return saved;
    const node: XmlNode = { name: DELETION_NODE, attrs: [["Offset", String(offset)], ["RevisionID", setId]], children: [] };
    node.attrs.forEach(Object.freeze);
    Object.freeze(node.attrs);
    Object.freeze(node.children);
    Object.freeze(node);
    // A cut in an unusually long paragraph can visit thousands of different offsets.
    if (this.deletionNodes.size >= 512) this.deletionNodes.clear();
    this.deletionNodes.set(key, node);
    return node;
  }

  /** Replace the deletion marks without changing any other Final Draft data. */
  setDeletionMarks(id: string, marks: readonly { offset: number; setId: string }[]): void {
    const previous = this.paragraph(id).fdx;
    const kept = previous?.after?.filter(node => node.name !== DELETION_NODE) ?? [];
    const fdx: FdxParagraphExtras = structuredClone({ ...previous, after: kept });
    const after = fdx.after!;
    for (const { offset, setId } of marks) after.push(this.deletionNode(offset, setId));
    if (!after.length) delete fdx.after;
    this.writeField(id, "fdx", Object.keys(fdx).length ? fdx : null);
  }

  private writeField(id: string, field: OptionalField, value: Paragraph[OptionalField] | null): void {
    this.mend();
    const { start, paragraph, index } = this.locate(id);
    const change = { [field]: value };
    this.ydoc.transact(() => {
      this.body.format(start, 1, change);
      this.patch(index, withAttributes(paragraph, change), 0);
    });
  }

  /** Insert text, continuing the formatting of the character before it unless marks say otherwise. */
  insertText(id: string, offset: number, text: string, marks: Marks = {}): void {
    const attributes: Attributes = {};
    if (offset > 0) {
      const [before] = cutRuns(this.locate(id).paragraph.runs, offset - 1, offset);
      if (before) Object.assign(attributes, runAttributes(before));
    }
    for (const [mark, on] of Object.entries(marks)) {
      if (on) attributes[mark] = true;
      else delete attributes[mark];
    }
    this.insertFormatted(id, offset, text, attributes);
  }

  /** Insert text with exactly these run attributes. */
  insertFormatted(id: string, offset: number, text: string, attributes: Attributes): void {
    this.mend();
    const entry = this.locate(id);
    const { paragraph, index } = entry;
    if (offset < 0 || offset > this.textLength(entry, index)) throw new RangeError("Offset is outside the paragraph.");
    if (!text) return;
    const at = this.bodyAt(entry, index, offset);
    this.ydoc.transact(() => {
      this.body.applyDelta([...(at > 0 ? [{ retain: at }] : []), ...textInserts(text, attributes)]);
      const runs = [...cutRuns(paragraph.runs, 0, offset), toRun(text, attributes), ...cutRuns(paragraph.runs, offset)];
      this.patch(index, { ...paragraph, runs }, text.length);
    });
  }

  /** Restore a formatted range at body offsets. Callers verify the range and IDs against the live document. */
  replaceFragment(from: number, to: number, fragment: BodyFragment): void {
    this.replaceFragments([{ from, to, fragment }]);
  }

  /** Replace separate passages specified in reading order. Applying them
   * backwards keeps all offsets relative to the original document. */
  replaceFragments(parts: readonly { from: number; to: number; fragment: BodyFragment }[]): void {
    if (!parts.length) return;
    const edits = parts.map(({ from, to, fragment }, i) => {
      if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from ||
        to > this.body.length || i > 0 && parts[i - 1]!.to >= from) throw new RangeError("The text is no longer in this script.");
      const delta: { insert: string; attributes: Attributes }[] = [];
      const append = (runs: Run[]) => {
        for (const run of runs) for (const part of textInserts(run.text, runAttributes(run))) delta.push(part);
      };
      append(fragment.runs);
      for (const paragraph of fragment.paragraphs) {
        delta.push({ insert: "\n", attributes: paragraphAttributes(paragraph) });
        append(paragraph.runs);
      }
      return { from, to, delta };
    });
    this.ydoc.transact(transaction => {
      const cache = this.fresh();
      const write = ({ from, to, delta }: typeof edits[number]) => {
        if (from < to) this.body.delete(from, to - from);
        if (delta.length) this.body.applyDelta(from ? [{ retain: from }, ...delta] : delta);
      };
      if (edits.length === 1) write(edits[0]!);
      else replaceBackwards(this.body, transaction, edits, write);
      // Review needs the new positions before this transaction ends.
      // A split, join or unusual document can still rebuild from the text.
      if (!cache || cache.embeds || cache.repeats || cache.entries[0]?.start !== 0 || parts.some(p => p.fragment.paragraphs.length)) return;
      const changes = edits.map(({ from, to, delta }) => ({
        from, to, runs: delta.map(part => toRun(part.insert, part.attributes)),
      }));
      if (!this.patchPassages(cache, changes)) cache.clock = -1;
    });
  }

  deleteText(id: string, offset: number, length: number): void {
    this.mend();
    const entry = this.locate(id);
    const { paragraph, index } = entry;
    const size = this.textLength(entry, index);
    const at = Math.min(Math.max(0, offset), size);
    const count = Math.max(0, Math.min(length, size - at));
    if (!count) return;
    this.ydoc.transact(() => {
      for (const [from, to] of this.bodyRanges(entry, index, at, at + count).reverse()) this.body.delete(from, to - from);
      const runs = [...cutRuns(paragraph.runs, 0, at), ...cutRuns(paragraph.runs, at + count)];
      this.patch(index, { ...paragraph, runs }, -count);
    });
  }

  /**
   * Replace text inside one paragraph. The new text keeps the formatting of the text it replaces (its first
   * character), so a corrected word stays bold or italic, also at the start of the paragraph. Replacing nothing
   * is an insert, which continues the text before it.
   */
  replaceText(id: string, from: number, to: number, text: string): void {
    const { paragraph } = this.locate(id);
    const length = plainText(paragraph.runs).length;
    const a = Math.max(0, Math.min(from, length)), b = Math.max(a, Math.min(to, length));
    if (b === a) return this.insertText(id, a, text);
    const [first] = cutRuns(paragraph.runs, a, a + 1);
    this.ydoc.transact(() => {
      this.deleteText(id, a, b - a);
      this.insertFormatted(id, a, text, first ? runAttributes(first) : {});
    });
  }

  /**
   * Give a paragraph, or the part of it between two offsets, new wording, replacing only the words that differ, so the
   * formatting, inline notes and revision marks on the rest stay. Neighboring changed words are replaced together when
   * they are formatted alike.
   */
  rewriteText(id: string, text: string, start = 0, end = Infinity): void {
    const { runs } = this.locate(id).paragraph, base = plainText(runs);
    interface Edit { from: number; to: number; text: string }
    const edits: Edit[] = [];
    let at = start, open: Edit | undefined;
    for (const { op, text: part } of diffWords(base.slice(start, end), text)) {
      if (op === "equal") open = undefined;
      else {
        if (!open) edits.push(open = { from: at, to: at, text: "" });
        if (op === "insert") open.text += part;
        else open.to += part.length;
      }
      if (op !== "insert") at += part.length;
    }
    const joined: Edit[] = [];
    for (const edit of edits) {
      const last = joined.at(-1), gap = last ? base.slice(last.to, edit.from) : "";
      if (last && last.to > last.from && edit.to > edit.from && !gap.trim() && cutRuns(runs, last.from, edit.to).length === 1) {
        last.text += gap + edit.text;
        last.to = edit.to;
      } else joined.push(edit);
    }
    this.ydoc.transact(() => {
      // From the end backwards, so the offsets before stay valid.
      for (const edit of joined.reverse()) {
        let { from, to, text: insert } = edit;
        // A word formatted in parts, or with a note right against it, keeps the letters that stay.
        if (cutRuns(runs, from, to).length > 1) {
          const span = changedSpan(base.slice(from, to), insert);
          [from, to, insert] = [from + span.from, from + span.to, span.text];
        }
        const [before] = cutRuns(runs, from - 1, from), [after] = cutRuns(runs, from, from + 1);
        if (from === to && before?.note && !after?.note) this.insertFormatted(id, from, insert, runAttributes({ ...before, note: undefined }));
        else this.replaceText(id, from, to, insert);
      }
    });
  }

  /** Make a paragraph read exactly like `target`, changing only what differs, so places tied to the rest stay. */
  matchParagraph(id: string, target: Paragraph): void {
    this.ydoc.transact(() => {
      if (this.paragraph(id).type !== target.type) this.setType(id, target.type);
      for (const field of OPTIONAL_FIELDS) if (!equalValue(this.paragraph(id)[field], target[field])) this.setField(id, field, target[field]);
      this.rewriteText(id, plainText(target.runs));
      for (let at = 0, length = 0; at < plainText(target.runs).length; at += length) {
        const now = cutRuns(this.paragraph(id).runs, at)[0]!, then = cutRuns(target.runs, at)[0]!;
        const old = runAttributes(now), next = runAttributes(then);
        length = Math.min(now.text.length, then.text.length);
        if (!equalValue(old, next)) this.formatRuns(id, at, length, { ...Object.fromEntries(Object.keys(old).map((key) => [key, null])), ...next } as Record<string, string | true | null>);
      }
    });
  }

  /** Set or clear marks on a range of one paragraph. Pass false to clear a mark. */
  format(id: string, offset: number, length: number, marks: Marks): void {
    this.formatRuns(id, offset, length, Object.fromEntries(Object.entries(marks).map(([mark, on]) => [mark, on ? true : null])));
  }

  /**
   * Set or clear (null) run attributes on a range of one paragraph: a mark, "styleExtra", "note", or an FDX
   * attribute as "fdx:<name>" (fdx:RevisionID marks revised text). The paragraph list is patched, not re-read.
   */
  formatRuns(id: string, offset: number, length: number, attributes: Record<string, string | true | null>): void {
    this.mend();
    this.ydoc.transact(() => {
      const entry = this.locate(id);
      const { paragraph, index } = entry;
      const size = this.textLength(entry, index);
      let start = Math.max(0, offset), end = Math.min(start + length, size);
      if (!(end > start)) return;
      // Even a no-op format can split a Yjs string. Splitting a surrogate pair replaces both
      // halves locally without sending a change, so include the whole character at either edge.
      const text = plainText(paragraph.runs);
      if (start > 0 && text.codePointAt(start - 1)! > 0xffff) start--;
      if (text.codePointAt(end - 1)! > 0xffff) end++;
      const change = (run: Run) => toRun(run.text, { ...runAttributes(run), ...attributes });
      for (const [from, to] of this.bodyRanges(entry, index, start, end)) this.body.format(from, to - from, { ...attributes });
      const runs = [...cutRuns(paragraph.runs, 0, start), ...cutRuns(paragraph.runs, start, end).map(change), ...cutRuns(paragraph.runs, end)];
      this.patch(index, { ...paragraph, runs }, 0);
    });
  }

  /**
   * Split a paragraph at a text offset (the Return key). The text before the offset keeps the paragraph
   * and its ID; the rest becomes a new paragraph, whose ID is returned. At offset 0 an empty paragraph
   * is inserted above instead, so the existing text keeps its ID.
   */
  splitParagraph(id: string, offset: number, type?: ElementType): string {
    this.mend();
    return this.ydoc.transact(() => {
      const entry = this.locate(id);
      const { start, end, index, paragraph } = entry;
      // At or inside the first paragraph's lead, the lead joins the text after the line break first, so the split
      // falls where it is drawn and the text before it keeps the line break.
      if (index === 0 && start > 0 && offset <= start) {
        this.absorbLead();
        return this.splitParagraph(id, offset, type);
      }
      const dual = paragraph.dual ? { dual: paragraph.dual } : {};
      const created = newId();
      const attributes: Attributes = { id: created, type: type ?? paragraph.type, ...structuredClone(dual) };
      if (attributes.type === "sceneHeading") attributes.sceneId = created;
      const at = offset === 0 && end > start + 1 ? start : this.bodyAt(entry, index, Math.max(0, offset));
      this.editBreak(index, Math.min(at, end), attributes);
      return created;
    });
  }

  /**
   * Join a paragraph onto the one before it (Backspace at the start). The earlier paragraph keeps its ID
   * and type, unless it is empty, in which case it is removed and this paragraph keeps its own.
   * Returns the ID that remains. Only a line break is deleted, so concurrent edits survive.
   */
  mergeWithPrevious(id: string): string {
    return this.ydoc.transact(() => {
      const { index, entries, start } = this.locate(id);
      if (index === 0) return id;
      const previous = entries[index - 1]!;
      // Empty: no text after its line break, nor (the first paragraph) a lead before it.
      if (previous.end === previous.start + 1 && !(index === 1 && previous.start > 0)) {
        this.editBreak(index - 1, previous.start);
        return id;
      }
      this.editBreak(index - 1, start);
      return previous.paragraph.id;
    });
  }

  /**
   * Delete everything from one text position to another, across paragraphs (a selection deleted with
   * Backspace, cut, or typing over it). The paragraph at `from` keeps its ID and type and takes the
   * text after `to`; the paragraphs in between go. From the start of one paragraph to the start of a later
   * one, whole paragraphs go and the later one stays as it is, so a deleted scene does not hand its number
   * to the next. Returns where the range was. Only characters and line breaks are deleted, so a
   * co-writer's concurrent typing outside the range survives, and typing inside it is kept.
   */
  deleteRange(from: TextPosition, to: TextPosition): TextPosition {
    this.mend();
    let a = this.bodyIndex(from), b = this.bodyIndex(to);
    if (b < a) ([a, b] = [b, a], [from, to] = [to, from]);
    if (from.offset === 0 && to.offset === 0 && from.paragraphId !== to.paragraphId) {
      this.ydoc.transact(() => {
        if (this.indexOf(from.paragraphId) === 0) this.absorbLead();
        const { start } = this.locate(from.paragraphId);
        this.body.delete(start, this.locate(to.paragraphId).start - start);
      });
      return to;
    }
    const lead = this.lead();
    // A range that ends at the end of the first paragraph's lead stops before the line break after it.
    if (lead && b === lead + 1) b = lead;
    // From the lead across that line break: the lead moves after the line break first, so the line break, which
    // holds the paragraph's ID and type, is not deleted.
    if (lead && a < lead && b > lead) {
      this.ydoc.transact(() => {
        this.absorbLead();
        this.deleteRange(from, to);
      });
      return from;
    }
    if (b > a) this.body.delete(a, b - a);
    return from;
  }

  /**
   * Insert whole paragraphs at a caret (paste). In the middle of a paragraph it is split first and the
   * new paragraphs go between the halves; at its start they go above it and at its end below. An empty
   * paragraph is replaced by the first new one, keeping its own ID. The copies get new paragraph, scene
   * and dual-dialogue IDs and lose scene numbers, so pasting twice never repeats an ID. Returns the IDs
   * of the paragraphs holding the inserted text, in order.
   */
  insertParagraphsAt(at: TextPosition, paragraphs: readonly Paragraph[]): string[] {
    if (!paragraphs.length) return [];
    const blocks = new Map<string, string>();
    const copies = paragraphs.map((paragraph) => freshCopy(paragraph, blocks));
    const ids: string[] = [];
    this.ydoc.transact(() => {
      this.mend();
      if (this.indexOf(at.paragraphId) === 0) this.absorbLead();
      const { start, end, paragraph } = this.locate(at.paragraphId);
      const length = end - start - 1;
      const offset = Math.max(0, Math.min(at.offset, length));
      let point: number;
      if (length === 0) {
        const first = copies.shift()!;
        const change: Attributes = { type: first.type };
        for (const field of OPTIONAL_FIELDS) change[field] = first[field] === undefined ? null : structuredClone(first[field]);
        change.sceneId = first.type === "sceneHeading" ? (paragraph.sceneId ?? paragraph.id) : null;
        this.body.format(start, 1, change);
        // Clearing fields can delete formatting only, which the cache's stamp does not see.
        if (this.cache) this.cache.clock = -1;
        const runs = normalizeRuns(first.runs);
        if (runs.length) this.body.applyDelta([{ retain: start + 1 }, ...runs.flatMap((run) => textInserts(run.text, runAttributes(run)))]);
        ids.push(paragraph.id);
        point = start + 1 + plainText(runs).length;
      } else if (offset === 0) point = start;
      else if (offset === length) point = end;
      else {
        this.splitParagraph(paragraph.id, offset);
        point = start + 1 + offset;
      }
      if (!copies.length) return;
      this.body.applyDelta([
        ...(point > 0 ? [{ retain: point }] : []),
        ...copies.flatMap((copy) => [
          { insert: "\n", attributes: paragraphAttributes(copy) },
          ...normalizeRuns(copy.runs).flatMap((run) => textInserts(run.text, runAttributes(run))),
        ]),
      ]);
      ids.push(...copies.map((copy) => copy.id));
    });
    return ids;
  }

  /** Hear about each ID repair this copy makes, to tell the writer that a scene or paragraph is now there twice. */
  onRepair(listener: (report: RepairReport) => void): () => void {
    this.repairListeners.add(listener);
    return () => this.repairListeners.delete(listener);
  }

  /**
   * Give every later copy of a paragraph ID, every line break without an ID and every heading repeating a scene ID a
   * new ID made from its line break's Yjs character ID (see the top of this file). Nothing is deleted. Runs by itself
   * after transactions that can repeat or drop an ID; returns how many paragraphs changed. While part of an update is
   * missing it changes none, and runs once that is there.
   */
  repairDuplicates(): number {
    if (this.isWaiting) {
      this.owe({ ids: true });
      return 0;
    }
    const report: RepairReport = { copies: [], headings: [], missing: 0 };
    let changed = 0;
    this.entries();
    if (this.cache!.embeds) this.stripEmbeds();
    // An ID made from a line break can already be on another paragraph, carried there by a move of an earlier
    // repaired copy; that paragraph gives it up on the next pass (keeperOf). Made IDs never repeat otherwise.
    // A format() that only removes format markers moves neither clock nor length, and beforeObserverCalls for a
    // transaction opened inside afterTransaction waits until afterTransaction finishes, so mark the cache stale
    // after each pass.
    const limit = Math.max(4, this.entries().length + 2);
    for (let pass = 0; pass < limit; pass++) {
      const entries = this.entries();
      if (!this.cache!.repeats) break;
      const changes = this.idChanges(entries, report);
      if (!changes.length) break;
      let mutated = false;
      this.ydoc.transact((transaction) => {
        for (const { start, attributes } of changes) this.body.format(start, 1, attributes);
        for (const [copy, original] of report.scenes ?? []) if (!this.sceneCopies.has(copy)) this.sceneCopies.set(copy, original);
        mutated = (transaction.changed as Map<unknown, unknown>).has(this.body);
      }, REPAIR_ORIGIN);
      if (this.cache) this.cache.clock = -1;
      changed += changes.length;
      if (!mutated) break;
    }
    if (changed) for (const listener of this.repairListeners) listener(report);
    return changed;
  }

  private idChanges(entries: readonly Entry[], report: RepairReport): { start: number; attributes: Attributes }[] {
    const groups = new Map<string, Entry[]>();
    for (const entry of entries) {
      const list = groups.get(entry.paragraph.id);
      if (list) list.push(entry);
      else groups.set(entry.paragraph.id, [entry]);
    }
    const renamed = new Set<Entry>();
    for (const [id, list] of groups) {
      if (!id) list.forEach((entry) => renamed.add(entry));
      else if (list.length > 1) for (const entry of list) renamed.add(entry);
    }
    const scenes = new Map<string, Entry[]>();
    for (const entry of entries) {
      const { type, sceneId } = entry.paragraph;
      if (type !== "sceneHeading" || sceneId === undefined) continue;
      const list = scenes.get(sceneId);
      if (list) list.push(entry);
      else scenes.set(sceneId, [entry]);
    }
    for (const list of scenes.values()) if (list.length > 1) for (const entry of list) renamed.add(entry);
    // The characters of every line break involved, in one walk of the text.
    const breaks = this.lineBreaks((groups.has("") ? entries : [...renamed]).map((entry) => entry.start));
    // Two Undos can interleave the ID markers of adjacent lines. The first reads the second's ID. The
    // second can read none, or already have its ID back from a peer. Restore the first's own unused ID
    // before deciding which lines are actually copies.
    if (breaks.size) {
      const original = (entry: Entry) => {
        const at = breaks.get(entry.start);
        return at && insertedWith(this.ydoc, at, "id");
      };
      // A co-writer can have deleted a heading's own ID marker with the heading, while Undo here brought the heading
      // back. It then reads the ID of the line after it, but its scene ID is still the ID it had.
      const sceneIdOf = ({ paragraph: { id, type, sceneId } }: Entry) =>
        type === "sceneHeading" && sceneId !== id && scenes.get(sceneId!)?.length === 1 ? sceneId : undefined;
      const claimed = new Set([...renamed].map(original));
      const restored = new Map<number, string>(), used = new Set(groups.keys());
      for (const id of claimed) if (id) {
        for (const holder of groups.get(id) ?? []) {
          const own = original(holder) ?? sceneIdOf(holder);
          if (own && !used.has(own)) {
            restored.set(holder.start, own);
            used.add(own);
          }
        }
      }
      if (restored.size) return [...restored].map(([start, id]) => ({ start, attributes: { id } }));
    }
    const made = new Map([...breaks].map(([start, { client, clock }]) => [start, idFromItem(client, clock)]));
    // Where mend() added one of the line breaks, for text that had this ID, the last holds that text and keeps the
    // ID, and the "mend" attribute goes from the others (see the top of this file).
    const mended = (list: Entry[], id: string) => list.some((entry) => entry.mended === id);
    const keeperOf = (list: Entry[], id: string) => list.find((entry) => made.get(entry.start) === id) ?? (mended(list, id) ? list.at(-1)! : list[0]!);
    const settled = new Set<Entry>();
    const nextIds = new Map<Entry, string>();
    for (const [id, list] of groups) {
      if (id && list.length < 2) continue;
      const keeper = id ? keeperOf(list, id) : undefined;
      if (id && mended(list, id)) for (const entry of list) if (entry !== keeper && entry.mended !== undefined) settled.add(entry);
      for (const entry of list) {
        const own = id || !made.has(entry.start) ? undefined : insertedWith(this.ydoc, breaks.get(entry.start)!, "id");
        const fresh = own && !groups.has(own) ? own : made.get(entry.start);
        if (entry !== keeper && fresh && fresh !== id) nextIds.set(entry, fresh);
      }
    }
    // A heading with a new ID takes it as its scene ID. Of the other headings sharing a scene ID, the one whose
    // paragraph ID it is keeps it (or the first), and the rest take their own paragraph ID.
    const nextScenes = new Map<Entry, string>();
    for (const [sceneId, list] of scenes) {
      const staying = list.filter((entry) => !nextIds.has(entry));
      if (list.length < 2 || staying.length < 2) continue;
      const keeper = staying.find((entry) => entry.paragraph.id === sceneId) ?? staying[0]!;
      for (const entry of staying) {
        const own = entry.paragraph.id && entry.paragraph.id !== sceneId ? entry.paragraph.id : made.get(entry.start);
        if (entry !== keeper && own) nextScenes.set(entry, own);
      }
    }
    // One Mac can give a heading back its ID while another one names it as a copy. The heading that keeps the ID
    // takes the scene ID back too, or no line would have it once the copies are renamed.
    for (const [id, list] of groups) {
      const keeper = list.length > 1 ? list.find((entry) => !nextIds.has(entry)) : undefined;
      if (!id || keeper?.paragraph.type !== "sceneHeading" || keeper.paragraph.sceneId === id || keeper.paragraph.sceneId !== made.get(keeper.start)) continue;
      if (scenes.get(id)?.every((entry) => entry.paragraph.id === id && nextIds.has(entry))) nextScenes.set(keeper, id);
    }
    // A paragraph that lost its type takes it from another copy of itself, or from its structure (see the top of
    // this file). Every peer reads the same text, so every peer sets the same type.
    const types = new Map<Entry, ElementType>();
    for (const entry of entries) {
      if (!entry.untyped) continue;
      const { id, sceneId } = entry.paragraph;
      const copy = (id && groups.get(id)?.find((other) => !other.untyped)) || (sceneId !== undefined && scenes.get(sceneId)?.find((other) => !other.untyped)) || undefined;
      const type = copy ? copy.paragraph.type : structuralType(entry.paragraph);
      if (type) types.set(entry, type);
    }
    const changes: { start: number; attributes: Attributes }[] = [];
    for (const entry of entries) {
      const { paragraph } = entry;
      const attributes: Attributes = {};
      const type = types.get(entry);
      if (type) {
        attributes.type = type;
        report.types = (report.types ?? 0) + 1;
      }
      if (settled.has(entry)) attributes.mend = null;
      const id = nextIds.get(entry);
      if (id !== undefined) {
        attributes.id = id;
        const heading = (type ?? paragraph.type) === "sceneHeading";
        const keepsScene = id !== made.get(entry.start) && paragraph.sceneId !== undefined;
        if (heading && !keepsScene || (paragraph.sceneId !== undefined && paragraph.sceneId === paragraph.id)) attributes.sceneId = id;
        if (paragraph.id) {
          report.copies.push(id);
          if (heading) {
            report.headings.push(plainText(paragraph.runs));
            (report.scenes ??= []).push([id, paragraph.id]);
          }
        } else report.missing++;
      }
      const sceneId = nextScenes.get(entry);
      if (sceneId !== undefined) attributes.sceneId = sceneId;
      if (Object.keys(attributes).length) changes.push({ start: entry.start, attributes });
    }
    return changes;
  }

  /** A split or Undo can put a line between another heading and its markers, or lose its type. */
  private keepLineFields({ beforeState, deleteSet, moves }: Arrived): void {
    const entries = this.entries(), check = entries.filter(({ untyped, paragraph: p }) => untyped || p.type !== "sceneHeading" && p.sceneId !== undefined);
    const breaks = this.lineBreaks(check.map(entry => entry.start));
    // Read all of them before writing: ending a marker on one line resumes it on the next.
    const crossed = check.filter(({ start, paragraph }) => {
      const at = breaks.get(start);
      return at && paragraph.sceneId !== undefined && sceneIdForAnotherLine(this.ydoc, at);
    });
    for (const { start } of crossed) this.body.format(start, 1, { sceneId: null });
    const old = (id: Y.ID) => id.clock < (beforeState.get(id.client) ?? 0);
    let omitted: DeleteSet | undefined, moved: DeleteSet | undefined;
    for (const { start, untyped, paragraph: { id } } of check) {
      const at = breaks.get(start);
      if (!at) continue;
      // Only the writer of a surviving break restores its previous type, and only if none remains.
      if (!untyped || at.client !== this.ydoc.clientID) continue;
      const line = Y.getItem(this.ydoc.store, at);
      for (let item = line.left; item; item = item.left) {
        if (!(item.content instanceof Y.ContentFormat) || item.content.key !== "type" || !old(item.id)) continue;
        if (item.deleted && !Y.isDeleted(deleteSet, item.id)) continue;
        // A deletion can arrive before the replacement in a deliberate type change. Restore
        // a deleted marker only when the other writer omitted this Undo's original line, or
        // moved it and cut the copy. A copy that is still there has the type (see idChanges).
        if (item.deleted) {
          const hasCopy = entries.some(entry => entry.start !== start && entry.paragraph.id === id);
          const taken = hasCopy ? omitted ??= deleteSetOf(moves().flatMap(move => move.copy ? [] : move.chars)) : moved ??= deleteSetOf(moves().flatMap(move => move.chars));
          if (!line.rightOrigin || !Y.isDeleted(taken, line.rightOrigin)) break;
        }
        const type: unknown = item.content.value;
        if (isElementType(type)) this.body.format(start, 1, { type });
        break;
      }
    }
  }

  /** Two Macs that hadn't met can each have renamed the copy that the other one kept. The line that had the ID here takes it back if no line has it now. */
  private takeBackIds({ beforeState, afterState }: Arrived): void {
    const { store } = this.ydoc, renamed = new Map<string, Y.ID>();
    for (const [client, to] of afterState) {
      const from = beforeState.get(client) ?? 0, structs = to > from ? store.clients.get(client)! : [];
      for (let index = structs.length && Y.findIndexSS(structs, from); index < structs.length; index++) {
        let item: Y.Item | null = structs[index] as Y.Item;
        if (item.deleted || !(item.content instanceof Y.ContentFormat) || item.content.key !== "id" || item.parent !== this.body) continue;
        const { value } = item.content;
        while (item && (item.deleted || !item.countable)) item = item.right;
        if (item && item.id.clock < (beforeState.get(item.id.client) ?? 0) && idFromItem(item.id.client, item.id.clock) === value as unknown) renamed.set(value as unknown as string, item.id);
      }
    }
    this.restoreNames(renamed);
  }

  /** A repair can name each of two restored breaks after the other one. The writer
   * keeping a break still has its original markers in Undo, even after the rename. */
  reclaimRestoredIds(pairs: readonly Unwanted[]): void {
    const { store, clientID } = this.ydoc, renamed = new Map<string, Y.ID>();
    for (const [[client, clock], kept] of pairs) {
      if (!kept || kept[0] !== clientID || kept[2] !== 1) continue;
      const line = Y.getItem(store, Y.createID(kept[0], kept[1]));
      if (!line.deleted && line.content instanceof Y.ContentString && line.content.str === "\n"
        && line.rightOrigin && Y.compareIDs(line.rightOrigin, Y.getItem(store, Y.createID(client, clock)).rightOrigin))
        renamed.set(idFromItem(kept[0], kept[1]), line.id);
    }
    this.restoreNames(renamed, true);
  }

  private restoreNames(renamed: Map<string, Y.ID>, includeDeleted = false): void {
    if (!renamed.size) return;
    const entries = this.entries(), ids = new Set(entries.map(({ paragraph }) => paragraph.id));
    const scenes = new Set(entries.map(({ paragraph }) => paragraph.sceneId));
    for (const { start, paragraph: { id, sceneId } } of entries) {
      // One Mac's ID and the other one's scene ID.
      if (sceneId !== undefined && sceneId !== id && renamed.has(sceneId) && !scenes.has(id)) this.body.format(start, 1, { sceneId: id });
      const at = renamed.get(id), own = at && insertedWith(this.ydoc, at, "id", includeDeleted);
      if (own && !ids.has(own)) this.body.format(start, 1, { id: own, ...(sceneId === id ? { sceneId: insertedWith(this.ydoc, at, "sceneId", includeDeleted) ?? own } : {}) });
    }
  }

  /** The line break character at each of these body offsets; offsets that hold no line break are left out. */
  private lineBreaks(starts: number[]): Map<number, Y.ID> {
    const out = new Map<number, Y.ID>();
    if (!starts.length) return out;
    const wanted = [...new Set(starts)].sort((a, b) => a - b);
    let next = 0;
    let index = 0;
    for (let item = this.body._start; item && next < wanted.length; item = item.right) {
      if (item.deleted || !item.countable) continue;
      const end = index + item.length;
      while (next < wanted.length && wanted[next]! < end) {
        const at = wanted[next++]!;
        if (item.content instanceof Y.ContentString && item.content.str[at - index] === "\n") out.set(at, Y.createID(item.id.client, item.id.clock + at - index));
      }
      index = end;
    }
    return out;
  }

  /** Problems that would break ID-based links: missing or duplicate paragraph IDs and duplicate scene IDs. */
  validate(): string[] {
    const problems: string[] = [];
    const ids = new Set<string>();
    const scenes = new Set<string>();
    this.entries().forEach(({ paragraph }, index) => {
      const id = paragraph.id;
      if (!id) problems.push(`Paragraph ${index + 1} has no ID.`);
      else if (ids.has(id)) problems.push(`Paragraph ${index + 1} repeats ID ${id}.`);
      else ids.add(id);
      if (paragraph.type === "sceneHeading" && paragraph.sceneId !== undefined) {
        if (scenes.has(paragraph.sceneId)) problems.push(`Paragraph ${index + 1} repeats scene ID ${paragraph.sceneId}.`);
        scenes.add(paragraph.sceneId);
      }
    });
    return problems;
  }
}
