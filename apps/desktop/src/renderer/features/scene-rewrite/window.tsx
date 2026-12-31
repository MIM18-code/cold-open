import { NON_PRINTING } from "@screenplay/engine";
import { useEffect, useMemo, useState } from "react";
import { CHANNELS } from "../../../shared/api.ts";
import { REWRITE, type RewriteRequest, type RewriteSeed } from "../../../shared/channels/scene-rewrite.ts";
import { app, type ModalProps } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useDocVersion, useEditor, useSessionState } from "../../core/hooks.ts";
import { desktop } from "../../core/platform.ts";
import { Shell } from "../../shell/Shell.tsx";
import editor from "../editor/index.tsx";
import file, { clearBackup, isClosing } from "../file/index.tsx";
import print from "../print/index.tsx";
import smartPaste from "../smart-paste/index.tsx";
import { applyTheme } from "../workspace/index.tsx";
import preferences from "../writer-preferences/index.tsx";
import { differentLines } from "../revisions/compare-lines.ts";
import { MarkedLines } from "../revisions/MarkedLines.tsx";
import {
  headingChanged, replacement, resumePoints, rewriteBody, rewriteSession, suggestedResume, visibleText, words, type RewriteAnswer, type RewriteComparison,
} from "./model.ts";
import "./window.css";

function RewriteBar({ seed }: { seed: RewriteSeed }) {
  const bridge = useEditor();
  const { dirty, readOnly } = useSessionState();
  useEffect(() => {
    if (!bridge) return;
    bridge.setSelection({ paragraphId: seed.script.paragraphs[1]!.id, offset: 0 });
    bridge.focus();
  }, [bridge, seed]);
  useDocVersion();
  const written = app.session.doc.paragraphs().some((p, i) => i > 0 && p.runs.some(r => r.text.trim()));
  const heading = seed.script.paragraphs[0]!;
  return <><header className="titlebar rewrite-titlebar">
    <div className="titlebar-left">
      <strong>Rewrite scene{heading.sceneNumber && ` ${heading.sceneNumber}`}</strong>
      <span className="titlebar-name" title={seed.name}>{seed.name}{dirty && <span className="titlebar-dot" title="Unsaved changes">•</span>}</span>
    </div>
    <div className="titlebar-right">
      <button className="button" disabled={readOnly} onClick={() => void desktop.invoke(REWRITE.close)}>Close</button>
      <button className="button primary" disabled={!written || readOnly}
        title={written ? "Choose how much of the original scene to replace" : "Write something first"} onClick={() => void app.runCommand("rewrite.review")}>Review rewrite…</button>
    </div>
  </header>
  {!written && <p className="rewrite-start">Write a new version here. The original stays in your script until you replace it.</p>}
  </>;
}

/** The original scene to compare with. It outlasts the dialog: once the scene has changed, every later review is of the changed one. */
interface Source {
  opened: RewriteComparison;
  now: RewriteComparison;
}

function Review({ source, close }: { source: Source; close(): void }) {
  const [now, setNow] = useState(source.now);
  const updated = now !== source.opened;
  const [session] = useState(app.session);
  const [version] = useState(session.version);
  const [paragraphs] = useState(() => session.script().paragraphs);
  const [body] = useState(() => rewriteBody(paragraphs, source.opened.heading));
  const points = useMemo(() => resumePoints(now.original), [now]);
  const suggestion = useMemo(() => suggestedResume(now.original, body), [now, body]);
  const [partial, setPartial] = useState(!!suggestion);
  const [resumeAt, setResumeAt] = useState(suggestion ?? points[0]?.id);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const resume = partial ? points.find(p => p.id === resumeAt) : undefined;
  // The line the original was to resume from can be gone from the updated scene. The writer picks again.
  const unplaced = partial && !resume;
  const heading = visibleText(now.heading);
  // A heading the writer left alone here stays as it is in the script now.
  const newHeading = headingChanged(source.opened.heading, paragraphs[0]!) ? paragraphs[0]! : now.heading;
  const revisedHeading = visibleText(newHeading);
  const last = body.findLast(p => !NON_PRINTING.has(p.type) && visibleText(p))!;
  const { removed, added } = useMemo(() => replacement(now.original.slice(0, resume?.index), body), [now, resume, body]);
  const changedHeading = headingChanged(now.heading, newHeading);
  const affected = changedHeading ? [now.heading, ...removed] : removed;
  const scene = useMemo(() => [now.heading, ...now.original], [now]);
  const different = useMemo(() => differentLines([source.opened.heading, ...source.opened.original], scene), [source, scene]);
  const unchanged = !removed.length && !added.length && !changedHeading;
  let summary = "Update the heading.";
  if (removed.length && added.length) summary = `Replace ${words(removed)} with ${words(added)}.`;
  else if (removed.length) summary = `Remove ${words(removed)}.`;
  else if (added.length) summary = `Add ${words(added)} under the heading.`;
  const apply = async () => {
    if (busy || isClosing()) return;
    app.flushPending();
    if (session !== app.session || version !== session.version) {
      setError("Your rewrite changed. Go back and review it again.");
      return;
    }
    setBusy(true);
    setError("");
    session.setReadOnly(true);
    try {
      const request: RewriteRequest = { paragraphs: [{ ...paragraphs[0]!, runs: newHeading.runs }, ...paragraphs.slice(1)], resumeAt: resume?.id ?? null };
      const answer = await desktop.invoke<RewriteAnswer>(REWRITE.apply, request);
      if (answer && typeof answer === "object") {
        source.now = answer.changed;
        setNow(source.now);
        throw new Error("The original scene changed, so nothing was replaced. Check the current version, then replace it.");
      }
      if (answer) throw new Error(answer);
      await clearBackup(session).catch(() => undefined);
      await desktop.invoke(CHANNELS.closeAllowed);
    } catch (e) {
      session.setReadOnly(false);
      const message = errorMessage(e);
      if (app.ui.modal?.id !== "rewrite.review") app.toast(message, "error");
      setError(message);
      setBusy(false);
    }
  };
  return <div className="rewrite-review">
    <p className="rewrite-heading">{heading || "Untitled scene"}</p>
    {heading !== revisedHeading && <p>New heading <strong>{revisedHeading}</strong></p>}
    {updated && <div className="field">
      <span>The original scene now</span>
      <MarkedLines name="The original scene now" lines={scene} different={different} />
    </div>}
    {(points.length > 0 || partial) && <div className="rewrite-scope" role="group" aria-label="Replace">
      <label><input type="radio" name="scope" checked={!partial} disabled={busy} onChange={() => setPartial(false)} /> Whole scene</label>
      <label><input type="radio" name="scope" checked={partial} disabled={busy} onChange={() => setPartial(true)} /> Opening only</label>
    </div>}
    {partial && <label className="field">
      <span>Keep the original from</span>
      <select value={resume?.id ?? ""} disabled={busy} onChange={e => setResumeAt(e.target.value)}>
        {unplaced && <option value="" disabled>Choose a line</option>}
        {points.map(p => <option key={p.id} value={p.id}>{p.index + 1}. {p.line.slice(0, 100)}</option>)}
      </select>
      {resume && resume.id === suggestion && <small>Your last line matches the original just before this point.</small>}
    </label>}
    {resume && <div className="rewrite-join">
      <span>Rewrite ends</span><p>{visibleText(last).slice(-200)}</p>
      <span>Original resumes</span><p>{resume.line.slice(0, 200)}</p>
    </div>}
    <p role="status">{unplaced ? "Choose the line where the original continues." : unchanged ? "These lines already match the original." : `${summary} One Undo in the script restores the original.`}</p>
    {!unplaced && affected.some(p => now.annotated.includes(p.id)) && <p>Some notes or alternate lines may need to be reattached after the rewrite.</p>}
    {!unplaced && removed.some(p => p.runs.some(r => r.note)) && <p>Replacing these lines also removes their inline notes.</p>}
    {error && <p role="alert">{error}</p>}
    <div className="modal-actions">
      <button className="button" disabled={busy} onClick={() => { close(); requestAnimationFrame(() => app.editor?.focus()); }}>Keep writing</button>
      <button className="button primary" disabled={busy || unchanged || unplaced} onClick={() => void apply()}>
        {busy ? "Applying…" : partial ? updated ? "Replace the updated opening" : "Replace opening" : !now.original.length ? "Add scene text" : updated ? "Replace the updated scene" : "Replace scene"}
      </button>
    </div>
  </div>;
}

/** A separate, unsaved screenplay with its own Undo, recovery copy, and Save As destination. */
export async function rewriteWindow() {
  const seed = await desktop.invoke<RewriteSeed | null>(REWRITE.take);
  if (!seed) return null;
  app.setSession(rewriteSession(seed));
  const opened: RewriteComparison = { heading: seed.script.paragraphs[0]!, original: seed.original, annotated: seed.annotated };
  const source: Source = { opened, now: opened };
  app.register(editor);
  app.register(preferences);
  app.register(smartPaste);
  const saves = file.commands?.filter(c => c.id === "file.save" || c.id === "file.saveAs");
  app.register({ ...file, commands: saves?.map(c => ({ ...c, label: c.id === "file.save" ? "Save Rewrite" : "Save Rewrite As…" })) });
  app.register({ ...print, commands: [] });
  app.register({
    id: "rewrite-window",
    activate: a => applyTheme(a.setting("appearance.theme", "system")),
    commands: [{
      id: "rewrite.review", label: "Review Rewrite…", menu: "Script",
      enabled: a => !a.session.readOnly && !a.ui.modal,
      run(a) {
        a.flushPending();
        rewriteBody(a.session.doc.paragraphs(), seed.script.paragraphs[0]!);
        a.openModal("rewrite.review");
      },
    }],
    modals: [{
      id: "rewrite.review", title: "Review Rewrite", width: 510,
      component: ({ close }: ModalProps) => <Review source={source} close={close} />,
    }],
  });
  return <Shell titleBar={<RewriteBar seed={seed} />} />;
}
