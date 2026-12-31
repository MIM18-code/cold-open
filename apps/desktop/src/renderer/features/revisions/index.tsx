// Production revisions: Revision Mode (Final Draft's Track Revisions), revision sets and their colors, clearing
// marks, locked pages and locked scene numbers. The rules live in the engine (revisions.ts, pagination.ts and the
// scene numbering in structure.ts); tracking.ts marks changes as they are made, marks.ts draws them.
import {
  OMITTED, clearRevisionMarks, currentRevisionSet, hasSceneNumbers, isOmitted, lockPages, newRevisionSet, omitScene, omittedParagraphs, pageLocks,
  revisionColor, revisionDate, revisionLabel, revisionSource, revisionState, sceneNumbersLocked, setSceneNumbersLocked, unlockPages, unomitScene,
  updateRevisionState, type Paragraph, type RevisionSet, type RevisionState, type Scene, type ScreenplayDoc,
} from "@screenplay/engine";
import { useMemo, useState, useSyncExternalStore } from "react";
import type * as Y from "yjs";

import { app, type App, type Feature, type ModalProps } from "../../core/app.ts";
import { useSession, useSessionState } from "../../core/hooks.ts";
import { messageBox } from "../../core/platform.ts";
import { LOCAL_ORIGIN, type DocumentSession } from "../../core/session.ts";
import { whenStill } from "../../core/when-still.ts";
import { starterHeading } from "../navigator/structure-model.ts";
import { paginateForPrint, readPrintSettings } from "../print/options.ts";
import { latestPaginatedScript, onPagination } from "../print/latest.ts";
import { revisionDecorations, revisionLineDecorations, revisionStyles } from "./marks.ts";
import { trackSession, transactionAddsRevision } from "./tracking.ts";
import "./revisions.css";
import { StructuralMoveConflicts, StructuralMoveStatus } from "./move-conflicts.tsx";
import { SceneNumberConflicts, SceneNumberStatus } from "./conflicts.tsx";

const SOURCE = "revisions";
const LINES_SOURCE = "revisions:lines";

export interface MetaStore<T> {
  subscribe(onChange: () => void): () => void;
  getSnapshot(): T;
}

function sameRevisionState(a: RevisionState, b: RevisionState): boolean {
  if (a === b) return true;
  if (a.tracking !== b.tracking || a.showMarks !== b.showMarks || a.currentSetId !== b.currentSetId || a.sets.length !== b.sets.length) return false;
  return a.sets.every((set, i) => {
    const other = b.sets[i]!;
    return set.id === other.id && set.name === other.name && set.color === other.color
      && set.mark === other.mark && set.date === other.date && set.style === other.style && set.textColor === other.textColor;
  });
}

function createDocMetaStore<T>(
  doc: ScreenplayDoc,
  keys: readonly string[],
  read: (doc: ScreenplayDoc) => T,
  same: (a: T, b: T) => boolean,
): MetaStore<T> {
  const listeners = new Set<() => void>();
  let observing = false;
  let hasSnapshot = false;
  let snapshot!: T;

  const refresh = (): boolean => {
    const next = read(doc);
    if (hasSnapshot && same(snapshot, next)) return false;
    snapshot = next;
    hasSnapshot = true;
    return true;
  };

  const onMeta = (event: Y.YMapEvent<unknown>) => {
    if (!keys.some((key) => event.keysChanged.has(key))) return;
    if (refresh()) {
      for (const listener of [...listeners]) listener();
    }
  };

  const subscribe = (onChange: () => void) => {
    listeners.add(onChange);
    if (!observing) {
      observing = true;
      refresh();
      doc.meta.observe(onMeta);
    }
    return () => {
      listeners.delete(onChange);
      if (listeners.size === 0 && observing) {
        doc.meta.unobserve(onMeta);
        observing = false;
      }
    };
  };

  const getSnapshot = (): T => {
    if (!observing) refresh();
    return snapshot;
  };

  return { subscribe, getSnapshot };
}

const revisionStores = new WeakMap<ScreenplayDoc, MetaStore<RevisionState>>();
const pageLockStores = new WeakMap<ScreenplayDoc, MetaStore<boolean>>();

export function revisionStateStore(doc: ScreenplayDoc): MetaStore<RevisionState> {
  let store = revisionStores.get(doc);
  if (!store) {
    store = createDocMetaStore(doc, ["revisions", "fdx"], revisionState, sameRevisionState);
    revisionStores.set(doc, store);
  }
  return store;
}

export function pageLockedStore(doc: ScreenplayDoc): MetaStore<boolean> {
  let store = pageLockStores.get(doc);
  if (!store) {
    store = createDocMetaStore(doc, ["pageLocks", "fdx"], (d) => !!pageLocks(d)?.length, Object.is);
    pageLockStores.set(doc, store);
  }
  return store;
}

/** The open document's revision state, updated only when revision metadata changes. */
function useRevisionState(): RevisionState {
  const session = useSession();
  const store = revisionStateStore(session.doc);
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

function usePageLocked(): boolean {
  const session = useSession();
  const store = pageLockedStore(session.doc);
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

/**
 * Production settings (Revision Mode, the sets, locks) are not edits to the script: they save with it and sync
 * to co-writers, but Undo leaves them alone, so undoing a typo never turns Revision Mode off.
 */
const SETTINGS_ORIGIN = "revisions-settings";

function settle<T>(target: App, apply: () => T): T {
  let result!: T;
  target.session.doc.ydoc.transact(() => {
    result = apply();
  }, SETTINGS_ORIGIN);
  target.refreshMenu();
  return result;
}

// A new message takes the place of the last one about the same thing, so none says what is no longer true.
const MODE_NOTICE = "revisions.mode", MARKS_NOTICE = "revisions.marks", PAGES_NOTICE = "revisions.pages", NUMBERS_NOTICE = "revisions.numbers", SCENE_NOTICE = "revisions.scene";

function change(target: App, update: (state: RevisionState) => Partial<RevisionState>): RevisionState {
  target.clearToast(MODE_NOTICE);
  return settle(target, () => updateRevisionState(target.session.doc, update));
}

/** Turn Revision Mode on or off. Turning it on with no revision set starts the first one (Blue). */
function toggleTracking(target: App): void {
  const state = revisionState(target.session.doc);
  if (state.tracking) {
    change(target, () => ({ tracking: false }));
    return;
  }
  if (currentRevisionSet(state)) {
    change(target, () => ({ tracking: true }));
    return;
  }
  const set = state.sets.at(-1) ?? newRevisionSet(state);
  change(target, (current) => ({ sets: current.sets.includes(set) ? current.sets : [...current.sets, set], currentSetId: set.id, tracking: true }));
  target.toast(`Revision Mode is on: ${revisionLabel(set)}`, "info", MODE_NOTICE);
}

function addSet(target: App, set: RevisionSet): void {
  change(target, (state) => ({ sets: [...state.sets, set], currentSetId: set.id, tracking: true }));
}

function lockScriptPages(target: App): void {
  const session = target.session;
  const pagination = paginateForPrint(session.script(), readPrintSettings(target.settings), pageLocks(session.doc));
  const locks = settle(target, () => lockPages(session.doc, pagination));
  target.toast(`Locked ${locks.length} ${locks.length === 1 ? "page" : "pages"}. Changes now flow onto A-pages.`, "success", PAGES_NOTICE);
}

function sceneAtCaret(target: App): Scene | undefined {
  const id = target.editor?.currentParagraphId();
  if (!id || starterHeading({ paragraphs: target.session.doc.paragraphs() })) return undefined;
  return target.session.doc.scenes().find((scene) => scene.paragraphIds.includes(id));
}

/**
 * The OMITTED heading of the scene at the caret, when it keeps text to restore or stands in for a heading that was
 * retyped as another element and is still in the script.
 */
function omittedAtCaret(target: App): string | undefined {
  const scene = sceneAtCaret(target);
  if (!scene) return undefined;
  const doc = target.session.doc;
  const heading = doc.paragraph(scene.headingId);
  return isOmitted(heading) && (omittedParagraphs(heading).length || retypedLine(doc, heading)) ? heading.id : undefined;
}

/**
 * The line an OMITTED heading that kept no paragraphs stands in for: a heading retyped as another element is still
 * in the script, and the placeholder carries its scene ID (its paragraph ID when it had none). Only while scene
 * numbers are locked, because the follow-up that clears the placeholder once the heading is back runs only then.
 */
function retypedLine(doc: ScreenplayDoc, omitted: Paragraph): Paragraph | undefined {
  if (!sceneNumbersLocked(doc) || omitted.sceneId === undefined || omittedParagraphs(omitted).length) return undefined;
  return doc.paragraphs().find((paragraph) => paragraph.id !== omitted.id && paragraph.type !== "sceneHeading"
    && (paragraph.sceneId ?? paragraph.id) === omitted.sceneId);
}

function omitSceneAtCaret(target: App): void {
  const scene = sceneAtCaret(target);
  if (!scene || isOmitted(target.session.doc.paragraph(scene.headingId))) return;
  target.session.edit(() => omitScene(target.session.doc, scene.sceneId));
  // On the OMITTED heading, so that Restore Omitted Scene is at hand and typing does not go into the scene before.
  const heading = target.session.doc.scenes().find(({ sceneId }) => sceneId === scene.sceneId);
  if (heading) target.editor?.setSelection({ paragraphId: heading.headingId, offset: OMITTED.length });
  const name = scene.number ? `Scene ${scene.number}` : "The scene";
  target.toast(`${name} is omitted. Its text stays with the OMITTED heading. Restore Omitted Scene brings it back.`, "info", SCENE_NOTICE);
}

// ----- The Revisions dialog --------------------------------------------------------------------------------

/** Colors for the picker: White, the first round and the second. */
const COLOR_CHOICES = Array.from({ length: 17 }, (_, index) => revisionColor(index));

function NewSetForm({ state, readOnly, onCreate, onCancel }: { state: RevisionState; readOnly: boolean; onCreate: (set: RevisionSet) => void; onCancel: () => void }) {
  const suggested = useMemo(() => newRevisionSet(state), [state]);
  const [color, setColor] = useState(COLOR_CHOICES.findIndex((choice) => choice.value === suggested.color && suggested.name.startsWith(choice.name)));
  const [name, setName] = useState(suggested.name);
  const [date, setDate] = useState(revisionDate());
  const [mark, setMark] = useState("*");
  const pick = (index: number) => {
    const previous = COLOR_CHOICES[color];
    // A name still following the color follows the new one.
    if (!previous || name === `${previous.name} Rev.`) setName(`${COLOR_CHOICES[index]!.name} Rev.`);
    setColor(index);
  };
  const create = () => {
    const choice = COLOR_CHOICES[color] ?? revisionColor(state.sets.length + 1);
    onCreate({ ...suggested, name: name.trim() || `${choice.name} Rev.`, color: choice.value, date: date.trim(), mark: mark.trim() || "*" });
  };
  return (
    <form className="revisions-new" onSubmit={(event) => { event.preventDefault(); create(); }}>
      <label className="field">
        <span>Color</span>
        <select name="color" value={color} onChange={(event) => pick(Number(event.target.value))}>
          {COLOR_CHOICES.map((choice, index) => <option key={choice.name} value={index}>{choice.name}</option>)}
        </select>
      </label>
      <label className="field">
        <span>Name</span>
        <input name="name" autoFocus value={name} onChange={(event) => setName(event.target.value)} />
      </label>
      <label className="field">
        <span>Date</span>
        <input name="date" value={date} placeholder="10/30/26" onChange={(event) => setDate(event.target.value)} />
      </label>
      <label className="field">
        <span>Mark</span>
        <input name="mark" value={mark} maxLength={2} onChange={(event) => setMark(event.target.value)} />
      </label>
      <div className="modal-actions">
        <button type="button" className="button" onClick={onCancel}>Cancel</button>
        <button type="submit" className="button primary" disabled={readOnly}>Create revision set</button>
      </div>
    </form>
  );
}

function RevisionsModal({ close, props }: ModalProps<{ mode?: "new" | "clear" } | undefined>) {
  const state = useRevisionState();
  // A dialog left open while the writer joins as a read-only guest must stop writing, as the commands do.
  const { readOnly } = useSessionState();
  const clearing = props?.mode === "clear";
  const [adding, setAdding] = useState(!readOnly && (props?.mode === "new" || !state.sets.length));
  const clear = (setId: string | null) => {
    const count = app.session.edit(() => clearRevisionMarks(app.session.doc, setId));
    app.toast(count ? "Cleared the revision marks. Undo brings them back." : "There were no revision marks to clear.", count ? "success" : "info", MARKS_NOTICE);
  };
  return (
    <div className="revisions-form">
      <div className="revisions-checks">
        <label className="revisions-check">
          <input type="checkbox" name="tracking" checked={state.tracking} disabled={readOnly} onChange={() => toggleTracking(app)} />
          <span>Revision Mode</span>
        </label>
        <label className="revisions-check">
          <input type="checkbox" name="showMarks" checked={state.showMarks} disabled={readOnly} onChange={(event) => change(app, () => ({ showMarks: event.target.checked }))} />
          <span>Show revision marks</span>
        </label>
      </div>
      {state.sets.length ? (
        <ul className="revisions-list">
          {state.sets.map((set) => (
            <li key={set.id} className={`revisions-row${set.id === state.currentSetId ? " current" : ""}`} data-set={set.id}>
              <input type="radio" name="current" aria-label={`Use ${set.name}`} checked={set.id === state.currentSetId} disabled={readOnly}
                onChange={() => change(app, () => ({ currentSetId: set.id }))} />
              <span className="revisions-swatch" style={{ background: set.color }} />
              <span className="revisions-row-name">{revisionLabel(set)}</span>
              <span className="revisions-row-meta">{set.mark}</span>
              {state.sets.length > 1 ? <button type="button" className="button" disabled={readOnly} onClick={() => clear(set.id)}>Clear marks</button> : null}
            </li>
          ))}
        </ul>
      ) : <p className="revisions-empty">No revision sets yet.</p>}
      {adding
        ? <NewSetForm state={state} readOnly={readOnly} onCreate={(set) => (addSet(app, set), setAdding(false))}
            onCancel={state.sets.length ? () => setAdding(false) : close} />
        : clearing ? null : <button type="button" className="button" disabled={readOnly} onClick={() => setAdding(true)}>New revision set…</button>}
      {adding ? null : clearing ? <div className="modal-actions">
        <button type="button" className="button" onClick={close}>Close</button>
        <button type="button" className="button primary" autoFocus disabled={readOnly} onClick={() => { clear(null); close(); }}>Clear all marks</button>
      </div> : <div className="modal-actions">
        {state.sets.length ? <button type="button" className="button" disabled={readOnly} onClick={() => clear(null)}>Clear all marks</button> : null}
        <button type="button" className="button primary" autoFocus onClick={close}>Done</button>
      </div>}
    </div>
  );
}

// ----- Status bar ------------------------------------------------------------------------------------------

function RevisionStatus() {
  const state = useRevisionState();
  const locked = usePageLocked();
  const set = currentRevisionSet(state);
  if (!state.tracking && !locked) return null;
  return (
    <button type="button" className="revisions-status" title="Revisions" onClick={() => app.openModal("revisions.manage")}>
      {state.tracking && set ? <><span className="revisions-swatch" style={{ background: set.color }} />{revisionLabel(set)}</> : null}
      {locked ? <span>{state.tracking ? "· " : ""}Pages locked</span> : null}
    </button>
  );
}

// ----- Marks in the editor ---------------------------------------------------------------------------------

/** Keep the editor's revision marks and the per-set styles current. Returns a function that stops. */
function startMarks(target: App): () => void {
  const style = document.createElement("style");
  style.dataset.feature = "revisions";
  document.head.append(style);
  let editor = target.editor;
  let css = "";
  let lastState: RevisionState | undefined;
  let drawn = 0;
  let drawnLines = false;
  let state = revisionState(target.session.doc);
  let attachedSession = target.session;
  /** The marks in the margin: on the lines of these pages, so drawn again with each new pagination. */
  const drawLines = (refresh = false) => {
    const pages = latestPaginatedScript();
    const lines = drawn && pages?.sessionId === target.session.id
      ? revisionLineDecorations(revisionSource(target.session.doc), pages.pagination, revisionState(target.session.doc)) : [];
    if (lines.length || drawnLines) {
      target.editor?.setDecorations(LINES_SOURCE, lines, refresh && drawnLines && lines.length ? "gradual" : undefined);
    }
    drawnLines = lines.length > 0;
  };
  const draw = () => {
    schedule.cancel();
    const doc = target.session.doc;
    state = revisionState(doc);
    const changed = state !== lastState;
    if (changed) {
      lastState = state;
      const next = revisionStyles(state);
      if (next !== css) style.textContent = css = next;
    }
    const decorations = state.showMarks
      ? revisionDecorations(revisionSource(doc), state)
      : [];
    // A script with no revisions (most of them) never touches the editor's decorations.
    if (decorations.length || drawn) {
      // Replacing many passages can invalidate every tint. Yield between
      // batches on redraw, but opening a draft and changing settings are immediate.
      target.editor?.setDecorations(SOURCE, decorations, !changed && drawn && decorations.length ? "gradual" : undefined);
    }
    drawn = decorations.length;
    // Typing moves the marks with the text until the next pagination. Showing, hiding or clearing them shows at once.
    if (changed || !drawn) drawLines();
  };
  // The editor moves existing tints with the text. Give a long list the
  // same pause as Track Changes, but show changes to revision settings promptly.
  const schedule = whenStill(draw, () => drawn >= 256 && state === lastState ? 400 : 150);
  const offPages = onPagination(() => {
    // Print can publish the new script before our session listener runs.
    // Drawing now would lose track of those stars when the listener resets.
    if (target.session !== attachedSession) return;
    if (!drawn) draw();
    drawLines(true);
  });
  const onMeta = (event: Y.YMapEvent<unknown>) => {
    if (!event.keysChanged.has("revisions") && !event.keysChanged.has("fdx") && !event.keysChanged.has("fdxDeletedText")) return;
    state = revisionState(attachedSession.doc);
    schedule();
  };
  const onUpdate = (_u: Uint8Array, origin: unknown, _d: Y.Doc, transaction: Y.Transaction) => {
    if (!(transaction.changed as Map<unknown, unknown>).has(attachedSession.doc.body)) return;
    if (origin === LOCAL_ORIGIN && !drawn && !(state.showMarks && state.tracking)
      && !transactionAddsRevision(attachedSession.doc, transaction)) return;
    schedule();
  };
  const attach = (session: DocumentSession) => {
    attachedSession = session;
    state = revisionState(session.doc);
    session.doc.meta.observe(onMeta);
    session.doc.ydoc.on("update", onUpdate);
    return () => {
      session.doc.meta.unobserve(onMeta);
      session.doc.ydoc.off("update", onUpdate);
    };
  };
  let offDoc = attach(target.session);
  let offTracking = trackSession(target.session);
  const resetMarks = () => {
    // A new editor or document starts without decorations, even if the
    // revision settings are unchanged.
    drawn = 0;
    drawnLines = false;
    lastState = undefined;
    draw();
  };
  const offSession = target.onSession((session: DocumentSession) => {
    offDoc();
    offTracking();
    offDoc = attach(session);
    offTracking = trackSession(session);
    resetMarks();
  });
  const offApp = target.subscribe(() => {
    if (target.editor === editor) return;
    editor = target.editor;
    if (editor) resetMarks();
  });
  draw();
  return () => {
    schedule.cancel();
    offPages();
    offDoc();
    offTracking();
    offSession();
    offApp();
    style.remove();
  };
}

const state = (a: App) => revisionState(a.session.doc);
// Production settings change the shared document, which a read-only guest may not do.
const writable = (a: App) => !a.session.readOnly;

const feature: Feature = {
  id: "revisions",
  commands: [
    { id: "revisions.moveConflicts", label: "Scene Move Conflicts…", menu: "Production", group: "conflicts", run: (a) => a.openModal("revisions.moveConflicts") },
    { id: "revisions.numberConflicts", label: "Scene Number Conflicts…", menu: "Production", group: "conflicts", run: (a) => a.openModal("revisions.numberConflicts") },
    { id: "revisions.mode", label: "Revision Mode", menu: "Production", group: "revisions", enabled: writable, run: (a) => toggleTracking(a), checked: (a) => state(a).tracking },
    { id: "revisions.current", label: "Current Revision…", menu: "Production", group: "revisions", enabled: writable, run: (a) => a.openModal("revisions.manage") },
    { id: "revisions.newSet", label: "New Revision Set…", menu: "Production", group: "revisions", enabled: writable, run: (a) => a.openModal("revisions.manage", { mode: "new" }) },
    {
      id: "revisions.clear", label: "Clear Revision Marks…", menu: "Production", group: "revisions",
      enabled: (a) => writable(a) && state(a).sets.length > 0, run: (a) => a.openModal("revisions.manage", { mode: "clear" }),
    },
    {
      // The setting lives in the shared document, so a read-only guest cannot change it.
      id: "revisions.showMarks", label: "Show Revision Marks", menu: "Production", group: "revisions", enabled: writable,
      checked: (a) => state(a).showMarks, run: (a) => change(a, (current) => ({ showMarks: !current.showMarks })),
    },
    { id: "revisions.lockPages", label: "Lock Pages", menu: "Production", group: "locking", enabled: writable, run: (a) => lockScriptPages(a) },
    {
      id: "revisions.unlockPages", label: "Unlock Pages", menu: "Production", group: "locking",
      enabled: (a) => writable(a) && !!pageLocks(a.session.doc)?.length,
      // Undo leaves the locks alone (see SETTINGS_ORIGIN), and locking again can't bring back the old page numbers.
      run: async (a) => {
        const session = a.session;
        const answer = await messageBox({ type: "warning", message: "Unlock pages?", detail: "Pages will be renumbered in order. This can't be undone.", buttons: ["Cancel", "Unlock"], defaultId: 0, cancelId: 0 });
        if (answer !== 1 || a.session !== session || session.readOnly) return;
        settle(a, () => unlockPages(session.doc));
        a.toast("Unlocked the pages. Pages number sequentially again.", "info", PAGES_NOTICE);
      },
    },
    {
      id: "revisions.lockScenes", label: "Lock Scene Numbers", menu: "Production", group: "locking", enabled: writable,
      checked: (a) => sceneNumbersLocked(a.session.doc),
      run: (a) => {
        const locked = !sceneNumbersLocked(a.session.doc);
        settle(a, () => setSceneNumbersLocked(a.session.doc, locked));
        a.toast(locked ? hasSceneNumbers(a.session.doc.paragraphs()) ? "Scene numbers are locked. New scenes get A-numbers."
          : "Scene numbers are locked, but no scenes are numbered yet. Choose Script > Number Scenes to number them." : "Scene numbers are unlocked. Number Scenes renumbers them.", "info", NUMBERS_NOTICE);
      },
    },
    {
      id: "revisions.omitScene", label: "Omit Scene", menu: "Production", group: "locking",
      enabled: (a) => {
        const scene = sceneAtCaret(a);
        return writable(a) && !!scene && !isOmitted(a.session.doc.paragraph(scene.headingId));
      },
      run: (a) => omitSceneAtCaret(a),
    },
    {
      id: "revisions.restoreScene", label: "Restore Omitted Scene", menu: "Production", group: "locking",
      enabled: (a) => writable(a) && !!omittedAtCaret(a),
      run: (a) => {
        const heading = omittedAtCaret(a);
        if (!heading) return;
        const doc = a.session.doc;
        const line = retypedLine(doc, doc.paragraph(heading));
        if (line && a.editor) {
          // Retyping the line by hand brings this scene back, so Restore does exactly that: the line loses a
          // parenthetical's parentheses, and the OMITTED line goes with no deletion mark. A paste over the line
          // can have cleared the number it kept, so it takes the placeholder's in the same edit.
          a.editor.setSelection({ paragraphId: line.id, offset: 0 });
          a.editor.setElementType("sceneHeading", doc.paragraph(heading).sceneNumber);
        } else if (!a.session.edit(() => unomitScene(a.session.doc, heading))) return;
        a.toast("Restored the omitted scene.", "success", SCENE_NOTICE);
      },
    },
  ],
  modals: [{ id: "revisions.moveConflicts", title: "Scene Move Conflicts", width: 660, component: StructuralMoveConflicts }, { id: "revisions.numberConflicts", title: "Scene Number Conflicts", width: 660, component: SceneNumberConflicts }, { id: "revisions.manage", title: "Revisions", width: 520, component: RevisionsModal }],
  status: [{ id: "revisions.moveConflicts", order: 58, component: StructuralMoveStatus }, { id: "revisions.numberConflicts", order: 59, component: SceneNumberStatus }, { id: "revisions", order: 60, component: RevisionStatus }],
  activate: (a) => startMarks(a),
};

export default feature;
