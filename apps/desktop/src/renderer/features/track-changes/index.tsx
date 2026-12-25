import { useEffect, useState } from "react";
import { app, type Feature } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useApp, useDocVersion, useEditor, useSession, useSessionState, useSetting } from "../../core/hooks.ts";
import { messageBox } from "../../core/platform.ts";
import type { DocumentSession } from "../../core/session.ts";
import { whenStill } from "../../core/when-still.ts";
import { collab } from "../collab/index.tsx";
import { NAME_SETTING } from "../collab/controller.ts";
import { revealScene } from "../navigator/structure-data.ts";
import { changes, decide, fragmentText, setTracking, tracking, watchChanges, type Change } from "./model.ts";
import { reviewMarks, writerColors } from "./marks.ts";
import "./track-changes.css";

const PANEL = "trackChanges";
const SHOW_MARKS = "trackChanges.showMarks";
const selection = new WeakMap<DocumentSession, string>();
const reviews = new WeakMap<DocumentSession, { version: number; items: Change[] }>();

function showReview() {
  app.setFocusMode(false);
  app.togglePanel(PANEL, true);
}

function select(session: DocumentSession, id: string) {
  if (selection.get(session) === id) return;
  selection.set(session, id);
  app.emit();
}

/** Status and the open panel share one pass over the pending edits per document version. */
function pending(session: DocumentSession): Change[] {
  const { version } = session;
  let review = reviews.get(session);
  if (review?.version !== version) {
    review = { version, items: changes(session.doc) };
    reviews.set(session, review);
  }
  return review.items;
}

function useChanges() {
  const session = useSession(), items = pending(session);
  const selected = useApp(a => selection.get(a.session));
  const index = Math.max(0, items.findIndex(item => item.id === selected));
  return { items, index, session };
}

function Status() {
  const { items, index, session } = useChanges();
  const editor = useEditor();
  // Not for every letter: with hundreds of pending changes, the pass over them would double what each one costs.
  const [, setPass] = useState(0);
  useEffect(() => {
    const later = whenStill(() => setPass(pass => pass + 1), 100), off = session.onChange(later);
    return () => { off(); later.cancel(); };
  }, [session]);
  const selected = useApp(a => a.ui.rightPanel === PANEL) ? items[index]?.id : undefined;
  const [show] = useSetting(SHOW_MARKS, true);
  const enabled = tracking(session.doc);
  useEffect(() => {
    // Someone may have typed since `items` was read.
    if (editor && show && items.length) editor.setDecorations(PANEL, reviewMarks(session.doc, pending(session), selected, id => select(session, id)));
  }, [editor, session, items, selected, show]);
  const drawn = show && !!items.length;
  useEffect(() => {
    if (drawn && editor) return () => editor.setDecorations(PANEL, []);
  }, [drawn, editor, session]);
  if (!enabled && !items.length) return null;
  return <button type="button" title="Review tracked changes" onClick={showReview}>
    {enabled ? "Tracking on · " : ""}{items.length} {items.length === 1 ? "change" : "changes"}
  </button>;
}

function wording(text: string): string {
  if (text === "\n") return "Paragraph break";
  if (!text.trim()) return text.replaceAll(" ", "·").replaceAll("\t", "→").replaceAll("\n", "¶");
  return text.replaceAll("\n", "¶\n");
}

function ReviewPanel() {
  useDocVersion();
  const { session, items, index } = useChanges();
  const { readOnly, format } = useSessionState();
  const [name, setName] = useSetting(NAME_SETTING, "");
  const [show, setShow] = useSetting(SHOW_MARKS, true);
  const [error, setError] = useState("");
  useEffect(() => setError(""), [session]);
  const current = items[index];
  const removed = current ? fragmentText(current.removed) : "";
  const enabled = tracking(session.doc);
  const previous = items[index - 1] ?? items.at(-1);
  const next = items[index + 1] ?? items[0];

  const go = (item: Change) => {
    select(session, item.id);
    setError("");
    const at = item.range && session.doc.positionAt(item.range.from);
    if (at) revealScene(at.paragraphId, at.offset);
  };
  const review = async (decision: "accept" | "reject", all = false) => {
    if (!current || session !== app.session) return;
    try {
      app.flushPending();
      if (all) {
        const accepting = decision === "accept";
        const answer = await messageBox({
          message: (accepting ? "Accept" : "Reject") + " all " + items.length + " changes?",
          detail: accepting ? "Keep the script as it is and clear all review marks. One Undo restores them."
            : "Restore the earlier wording and scene order for every pending change. One Undo brings the changes back.",
          buttons: ["Cancel", accepting ? "Accept All" : "Reject All"], defaultId: 0, cancelId: 0,
        });
        if (answer !== 1 || session !== app.session) return;
      }
      // What a co-writer wrote while the question was open has not been reviewed.
      decide(session, all ? changes(session.doc).filter(now => items.some(({ id, revision }) => id === now.id && revision === now.revision)) : [current], decision);
      setError("");
      if (!all && items.length > 1) {
        const left = changes(session.doc);
        const target = left[Math.min(index, left.length - 1)];
        if (target) go(target);
      }
    } catch (reason) { setError(errorMessage(reason)); }
  };
  return <section className="track-review" aria-label="Track Changes">
    <label className="track-toggle"><input type="checkbox" disabled={readOnly} checked={enabled} onChange={event => {
      app.flushPending();
      setTracking(session, event.target.checked);
      setError("");
    }} /> Track changes</label>
    <label className="field"><span>Your name for co-writing and changes</span>
      <input value={name} placeholder={collab.name} onChange={event => setName(event.target.value)} maxLength={80} />
    </label>
    <label className="track-toggle"><input type="checkbox" checked={show} onChange={e => setShow(e.target.checked)} /> Show changes on page</label>
    {format !== "screenplay" && <p>Choose File &gt; Save As… to keep review marks and authors in a Cold Open file.</p>}
    {current && previous && next ? <>
      <div className="track-nav">
        <button className="button" onClick={() => go(previous)} disabled={items.length === 1}>Previous</button>
        <span aria-live="polite">{index + 1} of {items.length}</span>
        <button className="button" onClick={() => go(next)} disabled={items.length === 1}>Next</button>
      </div>
      <article className={"track-entry " + writerColors(items).get(current.author)}>
        <strong>{current.author}</strong>
        <small>{new Date(current.time).toLocaleString()}</small>
        {removed && <div><small>Removed</small><del>{wording(removed)}</del></div>}
        {current.move && <div>
          <small>Moved</small>
          {current.move.headings.map((heading, i) => <span key={i} className="track-moved">{heading}</span>)}
          <small>{current.move.after ? "Was after " + current.move.after : "Was first in the script"}</small>
        </div>}
        {current.added && <div><small>Added</small><ins>{wording(current.added)}</ins></div>}
        {current.range
          ? <button className="track-jump" onClick={() => go(current)}>Go to change</button>
          : <p>This passage changed again. Review the newer edit first or accept this mark to keep the current text.</p>}
        <div className="track-actions">
          <button className="button" disabled={readOnly || !current.range} onClick={() => void review("reject")}>Reject</button>
          <button className="button primary" disabled={readOnly} onClick={() => void review("accept")}>Accept</button>
        </div>
      </article>
      {items.length > 1 && <div className="track-actions">
        <button className="button" disabled={readOnly || items.some(c => !c.range && !c.inside)} onClick={() => void review("reject", true)}>Reject all…</button>
        <button className="button" disabled={readOnly} onClick={() => void review("accept", true)}>Accept all…</button>
      </div>}
    </> : <p className="track-empty">No changes to review</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}

const feature: Feature = {
  id: PANEL,
  panels: [{ id: PANEL, title: "Track Changes", side: "right", component: ReviewPanel }],
  commands: [{ id: "trackChanges.open", label: "Track Changes", menu: "Edit", group: "review", run: showReview }],
  status: [{ id: "trackChanges.status", order: 55, component: Status }],
  activate(a) {
    const attach = (s: DocumentSession) => watchChanges(s, () => collab.name);
    let stop = attach(a.session);
    a.onSession(session => { stop(); stop = attach(session); });
  },
};
export default feature;
