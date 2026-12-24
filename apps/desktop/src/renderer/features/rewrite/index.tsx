import { plainText, type Paragraph } from "@screenplay/engine";
import { useState } from "react";
import { app, type Feature, type ModalProps } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { inOtherTextField } from "../../core/keyboard.ts";
import { selectedParagraphs } from "../editor/clipboard.ts";
import { openQuickNote } from "../quick-notes/box.ts";
import { openTray, rememberOwn } from "../quick-notes/tray.ts";
import { draftRecord, edited, flushDraft, notesChanged, recordAnchor } from "./drafts.ts";
import { NotesPanel, showNotes } from "./panel.tsx";
import { anchorAt, createRecord, followUndo, putRecord, resolveAnchor, type ProjectRecord, type RecordKind } from "./records.ts";
import "./rewrite.css";

function capture(kind: RecordKind): ProjectRecord {
  app.flushPending();
  const doc = app.session.doc, selection = app.editor?.getSelection(), current = app.editor?.currentParagraphId();
  if (kind === "beat") return createRecord(kind, "", "");
  if (!current || !doc.has(current)) throw new Error("Place the cursor in the screenplay first.");
  const p = doc.paragraph(current), text = plainText(p.runs);
  const points = selection ? [selection.anchor, selection.head].sort((a, b) => doc.indexOf(a.paragraphId) - doc.indexOf(b.paragraphId) || a.offset - b.offset) : [];
  const from = points[0] ?? { paragraphId: p.id, offset: 0 }, to = points[1] ?? { paragraphId: p.id, offset: text.length };
  const hasSelection = from.paragraphId !== to.paragraphId || from.offset !== to.offset;
  const caret = { paragraphId: p.id, offset: 0 };
  const anchor = kind === "alternative" ? recordAnchor(doc, kind, { from: caret, to: caret }) : anchorAt(doc, from, to);
  const paragraphs: Paragraph[] | undefined = kind === "cut" ? (hasSelection ? selectedParagraphs(doc.paragraphs(), from, to) : [p]) : undefined;
  return createRecord(kind, kind === "bookmark" ? text.slice(0, 100) : "", kind === "alternative" ? text : "", { anchor, ...(paragraphs ? { paragraphs } : {}), author: app.setting("collab.name", "Writer") });
}

/** Bookmarks and alternatives are named or worded in the panel. */
function draft(kind: "bookmark" | "alternative"): void {
  const record = capture(kind);
  draftRecord(app.session, record);
  showNotes();
}

/** A cut is only a copy, so it is kept at once and the caret stays in the script. */
function saveCut(): void {
  const record = capture("cut");
  edited(app.session, () => putRecord(app.session.doc, record));
  notesChanged();
  showNotes("cut");
  app.toast("Copied to Cuts. The script is unchanged.", "success");
}

interface EditProps { sessionId: string; record: ProjectRecord; isNew?: boolean; }
/** The form in a dialog, for beats, Brainstorm and the table read, which don't show the Notes panel. */
function EditRecord({ props, close }: ModalProps<EditProps>) {
  const [title, setTitle] = useState(props.record.title), [text, setText] = useState(props.record.text), [error, setError] = useState("");
  const source = props.record.kind === "alternative" && !props.record.dialogueDraft && resolveAnchor(app.session.doc, props.record.anchor);
  const save = () => {
    try {
      if (app.session.id !== props.sessionId) throw new Error("The open document changed. Nothing was applied.");
      if (props.isNew) rememberOwn(props.record.id);
      edited(app.session, () => putRecord(app.session.doc, { ...props.record, title, text }, props.isNew ? undefined : props.record.revision));
      notesChanged();
      close();
    } catch (e) { setError(errorMessage(e)); }
  };
  return <form onSubmit={(e) => { e.preventDefault(); save(); }}>
    <label className="field"><span>Title</span><input autoFocus aria-label="Title" value={title} maxLength={160} onChange={(e) => setTitle(e.target.value)} /></label>
    <label className="field"><span>{props.record.kind === "alternative" ? "Alternate wording" : "Text"}</span><textarea aria-label={props.record.kind === "alternative" ? "Alternate wording" : "Text"} rows={8} maxLength={20000} value={text} onChange={(e) => setText(e.target.value)} /></label>
    {source && app.session.doc.paragraph(source.paragraphId).type === "dialogue" && <p>Final Draft files include this as alternate dialogue.</p>}
    {props.record.paragraphs && <pre className="rewrite-excerpt">{props.record.paragraphs.map((p) => plainText(p.runs)).join("\n\n")}</pre>}
    {error && <p role="alert">{error}</p>}
    <div className="modal-actions"><button className="button" type="button" onClick={close}>Cancel</button><button className="button primary" disabled={app.session.readOnly}>Save</button></div>
  </form>;
}

function openForm(kind: RecordKind) { app.openModal("rewrite.edit", { sessionId: app.session.id, record: capture(kind), isNew: true }); }

const canWrite = () => !app.session.readOnly && !!app.editor && !inOtherTextField();
const feature: Feature = {
  id: "rewrite",
  panels: [{ id: "rewrite", title: "Notes", side: "right", order: 5, aliases: ["fdxNotes"], component: NotesPanel }],
  modals: [{ id: "rewrite.edit", title: "Note or Beat", width: 720, component: EditRecord }],
  commands: [
    { id: "rewrite.alternatives", label: "Alternate Dialogue", menu: "Script", group: "dialogue", run: () => showNotes("alternative") },
    // A note is a quick capture: a small box that saves as you type and works with the caret anywhere.
    { id: "rewrite.new.note", label: "Quick Note", menu: "Tools", group: "rewrite", accelerator: "CmdOrCtrl+Shift+M", enabled: () => !app.session.readOnly, run: () => openQuickNote() },
    { id: "rewrite.new.bookmark", label: "New Bookmark", menu: "Tools", group: "rewrite", accelerator: "CmdOrCtrl+Shift+B", enabled: canWrite, run: () => draft("bookmark") },
    { id: "rewrite.new.cut", label: "Save Selection to Cuts", menu: "Tools", group: "rewrite", enabled: canWrite, run: saveCut },
    { id: "rewrite.new.alternative", label: "New Alternate Line", menu: "Tools", group: "rewrite", enabled: canWrite, run: () => draft("alternative") },
    // Hidden from the palette, which already lists the panel's own Show Notes.
    { id: "rewrite.open", label: "Show Notes", menu: "Tools", group: "rewrite", hidden: true, run: () => showNotes() },
    { id: "notes.since", label: "Notes Since Last Time", menu: "Tools", group: "rewrite", run: () => openTray() },
    // Beats has its own New beat button.
    { id: "rewrite.new.beat", label: "New Beat…", enabled: () => !app.session.readOnly && !inOtherTextField(), run: () => openForm("beat") },
    { id: "rewrite.new.note.form", label: "New Note with Title…", hidden: true, enabled: canWrite, run: () => openForm("note") },
  ],
  activate(a) {
    let stop = followUndo(a.session);
    const offs = [a.onFlush(() => flushDraft(a.session)), a.onSession((session) => { stop(); stop = followUndo(session); })];
    return () => { stop(); for (const off of offs) off(); };
  },
};
export default feature;
