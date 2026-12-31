// Brainstorm: a page for loose ideas, reached from the button left of Write. Opening it puts the caret in a fresh
// note, so typing starts at once; Dictate is one button away and never starts by itself. It drives the same note box
// as the floating quick note (New Note, Cmd+Shift+M), so what is typed here is an ordinary project note and also
// shows in the Notes panel.
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { app, type Feature } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useDocVersion, useSession, useSessionState } from "../../core/hooks.ts";
import { useHeldRow } from "../../shell/held-focus.ts";
import { KeepPlanningNotice } from "../navigator/shared.tsx";
import { MicIcon } from "../dictation/Panel.tsx";
import { closeQuickNote, flushQuickNote, openQuickNote, quickNoteId, quickNoteState, setQuickCaret, setQuickText, toggleQuickMic, useQuickNote } from "../quick-notes/box.ts";
import { arriveAt, useArrival } from "../beat-canvas/arrive.ts";
import { beatsInOrder, createBeatFromNote } from "../beat-canvas/model.ts";
import { edited } from "../rewrite/drafts.ts";
import { recordItem, type NoteItem } from "../rewrite/notes.ts";
import { NoteRow, replyTo } from "../rewrite/panel.tsx";
import { records, type ProjectRecord } from "../rewrite/records.ts";
import "./brainstorm.css";

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

const openForm = (record: ProjectRecord, isNew = false) => app.openModal("rewrite.edit", { sessionId: app.session.id, record, isNew });
const editNote = (item: NoteItem) => openForm(item.record!);
const replyToNote = (item: NoteItem) => openForm(replyTo(item.record!), true);

function makeBeat(item: NoteItem): void {
  try {
    edited(app.session, () => createBeatFromNote(app.session.doc, { id: item.record!.id, title: item.title, text: item.text }));
  } catch (error) {
    app.toast(errorMessage(error), "error");
  }
}

/** The open notes, and the resolved ones on request. `typing` is the one still in the box above; `arrival` one a beat's link led to, listed even when resolved. */
const Ideas = memo(function Ideas({ typing, arrival }: { typing: string | null; arrival: string | null }) {
  const version = useDocVersion(), session = useSession(), { readOnly } = useSessionState();
  const [active, setActive] = useState<string | null>(null), [showResolved, setShowResolved] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { setNow(Date.now()); const timer = setInterval(() => setNow(Date.now()), 60_000); return () => clearInterval(timer); }, [version]);
  const { items, beats, authors, resolved } = useMemo(() => {
    const all = records(session.doc, "note");
    const replies = Map.groupBy(all.filter((r) => r.parentId).reverse(), (r) => r.parentId!);
    const ideas = all.filter((r) => !r.parentId && r.id !== typing);
    const open = ideas.filter((r) => showResolved || !r.resolved || r.id === arrival);
    return {
      items: open.map((r) => recordItem(session.doc, r, replies.get(r.id) ?? [])),
      beats: new Map(beatsInOrder(session.doc).flatMap((beat) => (beat.noteId ? [[beat.noteId, beat] as const] : []))),
      resolved: ideas.some((r) => r.resolved),
      authors: new Set(open.flatMap((r) => [r, ...(replies.get(r.id) ?? [])]).map((r) => r.author || "Writer")),
    };
  }, [session, version, typing, arrival, showResolved]);
  // A note that is resolved leaves the list, and the button that had the keyboard goes with it: go on to the next note.
  const list = useRef<HTMLDivElement>(null);
  const held = useHeldRow(list, ".note-item", (row) => row ?? list.current?.closest(".brainstorm")?.querySelector<HTMLElement>(".brainstorm-top button"), [items]);
  if (!items.length && !resolved) return null;
  return <>
    <div className="brainstorm-top">
      <h2 className="brainstorm-heading">Notes <span>{items.length}</span></h2>
      {resolved && <button className="button" aria-pressed={showResolved} onClick={() => setShowResolved(!showResolved)}>Show resolved</button>}
    </div>
    <div className="brainstorm-list" data-notes ref={list} {...held}>{items.map((item) => {
      const beat = beats.get(item.record!.id);
      return <NoteRow key={item.key} item={item} active={item.key === active} readOnly={readOnly} now={now} idea={{ author: authors.size > 1 }}
        onActivate={(picked) => setActive(picked.key)} onEdit={editNote} onReply={replyToNote}
        action={beat ? null : <button disabled={readOnly} title="Add a beat with these words. The note stays." onClick={(event) => {
          // The button goes away once there is a beat.
          event.currentTarget.closest<HTMLElement>(".note-item")?.focus();
          makeBeat(item);
        }}>Make beat</button>}
        link={beat ? <button type="button" className="note-link" title="Show the beat made from this note" onClick={() => arriveAt("beats", beat.id)}>Beat</button> : null} />;
    })}</div>
  </>;
});

function BrainstormView() {
  const session = useSession();
  const { readOnly } = useSessionState();
  const box = useQuickNote();
  const area = useRef<HTMLTextAreaElement>(null), page = useRef<HTMLElement>(null);
  const arrival = useArrival("brainstorm");
  const arriving = useRef(arrival);
  // A quick note started on the script is finished on arrival, so the page always opens on a fresh one. Leaving the
  // page keeps the note (it is already saved) and closes the box, so it doesn't follow the writer to Write.
  useEffect(() => {
    if (quickNoteState().open) void closeQuickNote();
    return () => { void closeQuickNote(); };
  }, []);
  // Runs after the effect above, so a note it just finished is replaced. Keep a fresh note ready: on arrival, after Done, and after another script opens.
  useEffect(() => { if (!box.open && !readOnly) openQuickNote(); }, [box.open, readOnly, session]);
  useEffect(() => {
    if (!box.open) return;
    // Opened from a beat: its note takes the first focus, and the box takes it from then on.
    const note = arriving.current && page.current?.querySelector<HTMLElement>(`[data-note="r:${CSS.escape(arriving.current)}"]`);
    arriving.current = null;
    if (!note) return area.current?.focus();
    note.scrollIntoView({ block: "center" });
    note.focus({ preventScroll: true });
  }, [box.open, box.focusTick]);
  const recording = box.mic === "recording", busy = box.mic === "working" || box.mic === "starting";
  const caret = (el: HTMLTextAreaElement): [number, number] => [el.selectionStart, el.selectionEnd];
  return <section ref={page} className="brainstorm" aria-label="Brainstorm">
    <div className="brainstorm-column">
      <KeepPlanningNotice />
      <div className="brainstorm-compose">
        <textarea ref={area} aria-label="New note" rows={6} maxLength={20000} value={box.open ? box.text : ""} disabled={readOnly || !box.open}
          placeholder="Type or dictate an idea."
          onChange={(e) => setQuickText(e.target.value, caret(e.currentTarget))}
          onSelect={(e) => setQuickCaret(caret(e.currentTarget))}
          onBlur={flushQuickNote}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.stopPropagation(); void closeQuickNote(); }
          }} />
        <div className="brainstorm-foot">
          <button className={`button quick-note-mic ${recording ? "on" : ""}`} aria-pressed={recording} disabled={readOnly || busy || !box.open}
            onMouseDown={(e) => e.preventDefault()} onClick={() => void toggleQuickMic()}
            title={recording ? "Stop and write down what you said" : "Dictate into this note"}>
            <MicIcon /><span>{recording ? `Stop ${clock(box.seconds)}` : "Dictate"}</span>
          </button>
          {recording && <div className="dictation-meter quick-note-meter" role="meter" aria-label="Microphone level" aria-valuemin={0} aria-valuemax={1} aria-valuenow={box.level}>
            <div className="dictation-meter-fill" style={{ width: `${Math.round(box.level * 100)}%` }} />
          </div>}
          <span className="brainstorm-hint">⌘↵ finishes this note and starts another</span>
          <button className="button" disabled={readOnly || !box.open} onClick={() => void closeQuickNote()}>Done</button>
        </div>
        <p className="brainstorm-message" role="status">{readOnly ? "This script is read-only." : box.message}</p>
      </div>
      <Ideas typing={quickNoteId()} arrival={arrival} />
    </div>
  </section>;
}

const feature: Feature = {
  id: "brainstorm",
  // A high order keeps the existing Ctrl+Cmd+number view shortcuts where they were; the title bar places it first.
  views: [{ id: "brainstorm", title: "Brainstorm", order: 50, component: BrainstormView }],
};

export default feature;
