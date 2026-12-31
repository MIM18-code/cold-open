// The note being written in the Notes panel. It lives outside React, one per open script, so switching panels or
// clicking into the script never loses the words. Save, Close and opening another script write it (app.onFlush).
import { changeScriptNote, NON_PRINTING, plainText, resolveTextAnchor, scriptNotes, textBetween, type ScreenplayDoc, type TextAnchorRef, type TextPosition } from "@screenplay/engine";
import * as Y from "yjs";
import { app } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import type { DocumentSession } from "../../core/session.ts";
import { collab } from "../collab/index.tsx";
import { rememberOwn } from "../quick-notes/tray.ts";
import type { NoteItem } from "./notes.ts";
import { anchorAt, createRecord, deleteRecord, putRecord, records, type ProjectRecord } from "./records.ts";

export interface Range { from: TextPosition; to: TextPosition }
interface Fields { title: string; text: string; author: string; color: string; pin: TextAnchorRef | null }
/** Where the words are kept: a script note by its key, or a record. */
type Stored = { script: string } | { record: ProjectRecord };

export interface NoteDraft extends Fields {
  id: string;
  kind: ProjectRecord["kind"];
  /** A new note that isn't pinned: kept as a record. Pinned new notes are script notes. */
  general: boolean;
  /** Started as new, so the panel shows it apart from the list. */
  fresh: boolean;
  /** For a new record: everything but its words. */
  base: ProjectRecord | null;
  stored: Stored | null;
  repinned: boolean;
  /** What Cancel puts back when a file save already wrote the words. */
  original: Fields & { record?: ProjectRecord };
  /** The fields as last written or opened. */
  saved: string;
  written: boolean;
  error: string;
  focusTick: number;
}

/** The color Cold Open gives a new script note. */
export const NOTE_COLOR = "#4a4a9090e2e2";
const drafts = new WeakMap<DocumentSession, NoteDraft>();
const listeners = new Set<() => void>();
let revision = 0;

/** Tell the panel that notes or the draft changed, so it doesn't wait for its typing delay. */
export function notesChanged(): void {
  revision++;
  for (const listener of listeners) listener();
}
export const subscribeNotes = (listener: () => void): (() => void) => (listeners.add(listener), () => listeners.delete(listener));
export const notesRevision = (): number => revision;
export const draftOf = (session: DocumentSession): NoteDraft | undefined => drafts.get(session);

export function pinRange(doc: ScreenplayDoc, { from, to }: Range): TextAnchorRef {
  const quote = textBetween(doc, from, to);
  const at = (position: TextPosition, side: number) => Array.from(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(doc.body, doc.bodyIndex(position), side)));
  return { start: at(from, 1), end: at(to, quote ? -1 : 1), quote, startParagraph: from.paragraphId, endParagraph: to.paragraphId };
}

/** The passage a new note goes on: the selection, else the caret's paragraph. Null without a printed line to pin to. */
export function selectedRange(session: DocumentSession): Range | null {
  const { doc } = session, selection = app.editor?.getSelection();
  if (selection && doc.has(selection.anchor.paragraphId) && doc.has(selection.head.paragraphId)) {
    let [from, to] = [selection.anchor, selection.head].sort((a, b) => doc.indexOf(a.paragraphId) - doc.indexOf(b.paragraphId) || a.offset - b.offset) as [TextPosition, TextPosition];
    // Selecting a whole line usually ends at the start of the next one, which isn't part of the passage.
    if (to.offset === 0 && to.paragraphId !== from.paragraphId) {
      const before = doc.paragraphs()[doc.indexOf(to.paragraphId) - 1]!;
      to = { paragraphId: before.id, offset: plainText(before.runs).length };
    }
    if (from.paragraphId !== to.paragraphId || from.offset !== to.offset) {
      return printed(doc, from) && printed(doc, to) ? { from, to } : null;
    }
  }
  const id = selection?.head.paragraphId ?? app.editor?.currentParagraphId();
  if (!id || !doc.has(id) || !printed(doc, { paragraphId: id, offset: 0 })) return null;
  return { from: { paragraphId: id, offset: 0 }, to: { paragraphId: id, offset: plainText(doc.paragraph(id).runs).length } };
}
const printed = (doc: ScreenplayDoc, at: TextPosition) => !NON_PRINTING.has(doc.paragraph(at.paragraphId).type);

const fields = ({ title, text, author, color, pin }: Fields): Fields => ({ title, text, author, color, pin });
const mark = (draft: NoteDraft) => JSON.stringify([draft.title, draft.text, draft.author, draft.color, draft.general, draft.repinned && draft.pin]);
export const draftChanged = (draft: NoteDraft): boolean => mark(draft) !== draft.saved;
/** Bookmarks and cuts can stand without words; a note or an alternative can't. */
export const draftReady = (draft: NoteDraft): boolean => draft.kind === "bookmark" || draft.kind === "cut" || !!draft.text.trim();

/** Open a draft. One already open is saved first, or kept (and shown) when it can't be. False when it was kept. */
function open(session: DocumentSession, draft: Omit<NoteDraft, "id" | "original" | "saved" | "written" | "error" | "focusTick" | "repinned">): boolean {
  const previous = drafts.get(session);
  if (previous && draftChanged(previous) && draftReady(previous) && !write(session, previous)) {
    previous.focusTick++;
    notesChanged();
    return false;
  }
  const next: NoteDraft = { ...draft, id: crypto.randomUUID(), repinned: false, original: { ...fields(draft), ...(draft.stored && "record" in draft.stored ? { record: draft.stored.record } : {}) }, saved: "", written: false, error: "", focusTick: 0 };
  next.saved = mark(next);
  drafts.set(session, next);
  notesChanged();
  return true;
}

/** Start a note on the selection or the caret's paragraph. Without either it starts as a general note. */
export function draftNote(session: DocumentSession): boolean {
  const current = drafts.get(session);
  if (current?.fresh && current.kind === "note" && !current.base) {
    current.focusTick++;
    notesChanged();
    return true;
  }
  const range = selectedRange(session);
  return open(session, { kind: "note", general: !range, fresh: true, base: null, stored: null, title: "", text: "", author: collab.name, color: NOTE_COLOR, pin: range && pinRange(session.doc, range) });
}

/** Write a prepared record in the panel: a bookmark, an alternative or a reply. */
export function draftRecord(session: DocumentSession, record: ProjectRecord): boolean {
  return open(session, { kind: record.kind, general: true, fresh: true, base: record, stored: null, title: record.title, text: record.text, author: record.author ?? "", color: "", pin: null });
}

export function editItem(session: DocumentSession, item: NoteItem): boolean {
  const { doc } = session, pin = item.at ? pinRange(doc, item.at) : null;
  return item.script
    ? open(session, { kind: "note", general: false, fresh: false, base: null, stored: { script: item.script.key }, title: "", text: item.script.text, author: item.script.author, color: item.script.color, pin })
    : open(session, { kind: item.record!.kind, general: true, fresh: false, base: null, stored: { record: item.record! }, title: item.record!.title, text: item.record!.text, author: item.record!.author ?? "", color: "", pin });
}

/** The list entry a draft is written to, so the panel can show the form in its place. */
export const storedKey = (draft: NoteDraft): string | null => !draft.stored ? null : "script" in draft.stored ? `s:${draft.stored.script}` : `r:${draft.stored.record.id}`;

export function edited<T>(session: DocumentSession, change: () => T): T {
  session.undo.stopCapturing();
  const result = session.edit(change);
  session.undo.stopCapturing();
  return result;
}

const freshRecord = (doc: ScreenplayDoc, id: string) => records(doc, undefined, true).find((r) => r.id === id);

/** An anchor of the shape its kind uses: a dialogue alternative belongs to the speech, any other to its whole paragraph. */
export function recordAnchor(doc: ScreenplayDoc, kind: ProjectRecord["kind"], range: Range) {
  if (kind !== "alternative") return anchorAt(doc, range.from, range.to);
  const p = doc.paragraph(range.from.paragraphId);
  if (!["action", "dialogue", "parenthetical", "lyrics"].includes(p.type)) throw new Error("Put the cursor in action, dialogue, a parenthetical or lyrics. Other lines can't have alternate lines.");
  return anchorAt(doc, { paragraphId: p.id, offset: 0 }, { paragraphId: p.id, offset: p.type === "dialogue" ? 0 : plainText(p.runs).length });
}

function put(session: DocumentSession, draft: NoteDraft): Stored {
  const { doc } = session, at = draft.pin && resolveTextAnchor(doc, draft.pin);
  if (draft.kind === "note" && !draft.general) {
    const key = draft.stored && "script" in draft.stored ? draft.stored.script : null;
    const attach = !key || draft.repinned ? at : undefined;
    if (attach === null) throw new Error("The passage was deleted. Select another one and choose Pin to selection.");
    const before = new Set(scriptNotes(doc).map((n) => n.key));
    edited(session, () => changeScriptNote(doc, key, { text: draft.text, author: draft.author.trim(), color: draft.color }, attach));
    // A script note is keyed by its contents, so saving changes the key.
    return { script: scriptNotes(doc).find((n) => !before.has(n.key))?.key ?? key! };
  }
  const current = draft.stored && "record" in draft.stored ? draft.stored.record : null;
  const base = current ?? draft.base ?? createRecord("note", "", "", { author: draft.author || "Writer" });
  if (draft.repinned && !at) throw new Error("The passage was deleted. Select another one and choose Pin to selection.");
  const anchor = draft.repinned && at ? recordAnchor(doc, draft.kind, at) : base.anchor;
  const next: ProjectRecord = { ...base, title: draft.title, text: draft.text, ...(anchor ? { anchor } : {}) };
  // Before it is written, so Since last time doesn't offer the writer their own note.
  if (!current) rememberOwn(base.id);
  edited(session, () => putRecord(doc, next, current?.revision));
  return { record: freshRecord(doc, base.id)! };
}

function write(session: DocumentSession, draft: NoteDraft): boolean {
  try {
    draft.stored = put(session, draft);
    draft.written = true;
    draft.saved = mark(draft);
    draft.error = "";
    return true;
  } catch (error) {
    draft.error = errorMessage(error);
    return false;
  }
}

/** Save and close. Returns the list key, or null with the reason in draft.error. */
export function saveDraft(session: DocumentSession, draft: NoteDraft): string | null {
  const done = draft.stored && !draftChanged(draft) ? true : write(session, draft);
  if (done && drafts.get(session) === draft) drafts.delete(session);
  notesChanged();
  return done ? storedKey(draft) : null;
}

/** The replies that are deleted with a record. */
export const repliesTo = (doc: ScreenplayDoc, record: ProjectRecord): ProjectRecord[] => records(doc, record.kind).filter((r) => r.parentId === record.id);

function remove(session: DocumentSession, stored: Stored): void {
  if ("script" in stored) return edited(session, () => changeScriptNote(session.doc, stored.script, null));
  const { record } = stored, { doc } = session;
  if (freshRecord(doc, record.id)?.revision !== record.revision) throw new Error("This item changed. Look at it again before deleting it.");
  edited(session, () => {
    for (const { id } of [record, ...repliesTo(doc, record)]) deleteRecord(doc, id);
  });
}

export function removeItem(session: DocumentSession, item: NoteItem): void {
  remove(session, item.script ? { script: item.script.key } : { record: item.record! });
  notesChanged();
}

/** Close without keeping the words, taking back anything a file save wrote meanwhile. */
export function cancelDraft(session: DocumentSession, draft: NoteDraft): void {
  if (drafts.get(session) === draft) drafts.delete(session);
  if (draft.written && draft.stored) {
    try {
      if (draft.fresh) remove(session, draft.stored);
      else if ("record" in draft.stored) {
        const { revision } = draft.stored.record;
        edited(session, () => putRecord(session.doc, draft.original.record!, revision));
      } else put(session, Object.assign(draft, draft.original));
    } catch (error) { app.toast(errorMessage(error), "error"); }
  }
  notesChanged();
}

/** Switch a new note between pinned and general. Words a file save already wrote move with it. */
export function setGeneral(session: DocumentSession, draft: NoteDraft, general: boolean): void {
  try {
    if (draft.stored) remove(session, draft.stored);
    draft.stored = null;
    draft.written = false;
    draft.general = general;
    draft.error = "";
  } catch (error) { draft.error = errorMessage(error); }
  notesChanged();
}

export function pinToSelection(session: DocumentSession, draft: NoteDraft): void {
  const range = selectedRange(session);
  if (!range) draft.error = "Put the cursor in a printed line of the script first.";
  else {
    draft.pin = pinRange(session.doc, range);
    draft.repinned = true;
    draft.error = "";
  }
  notesChanged();
}

/** Put a note that lost its passage on the selection or the caret's paragraph. */
export function reattach(session: DocumentSession, item: NoteItem): void {
  const range = selectedRange(session), { doc } = session;
  if (!range) throw new Error("Select its passage in the script first.");
  if (item.script) {
    const { key, text, author, color } = item.script;
    edited(session, () => changeScriptNote(doc, key, { text, author, color }, range));
  } else {
    const record = item.record!;
    edited(session, () => putRecord(doc, { ...record, anchor: recordAnchor(doc, record.kind, range) }, record.revision));
  }
  notesChanged();
}

/** The new or changed title of an entry that has no words yet. It can't be written, so closing has to ask about it. */
export function titleWithoutWords(session: DocumentSession): NoteDraft | undefined {
  const draft = drafts.get(session);
  return draft && !session.readOnly && !draftReady(draft) && draft.title.trim() && draft.title !== draft.original.title ? draft : undefined;
}

/** Show the form of an entry that can't be saved yet, with the reason. */
export function showUnsaved(draft: NoteDraft): void {
  draft.error = "Enter text to save, or choose Cancel.";
  draft.focusTick++;
  app.setFocusMode(false);
  app.togglePanel("rewrite", true);
  notesChanged();
}

/**
 * Before a save, a close or another script: put the words being typed into the document and leave the form open.
 * When they can't go where they belong (the passage was deleted, or a co-writer changed the entry), they are kept
 * as a new unattached entry, so closing never loses them. Throws when even that fails.
 */
export function flushDraft(session: DocumentSession): void {
  const draft = drafts.get(session);
  if (!draft || session.readOnly || !draftChanged(draft) || !draftReady(draft)) return;
  if (!write(session, draft)) {
    const base = createRecord(draft.kind, draft.title, draft.text, { author: draft.author || "Writer", ...(draft.base?.parentId ? { parentId: draft.base.parentId } : {}) });
    Object.assign(draft, { stored: null, base: draft.kind === "note" && !draft.base ? null : base, general: true, fresh: true, repinned: false, written: false });
    const kept = write(session, draft);
    if (kept) draft.error = draft.kind === "note" ? "Its passage or the original note is gone, so this is saved as a general note." : "The original is gone or changed, so this is saved as a new entry.";
    notesChanged();
    if (!kept) throw new Error(draft.error);
    return;
  }
  notesChanged();
}
