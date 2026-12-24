// The Notes panel: Final Draft script notes and Cold Open's notes, bookmarks, cuts and alternatives in one list.
import { plainText, resolveTextAnchor, type ScreenplayDoc } from "@screenplay/engine";
import { memo, startTransition, useCallback, useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { app } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useApp, useDocVersion, useEditor, useSession, useSessionState } from "../../core/hooks.ts";
import { messageBox } from "../../core/platform.ts";
import type { DocumentSession } from "../../core/session.ts";
import { revealScene } from "../navigator/structure-data.ts";
import { relativeTime } from "../quick-notes/since.ts";
import {
  cancelDraft, draftChanged, draftNote, draftOf, draftReady, draftRecord, edited, editItem, notesChanged, notesRevision,
  NOTE_COLOR, pinToSelection, reattach, removeItem, repliesTo, saveDraft, setGeneral, storedKey, subscribeNotes, type NoteDraft,
} from "./drafts.ts";
import { countItems, filterItems, leftOut, NOTE_FILTERS, noteAt, noteItems, passage, recordItem, sameItems, shortColor, type NoteFilter, type NoteItem } from "./notes.ts";
import { createRecord, putRecord, records, swapAlternative, swapSource, type ProjectRecord } from "./records.ts";

const HIGHLIGHT = "notes";
const KIND_NAMES: Partial<Record<ProjectRecord["kind"], string>> = { bookmark: "Bookmark", cut: "Cut", alternative: "Alternate line" };
const filters = new WeakMap<DocumentSession, NoteFilter>();

/** Show the Notes panel, optionally on one filter. */
export function showNotes(filter?: NoteFilter): void {
  if (filter) filters.set(app.session, filter);
  app.setFocusMode(false);
  app.togglePanel("rewrite", true);
}

/** Start a note in the panel, on the selection or the caret's paragraph. */
export function newNote(): void {
  app.flushPending();
  draftNote(app.session);
  showNotes();
}

/** Finds the passage again: the list trails typing by a moment, and the words may have moved since. */
function reveal(doc: ScreenplayDoc, item: NoteItem): void {
  const at = item.record ? recordItem(doc, item.record).at : noteItems(doc).find((i) => i.key === item.key)?.at;
  if (!at) return;
  const { paragraphId, offset } = at.from;
  revealScene(paragraphId, offset);
}

async function swap(session: DocumentSession, record: ProjectRecord): Promise<void> {
  swapSource(session.doc, record);
  const version = session.version;
  const answer = await messageBox({ type: "question", message: "Swap this alternate line into the script?", detail: "The current wording is kept as the alternate line.", buttons: ["Swap", "Cancel"], defaultId: 1, cancelId: 1 });
  if (answer !== 0) return;
  if (app.session !== session || session.version !== version) throw new Error("The script changed. Check the current wording before swapping.");
  edited(session, () => swapAlternative(session.doc, record));
}

async function confirmRemove(session: DocumentSession, item: NoteItem): Promise<void> {
  const name = (item.record && KIND_NAMES[item.record.kind]?.toLowerCase()) ?? (item.record?.kind === "beat" ? "beat" : "note");
  const words = (item.title || item.text || item.quote).slice(0, 200);
  // A co-writer can reply while the question is up, and the list can trail the script. Only what was asked about goes.
  for (let asked: string | null = null; ;) {
    const replies = item.record ? repliesTo(session.doc, item.record) : [], now = replies.map((r) => `${r.id} ${r.revision}`).sort().join();
    if (now === asked) break;
    const go = replies.length === 1 ? "Its reply goes too." : replies.length ? `Its ${replies.length} replies go too.` : "";
    const answer = await messageBox({
      type: "warning", message: `Delete this ${name}?`,
      detail: [words, [asked === null ? "" : "Its replies changed while you were deciding.", go].filter(Boolean).join(" ")].filter(Boolean).join("\n\n"),
      buttons: ["Cancel", "Delete"], defaultId: 0, cancelId: 0,
    });
    if (answer !== 1) return;
    if (app.session !== session) throw new Error("Another script is open now.");
    asked = now;
  }
  removeItem(session, item);
}

const stamp = (at: number) => new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/**
 * One entry. In a list of ideas (Brainstorm) the words come first and the byline after them, `byline` says whether
 * naming the author tells the writer anything, and a click picks the entry instead of leaving for its passage.
 */
export const NoteRow = memo(function NoteRow({ item, active = false, readOnly, now = Date.now(), idea, action, link, onActivate, onEdit, onReply }: {
  item: NoteItem; active?: boolean; readOnly: boolean; now?: number;
  idea?: { author: boolean }; action?: ReactNode; link?: ReactNode;
  onActivate?: (item: NoteItem) => void; onEdit: (item: NoteItem) => void; onReply: (item: NoteItem) => void;
}) {
  const session = useSession(), editor = useEditor(), [error, setError] = useState("");
  const { record } = item, kind = record?.kind;
  const run = (fn: () => unknown) => {
    setError("");
    void (async () => { await fn(); notesChanged(); })().catch((e) => setError(errorMessage(e)));
  };
  const go = () => { onActivate?.(item); reveal(session.doc, item); };
  const pick = () => idea ? onActivate?.(item) : go();
  const click = (event: MouseEvent<HTMLElement>) => {
    // Selecting words in a note to copy them isn't a request to jump.
    const words = window.getSelection();
    if ((event.target as HTMLElement).closest("button") || (words && !words.isCollapsed && event.currentTarget.contains(words.anchorNode))) return;
    pick();
  };
  const key = (event: KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === "Enter") { event.preventDefault(); pick(); return; }
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    const rows = [...(event.currentTarget.closest("[data-notes]")?.querySelectorAll<HTMLElement>(".note-item") ?? [])];
    const next = rows[rows.indexOf(event.currentTarget) + step];
    if (next) { event.preventDefault(); next.focus(); }
  };
  const label = kind && KIND_NAMES[kind], when = item.created ? Date.parse(item.created) : NaN;
  // A bookmark is named after its line, so the line isn't repeated under it.
  const heading = item.title && !(kind === "bookmark" && item.quote.startsWith(item.title.replace(/\s+/g, " ").trim())) ? item.title : "";
  const author = item.author && (!idea || idea.author) ? <span className={item.speaker || idea ? "" : "note-author"}>{item.author}</span> : null;
  const meta = <div className="note-meta">
    {item.speaker && <span className="note-author">{item.speaker}</span>}
    {label && <span>{label}</span>}
    {author}
    {Number.isFinite(when) && <time dateTime={item.created} title={stamp(when)}>{relativeTime(when, now)}</time>}
    {item.resolved && <span>Resolved</span>}
    {link}
  </div>;
  const actions = <div className="note-actions">
    {action}
    {item.at && <button onClick={go}>Go to</button>}
    {kind === "cut" && <button disabled={readOnly || !editor} title="Insert a copy at the cursor" onClick={() => run(() => {
      if (record!.paragraphs?.length) app.editor!.insertParagraphs(record!.paragraphs.map((p) => ({ type: p.type, runs: p.runs })));
    })}>Insert</button>}
    {kind === "alternative" && item.at && <button disabled={readOnly} title="Trade places with the line in the script" onClick={() => run(() => swap(session, record!))}>Swap in…</button>}
    {item.lost && <button disabled={readOnly || !editor} title="Pin it to the selection, or to the cursor's paragraph" onClick={() => run(() => reattach(session, item))}>Reattach</button>}
    {!(item.script && item.lost) && <button disabled={readOnly} onClick={() => onEdit(item)}>Edit</button>}
    {kind === "note" && !record!.parentId && <button disabled={readOnly} onClick={() => onReply(item)}>Reply</button>}
    {kind === "note" && <button disabled={readOnly} onClick={() => run(() => edited(session, () => putRecord(session.doc, { ...record!, resolved: !record!.resolved }, record!.revision)))}>{item.resolved ? "Reopen" : "Resolve"}</button>}
    <button disabled={readOnly} onClick={() => run(() => confirmRemove(session, item))}>Delete</button>
  </div>;
  return <article className={`note-item ${idea ? "idea" : ""} ${item.resolved ? "resolved" : ""}`} data-note={item.key} tabIndex={0} aria-current={active || undefined}
    aria-label={[label ?? (kind === "beat" ? "Beat" : "Note"), item.author && `by ${item.author}`].filter(Boolean).join(" ")}
    style={item.color ? { borderLeftColor: item.color } : undefined} onClick={click} onKeyDown={key}>
    {!idea && meta}
    {item.quote && kind !== "cut" && !idea && <p className="note-quote">{item.quote}</p>}
    {item.lost && <p className="note-lost">{item.script ? item.script.state === "orphan" ? "Its passage was deleted. Reattach it before saving a Final Draft file." : "Its passage couldn't be found." : "Its passage was deleted."}</p>}
    {heading && <h3>{heading}</h3>}
    {item.text && <p className={kind === "alternative" ? "note-text note-script" : "note-text"}>{item.text}</p>}
    {record?.paragraphs && <pre className="note-script rewrite-excerpt">{record.paragraphs.map((p) => plainText(p.runs)).join("\n\n")}</pre>}
    {idea && item.quote && <p className="note-quote">{item.quote}</p>}
    {idea ? <div className="note-foot">{meta}{actions}</div> : actions}
    {error && <p className="note-error" role="alert">{error}</p>}
    {item.replies.map((reply) => <div className="note-reply" key={reply.id}>
      <div className="note-meta">{(!idea || idea.author) && <span className={idea ? "" : "note-author"}>{reply.author || "Writer"}</span>}<time dateTime={reply.created} title={stamp(Date.parse(reply.created))}>{relativeTime(Date.parse(reply.created), now)}</time></div>
      <p className="note-text">{reply.text}</p>
    </div>)}
  </article>;
});

export const replyTo = (record: ProjectRecord): ProjectRecord => createRecord("note", `Reply: ${record.title || "Note"}`, "",
  { parentId: record.id, ...(record.anchor ? { anchor: record.anchor } : {}), author: app.setting("collab.name", "Writer") });

const WORDS: Record<ProjectRecord["kind"], string> = { note: "Note text", bookmark: "Comment", cut: "Comment", alternative: "Alternate wording", beat: "Text" };

function NoteEditor({ draft, onSaved, onClosed }: { draft: NoteDraft; onSaved: (key: string) => void; onClosed: () => void }) {
  const session = useSession(), editor = useEditor(), { readOnly } = useSessionState();
  const [, redraw] = useState(0);
  const form = useRef<HTMLFormElement>(null);
  // The words go straight into the draft, which outlives this form.
  const change = (patch: Partial<NoteDraft>) => { Object.assign(draft, patch); redraw((n) => n + 1); };
  useEffect(() => {
    const field = form.current?.querySelector<HTMLInputElement | HTMLTextAreaElement>(draft.kind === "bookmark" ? "input" : "textarea");
    field?.focus();
    if (draft.kind === "bookmark") field?.select();
    form.current?.scrollIntoView({ block: "nearest" });
  }, [draft.id, draft.focusTick]);
  const pinned = draft.kind === "note" && !draft.general, reply = !!draft.base?.parentId, newNote = draft.fresh && draft.kind === "note" && !draft.base;
  const at = draft.pin && resolveTextAnchor(session.doc, draft.pin);
  const save = () => {
    if (readOnly || !draftReady(draft)) return;
    const key = saveDraft(session, draft);
    if (key) onSaved(key);
  };
  const cancel = () => { cancelDraft(session, draft); onClosed(); };
  const dialogue = draft.kind === "alternative" && (() => {
    const record = draft.base ?? (draft.stored && "record" in draft.stored ? draft.stored.record : null);
    const target = record && !record.dialogueDraft && recordItem(session.doc, record).at;
    return !!target && session.doc.paragraph(target.from.paragraphId).type === "dialogue";
  })();
  const canPin = pinned || (!draft.fresh && (draft.kind !== "note" || !!draft.pin));
  return <form ref={form} className="note-editor" aria-label={reply ? "Reply" : `${draft.fresh ? "New" : "Edit"} ${KIND_NAMES[draft.kind]?.toLowerCase() ?? draft.kind}`}
    onSubmit={(e) => { e.preventDefault(); save(); }}
    onKeyDown={(e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.stopPropagation(); save(); }
      // Escape never throws words away: with changes it only goes back to the script, and the form stays.
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); if (draftChanged(draft)) app.editor?.focus(); else cancel(); }
    }}>
    {!pinned && !reply && !newNote && <input aria-label="Title" placeholder="Title" maxLength={160} value={draft.title} onChange={(e) => change({ title: e.target.value })} />}
    {canPin && (at || pinned) && <p className={at ? "note-quote" : "note-lost"}>{at ? passage(session.doc, at.from, at.to) || "An empty line" : "The passage was deleted."}</p>}
    <textarea aria-label={reply ? "Reply text" : WORDS[draft.kind]} placeholder={reply ? "Reply" : draft.kind === "note" ? "Note" : WORDS[draft.kind]} rows={draft.kind === "bookmark" ? 2 : 4} maxLength={20000}
      value={draft.text} onChange={(e) => change({ text: e.target.value })} />
    {dialogue && <p className="note-hint">Final Draft files include this as alternate dialogue.</p>}
    {pinned && <div className="note-fields">
      <input aria-label="Author" placeholder="Author" maxLength={160} value={draft.author} onChange={(e) => change({ author: e.target.value })} />
      <input type="color" aria-label="Note color" title="Note color" value={shortColor(draft.color) ?? shortColor(NOTE_COLOR)} onChange={(e) => change({ color: e.target.value })} />
    </div>}
    {(newNote || canPin) && <div className="note-fields">
      {newNote && <label><input type="checkbox" checked={draft.general} disabled={draft.general && !draft.pin && !editor}
        onChange={(e) => { if (!e.target.checked && !draft.pin) pinToSelection(session, draft); if (e.target.checked || draft.pin) setGeneral(session, draft, e.target.checked); }} />General note, not on a passage</label>}
      {canPin && <button type="button" className="note-link" disabled={!editor || readOnly} onMouseDown={(e) => e.preventDefault()} onClick={() => pinToSelection(session, draft)}>Pin to selection</button>}
    </div>}
    {draft.error && <p className="note-error" role="alert">{draft.error}</p>}
    <div className="note-submit"><button type="button" className="button" onClick={cancel}>Cancel</button><button className="button primary" disabled={readOnly || !draftReady(draft)}>Save</button></div>
  </form>;
}

/** The list, refreshed when typing pauses and at once after a change made here, so a long script doesn't re-render per key. */
function useNoteItems(session: DocumentSession, delay = 250): NoteItem[] {
  const revision = useSyncExternalStore(subscribeNotes, notesRevision);
  const [state, setState] = useState(() => ({ session, revision, items: noteItems(session.doc) }));
  let { items } = state;
  if (state.session !== session || state.revision !== revision) {
    items = noteItems(session.doc);
    setState({ session, revision, items });
  }
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      const next = noteItems(session.doc);
      startTransition(() => setState((old) => old.session === session && sameItems(old.items, next) ? old : { ...old, session, items: next }));
    };
    // The script can change between the first render and this effect.
    refresh();
    const off = session.onChange(() => { clearTimeout(timer); timer = setTimeout(refresh, delay); });
    return () => { off(); clearTimeout(timer); };
  }, [session, delay]);
  return items;
}

function emptyText(filter: NoteFilter, query: string, readOnly: boolean, total: number): string {
  if (query.trim()) return "Nothing here matches the filter.";
  if (filter === "alternative") return "Put the cursor in a line and choose Tools > New Alternate Line to keep another version of it.";
  if (filter !== "all" || total) return "Nothing here yet.";
  return readOnly ? "This script has no notes." : "Select a passage and choose New note.";
}

export function NotesPanel() {
  const session = useSession(), editor = useEditor(), { readOnly, format } = useSessionState();
  const items = useNoteItems(session), draft = draftOf(session);
  const filter = useApp((a) => filters.get(a.session) ?? "all");
  const [query, setQuery] = useState(""), [showResolved, setShowResolved] = useState(false), [active, setActive] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { setNow(Date.now()); const timer = setInterval(() => setNow(Date.now()), 60_000); return () => clearInterval(timer); }, [items]);
  const list = useRef<HTMLDivElement>(null), latest = useRef({ items, active });
  latest.current = { items, active };
  const setFilter = (next: NoteFilter) => { filters.set(session, next); app.emit(); };
  useEffect(() => { setQuery(""); setActive(null); }, [session]);

  // Follow the caret, changing state only when it reaches another note.
  useEffect(() => {
    if (!editor) return;
    const follow = (selection: ReturnType<typeof editor.getSelection>) => {
      const { items, active } = latest.current;
      setActive(selection ? noteAt(session.doc, items, selection.head, active)?.key ?? null : null);
    };
    follow(editor.getSelection());
    return editor.onSelectionChange(follow);
  }, [editor, session]);
  const current = items.find((item) => item.key === active);
  useEffect(() => {
    if (active && !list.current?.contains(document.activeElement)) list.current?.querySelector(`[data-note="${CSS.escape(active)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  // Mark the current note's passage on the page.
  const place = current?.at && JSON.stringify(current.at);
  useEffect(() => {
    if (!editor || !place) return;
    const { from, to } = JSON.parse(place) as NonNullable<NoteItem["at"]>, { doc } = session;
    if (!doc.has(from.paragraphId) || !doc.has(to.paragraphId)) return;
    editor.setDecorations(HIGHLIGHT, doc.paragraphs().slice(doc.indexOf(from.paragraphId), doc.indexOf(to.paragraphId) + 1).map((p) => ({
      paragraphId: p.id, className: "note-passage",
      from: p.id === from.paragraphId ? from.offset : 0, to: p.id === to.paragraphId ? to.offset : plainText(p.runs).length,
    })));
    // Switching views tears the editor down first; there is nothing left to clear then.
    return () => { if (app.editor === editor) editor.setDecorations(HIGHLIGHT, []); };
  }, [editor, session, place]);

  // The caret move that follows reads this before the next render.
  const choose = (key: string) => { latest.current.active = key; setActive(key); };
  const activate = useCallback((item: NoteItem) => choose(item.key), []);
  const edit = useCallback((item: NoteItem) => { app.flushPending(); editItem(session, item); }, [session]);
  const reply = useCallback((item: NoteItem) => { app.flushPending(); draftRecord(session, replyTo(item.record!)); }, [session]);
  const counts = countItems(items, showResolved), shown = filterItems(items, { filter, query, showResolved });
  const draftKey = draft && storedKey(draft), parentId = draft?.fresh ? draft.base?.parentId : undefined;
  const resolved = items.filter((item) => item.resolved).length;
  // The form for an entry the filter hides, or a new one, sits above the list.
  const inList = !!draft && (parentId ? shown.some((item) => item.record?.id === parentId) : !draft.fresh && shown.some((item) => item.key === draftKey));
  const open = showResolved ? items : items.filter((item) => !item.resolved), missing = leftOut(session.doc, open, format);
  const saved = (key: string) => {
    const items = noteItems(session.doc), item = items.find((i) => i.key === key);
    // Focusing the script below reports its caret at once; it has to find the new entry, not an older one on the same line.
    latest.current.items = items;
    if (item && !filterItems([item], { filter, query, showResolved }).length) { setQuery(""); setFilter("all"); }
    if (item) choose(key);
    if (draft?.fresh && app.editor) app.editor.focus();
    else requestAnimationFrame(() => list.current?.querySelector<HTMLElement>(`[data-note="${CSS.escape(key)}"]`)?.focus());
  };
  const closed = () => {
    if (draft?.fresh && !parentId && app.editor) app.editor.focus();
    else requestAnimationFrame(() => list.current?.querySelector<HTMLElement>(`[data-note="${CSS.escape(parentId ? `r:${parentId}` : draftKey ?? "")}"]`)?.focus());
  };
  const form = draft && <NoteEditor key={draft.id} draft={draft} onSaved={saved} onClosed={closed} />;
  return <section className="notes-panel" aria-label="Notes">
    <div className="notes-top">
      <input type="search" aria-label="Filter notes" placeholder="Filter notes" value={query} onChange={(e) => setQuery(e.target.value)} />
      {/* Keep the script's selection: it is the passage the note goes on. */}
      <button className="button" disabled={readOnly} title="Pin a note to the selection or the cursor's paragraph" onMouseDown={(e) => e.preventDefault()}
        onClick={newNote}>New note</button>
    </div>
    <div className="notes-filters" role="group" aria-label="Show">
      {NOTE_FILTERS.filter(({ id }, i) => i < 3 || counts[id] || id === filter).map(({ id, label }) =>
        <button key={id} aria-pressed={id === filter} onClick={() => setFilter(id)}>{label} <span>{counts[id]}</span></button>)}
      {(resolved > 0 || showResolved) && <button className="notes-resolved" aria-pressed={showResolved} onClick={() => setShowResolved(!showResolved)}>Show resolved</button>}
    </div>
    {draft && !inList && form}
    <div className="notes-list" data-notes ref={list}>
      {shown.map((item) => draft && !draft.fresh && item.key === draftKey ? form
        : draft?.fresh && item.key === draftKey ? null
        : <div className="notes-entry" key={item.key}>
          <NoteRow item={item} active={item.key === active} readOnly={readOnly} now={now} onActivate={activate} onEdit={edit} onReply={reply} />
          {parentId && item.record?.id === parentId && form}
        </div>)}
      {!shown.length && !draft && <p className="notes-empty">{emptyText(filter, query, readOnly, items.length)}</p>}
    </div>
    {missing > 0 && <p className="notes-format">{format === "fdx" ? "Final Draft" : "Fountain"} files leave out {missing === open.length ? "these" : `${missing} of these`}. Save as a Cold Open file to keep them.</p>}
  </section>;
}
