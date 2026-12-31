import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { app, type Feature } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useApp, useEditor, useSession, useSessionState, useSetting } from "../../core/hooks.ts";
import { messageBox } from "../../core/platform.ts";
import type { DocumentSession } from "../../core/session.ts";
import { whenStill } from "../../core/when-still.ts";
import { collab } from "../collab/index.tsx";
import { NAME_SETTING } from "../collab/controller.ts";
import { useHeldRow } from "../../shell/held-focus.ts";
import { keepFocus } from "../../shell/script-focus.ts";
import { revealScene } from "../navigator/structure-data.ts";
import { decide, displayChanges, fragmentText, prepareReviewAnchor, setTracking, tracking, watchChanges, type Change } from "./model.ts";
import { checkInWorker } from "./review-check.ts";
import { reviewMarks, wording, writerColors } from "./marks.ts";
import "./track-changes.css";

const PANEL = "trackChanges";
const LARGE_REVIEW = 256;
const SHOW_MARKS = "trackChanges.showMarks";
const selection = new WeakMap<DocumentSession, string>();
interface Review {
  version: number;
  items: Change[];
  clicks: Map<string, () => void>;
}
const reviews = new WeakMap<DocumentSession, Review>();

function showReview() {
  app.setFocusMode(false);
  app.togglePanel(PANEL, true);
}

function select(session: DocumentSession, id: string) {
  if (selection.get(session) === id) return;
  selection.set(session, id);
  app.emit();
}

/** The panel's Accept and Reject must act on the edit chosen in Compare Drafts. */
export function selectForReview(id: string) {
  select(app.session, id);
  showReview();
}

/** Status and the open panel share one pass over the pending edits per document version. */
function pending(session: DocumentSession): Review {
  const { version } = session;
  let review = reviews.get(session);
  if (review?.version !== version) {
    const items = displayChanges(session);
    // ProseMirror compares callback identity too. Keep only the current IDs
    // so an edit on one line does not replace every other underline.
    const clicks = new Map<string, () => void>();
    for (const { id } of items) clicks.set(id, review?.clicks.get(id) ?? select.bind(null, session, id));
    review = { version, items, clicks };
    reviews.set(session, review);
  }
  return review;
}

function useChanges() {
  const session = useSession(), { items } = pending(session);
  const selected = useApp(a => selection.get(a.session));
  const index = Math.max(0, items.findIndex(item => item.id === selected));
  return { items, index, session };
}

// The subscription lasts for the whole session. Give it its own scope so it cannot
// keep the first editor or its list of marks alive after a switch to the outline.
function useReviewRefresh(session: DocumentSession, count: number, panel = false) {
  // Redrawing hundreds of marks between ordinary keystrokes costs more than
  // the edit. A continuous stream of edits still refreshes every two seconds.
  const delay = count >= LARGE_REVIEW ? 400 : 100;
  const subscribe = useCallback((refresh: () => void) => {
    const later = whenStill(refresh, delay);
    const off = session.onChange(() => {
      // Keep panel actions immediate. While writing, the panel can share
      // the status button's refresh instead of listing all edits on every key.
      if (!panel || app.editor?.hasFocus?.()) later();
      else { later.cancel(); refresh(); }
    });
    return () => { off(); later.cancel(); };
  }, [session, panel, delay]);
  useSyncExternalStore(subscribe, () => session.version);
}

// Opening a large review can leave thousands of neighbouring characters
// to check on the first Undo. Use short idle periods after the first draw.
function prepareUndo(session: DocumentSession) {
  const items = reviews.get(session)?.items;
  if (!items || items.length < LARGE_REVIEW || !tracking(session.doc) || typeof requestIdleCallback !== "function") return;
  let index = 0;
  const check = (idle: IdleDeadline) => {
    const until = performance.now() + Math.min(3, idle.timeRemaining());
    while (index < items.length && performance.now() < until) prepareReviewAnchor(session.doc, items[index++]!);
    if (index < items.length) handle = requestIdleCallback(check);
  };
  let handle = requestIdleCallback(check);
  return () => cancelIdleCallback(handle);
}

function Status() {
  const { items, index, session } = useChanges();
  const editor = useEditor();
  useReviewRefresh(session, items.length);
  useEffect(() => prepareUndo(session), [session]);
  const selected = useApp(a => a.ui.rightPanel === PANEL) ? items[index]?.id : undefined;
  const [show] = useSetting(SHOW_MARKS, true);
  const enabled = tracking(session.doc);
  useEffect(() => {
    // Someone may have typed since `items` was read.
    if (editor && show && items.length) {
      const current = pending(session);
      editor.setDecorations(PANEL, reviewMarks(session.doc, current.items, selected, current.clicks));
    }
  }, [editor, session, items, selected, show]);
  const drawn = show && !!items.length;
  useEffect(() => {
    // Accept All can leave thousands of underlines to remove from unchanged text.
    if (drawn && editor) return () => editor.setDecorations(PANEL, [], "gradual");
  }, [drawn, editor, session]);
  if (!enabled && !items.length) return null;
  return <button type="button" title="Review tracked changes" onClick={showReview}>
    {enabled ? "Tracking on · " : ""}{items.length} {items.length === 1 ? "change" : "changes"}
  </button>;
}

function ReviewPanel() {
  const { session, items, index } = useChanges();
  useReviewRefresh(session, items.length, true);
  const { readOnly, format } = useSessionState();
  const [name, setName] = useSetting(NAME_SETTING, "");
  const [show, setShow] = useSetting(SHOW_MARKS, true);
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(false);
  useEffect(() => setError(""), [session]);
  const current = items[index];
  const removed = current ? fragmentText(current.removed) : "";
  const enabled = tracking(session.doc);
  const previous = items[index - 1] ?? items.at(-1);
  const next = items[index + 1] ?? items[0];

  const go = (item: Change) => {
    if (session !== app.session) return;
    const current = pending(session).items.find(change => change.id === item.id);
    if (!current) return;
    select(session, current.id);
    setError("");
    const at = current.range && session.doc.positionAt(current.range.from);
    if (at) revealScene(at.paragraphId, at.offset);
  };
  const review = async (decision: "accept" | "reject", all = false) => {
    if (!current || checking || session !== app.session) return;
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
      const shown = new Map(items.map(item => [item.id, item.revision]));
      const selected = all ? pending(session).items.filter(item => shown.get(item.id) === item.revision) : [current];
      const large = session.doc.body.length >= 50_000;
      await decide(session, selected, decision, large ? async check => {
        setChecking(true);
        await checkInWorker(session, check);
        if (session !== app.session) throw new Error("The document was closed.");
        app.flushPending();
      } : undefined);
      if (session !== app.session) return;
      setError("");
      if (!all && items.length > 1) {
        const left = pending(session).items;
        const target = left[Math.min(index, left.length - 1)];
        if (target) go(target);
      }
    } catch (reason) {
      if (session === app.session) setError(errorMessage(reason));
    } finally { setChecking(false); }
  };
  // The last decision takes its button away, and a long check turns it off for a moment: neither may lose the keyboard.
  // It never goes to a setting, where the next press of Space would turn tracking off.
  const panel = useRef<HTMLElement>(null);
  const held = useHeldRow(panel, ".track-actions button", () => checking ? null
    : panel.current?.querySelector<HTMLElement>(".track-nav button:last-child:enabled") ?? panel.current?.querySelector<HTMLElement>(".track-entry, .track-empty"), [items, checking, readOnly]);
  return <section ref={panel} className="track-review" aria-label="Track Changes" {...held}>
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
      <article tabIndex={-1} className={"track-entry " + writerColors(items).get(current.author)}>
        <strong>{current.move?.proposedBy === "ai-apps" ? "Approved by " : ""}{current.author}</strong>
        {current.move?.proposedBy === "ai-apps" && <span>Suggested via AI Apps</span>}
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
        <div className="track-actions" onMouseDown={keepFocus}>
          <button className="button" disabled={checking || readOnly || !current.range} onClick={() => void review("reject")}>Reject</button>
          <button className="button primary" disabled={checking || readOnly} onClick={() => void review("accept")}>Accept</button>
        </div>
      </article>
      {items.length > 1 && <div className="track-actions" onMouseDown={keepFocus}>
        <button className="button" disabled={checking || readOnly || items.some(c => !c.range && !c.inside)} onClick={() => void review("reject", true)}>Reject all…</button>
        <button className="button" disabled={checking || readOnly} onClick={() => void review("accept", true)}>Accept all…</button>
      </div>}
    </> : <p tabIndex={-1} className="track-empty">No changes to review</p>}
    {checking && <p role="status">Checking changes…</p>}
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
