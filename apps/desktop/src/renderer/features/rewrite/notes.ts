// What the Notes panel lists: Final Draft script notes and Cold Open's own records, in one list in script order.
// Pure, so the order, filters and counts are testable without a window. Nothing here changes a note.
import { plainText, scriptNotes, speechesOf, textBetween, type ScreenplayDoc, type ScriptNoteInfo, type TextPosition } from "@screenplay/engine";
import { dialogueAlts } from "../file/alternate-dialogue.ts";
import { records, resolveAnchor, type ProjectRecord } from "./records.ts";

export type NoteFilter = "all" | "page" | "general" | "cut" | "bookmark" | "alternative";
export const NOTE_FILTERS: readonly { id: NoteFilter; label: string }[] = [
  { id: "all", label: "All" }, { id: "page", label: "On the page" }, { id: "general", label: "General" },
  { id: "cut", label: "Cuts" }, { id: "bookmark", label: "Bookmarks" }, { id: "alternative", label: "Alternates" },
];

export interface NoteItem {
  key: string;
  filter: Exclude<NoteFilter, "all">;
  /** Exactly one of these is set: a Final Draft script note, or a Cold Open record. */
  script?: ScriptNoteInfo;
  record?: ProjectRecord;
  title: string;
  text: string;
  author: string;
  created?: string;
  /** A CSS color, for script notes that have one. */
  color?: string;
  resolved: boolean;
  /** Its passage is gone or can't be told apart from another one. */
  lost: boolean;
  at?: { from: TextPosition; to: TextPosition };
  /** The pinned passage as it reads now, on one line. */
  quote: string;
  /** Who says the line an alternative belongs to. */
  speaker?: string;
  replies: ProjectRecord[];
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
/** Final Draft stores #rrrrggggbbbb; CSS and the color picker take each channel's high byte. */
export const shortColor = (color: string): string | undefined => /^#[0-9a-f]{12}$/i.test(color)
  ? "#" + [1, 5, 9].map((i) => color.slice(i, i + 2)).join("") : /^#[0-9a-f]{6}$/i.test(color) ? color : undefined;

/** The words a range covers, or the whole paragraph for a caret position. */
export function passage(doc: ScreenplayDoc, from: TextPosition, to: TextPosition): string {
  const caret = from.paragraphId === to.paragraphId && from.offset === to.offset;
  return oneLine(caret ? plainText(doc.paragraph(from.paragraphId).runs) : textBetween(doc, from, to)).slice(0, 240);
}

/** Titles the app gives a note itself; they say nothing the author line doesn't. */
const GIVEN_TITLES = new Set(["Note", "Phone note"]);

export function recordItem(doc: ScreenplayDoc, record: ProjectRecord, replies: ProjectRecord[] = [], speaker?: string): NoteItem {
  const target = resolveAnchor(doc, record.anchor);
  const at = target ? { from: { paragraphId: target.paragraphId, offset: target.from }, to: { paragraphId: target.paragraphId, offset: target.to } } : undefined;
  return {
    key: `r:${record.id}`, record, filter: record.kind === "cut" || record.kind === "bookmark" || record.kind === "alternative" ? record.kind : record.anchor ? "page" : "general",
    title: GIVEN_TITLES.has(record.title) ? "" : record.title, text: record.text, author: record.author ?? "", created: record.created,
    resolved: !!record.resolved, lost: !!record.anchor && !at, ...(at ? { at } : {}), quote: at ? passage(doc, at.from, at.to) : "",
    ...(speaker ? { speaker } : {}), replies,
  };
}

function scriptItem(doc: ScreenplayDoc, note: ScriptNoteInfo): NoteItem {
  const at = note.from && note.to ? { from: note.from, to: note.to } : undefined, color = shortColor(note.color);
  return {
    key: `s:${note.key}`, script: note, filter: "page", title: note.title, text: note.text, author: note.author, ...(color ? { color } : {}),
    resolved: false, lost: !at, ...(at ? { at } : {}), quote: at ? passage(doc, at.from, at.to) : "", replies: [],
  };
}

/**
 * Every note, bookmark, cut and alternative. Ones that lost their passage come first, since a script note without
 * one blocks a Final Draft export; then the pinned ones in script order; then general notes, newest first.
 */
export function noteItems(doc: ScreenplayDoc): NoteItem[] {
  const stored = records(doc).filter((r) => r.kind !== "beat"), ids = new Set(stored.map((r) => r.id));
  const replies = new Map<string, ProjectRecord[]>(), top: ProjectRecord[] = [];
  for (const record of stored) {
    // A reply whose note is gone (a co-writer deleted it meanwhile) is listed on its own instead of disappearing.
    if (!record.parentId || !ids.has(record.parentId)) top.push(record);
    else replies.set(record.parentId, [...(replies.get(record.parentId) ?? []), record]);
  }
  const speakers = new Map<string, string>();
  if (top.some((r) => r.kind === "alternative")) {
    for (const speech of speechesOf(doc.paragraphs())) {
      const name = plainText(speech.cue.runs);
      for (const p of speech.paragraphs) if (p.type === "dialogue") speakers.set(p.id, name);
    }
  }
  const items = scriptNotes(doc).map((note) => scriptItem(doc, note));
  for (const record of top) {
    const speaker = record.kind === "alternative" ? speakers.get(resolveAnchor(doc, record.anchor)?.paragraphId ?? "") : undefined;
    items.push(recordItem(doc, record, (replies.get(record.id) ?? []).sort((a, b) => a.created.localeCompare(b.created)), speaker));
  }
  const place = new Map(items.map((item) => [item, item.lost ? -1 : item.at ? doc.indexOf(item.at.from.paragraphId) : Infinity]));
  return items.sort((a, b) => {
    const x = place.get(a)!, y = place.get(b)!;
    if (x !== y) return x < y ? -1 : 1;
    if (x === Infinity) return (b.created ?? "").localeCompare(a.created ?? "");
    return (a.at && b.at ? a.at.from.offset - b.at.from.offset : 0) || (a.created ?? "").localeCompare(b.created ?? "");
  });
}

export function filterItems(items: readonly NoteItem[], { filter, query, showResolved }: { filter: NoteFilter; query: string; showResolved: boolean }): NoteItem[] {
  const words = query.trim().toLowerCase();
  return items.filter((item) => (filter === "all" || item.filter === filter) && (showResolved || !item.resolved)
    && (!words || [item.title, item.text, item.author, item.quote, item.speaker, ...(item.record?.paragraphs ?? []).map((p) => plainText(p.runs)),
      ...item.replies.flatMap((r) => [r.text, r.author])].some((part) => part?.toLowerCase().includes(words))));
}

export function countItems(items: readonly NoteItem[], showResolved: boolean): Record<NoteFilter, number> {
  const counts: Record<NoteFilter, number> = { all: 0, page: 0, general: 0, cut: 0, bookmark: 0, alternative: 0 };
  for (const item of items) {
    if (item.resolved && !showResolved) continue;
    counts.all++;
    counts[item.filter]++;
  }
  return counts;
}

/** The note at the caret: the tightest range around it, else one elsewhere in the same paragraph. `prefer` keeps a clicked note when several share the passage. */
export function noteAt(doc: ScreenplayDoc, items: readonly NoteItem[], caret: TextPosition, prefer?: string | null): NoteItem | undefined {
  if (!doc.has(caret.paragraphId)) return;
  const index = doc.indexOf(caret.paragraphId);
  let best: NoteItem | undefined, bestSize = Infinity;
  for (const item of items) {
    if (!item.at || !doc.has(item.at.from.paragraphId) || !doc.has(item.at.to.paragraphId)) continue;
    const { from, to } = item.at, a = doc.indexOf(from.paragraphId), b = doc.indexOf(to.paragraphId);
    if (index < a || index > b) continue;
    if (item.key === prefer) return item;
    const inside = (index > a || caret.offset >= from.offset) && (index < b || caret.offset <= to.offset);
    const size = (inside ? 0 : 1e9) + (b - a) * 1e5 + Math.abs(to.offset - from.offset);
    if (size < bestSize) { best = item; bestSize = size; }
  }
  return best;
}

/** The listed items the open file's format has no place for. Saving to it asks first (file/preflight.ts). */
export function leftOut(doc: ScreenplayDoc, items: readonly NoteItem[], format: "screenplay" | "fdx" | "fountain"): Set<NoteItem> {
  if (format === "screenplay") return new Set();
  if (format === "fountain") return new Set(items);
  const kept = new Set([...dialogueAlts(doc).values()].flat().map((r) => r.id));
  return new Set(items.filter((item) => item.record && !kept.has(item.record.id)));
}

/** Whether two lists show the same thing, so a pause in typing elsewhere re-renders nothing. */
export function sameItems(a: readonly NoteItem[], b: readonly NoteItem[]): boolean {
  const mark = (item: NoteItem) => JSON.stringify([item.key, item.record?.revision, item.script?.text, item.script?.author, item.script?.title, item.color, item.at, item.quote, item.lost, item.speaker,
    item.replies.map((r) => r.revision)]);
  return a.length === b.length && a.every((item, i) => mark(item) === mark(b[i]!));
}
