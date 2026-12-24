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
import { headingChanged, replacement, resumePoints, rewriteBody, rewriteSession, suggestedResume, visibleText, words } from "./model.ts";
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
  return <header className="titlebar rewrite-titlebar">
    <div className="titlebar-left">
      <strong>Rewrite scene{heading.sceneNumber && ` ${heading.sceneNumber}`}</strong>
      <span className="titlebar-name" title={seed.name}>{seed.name}{dirty && <span className="titlebar-dot" title="Unsaved changes">•</span>}</span>
    </div>
    <div className="titlebar-right">
      <button className="button" disabled={readOnly} onClick={() => void desktop.invoke(REWRITE.close)}>Close</button>
      <button className="button primary" disabled={!written || readOnly}
        title="Choose how much of the original scene to replace" onClick={() => void app.runCommand("rewrite.review")}>Review rewrite…</button>
    </div>
  </header>;
}

function Review({ seed, close }: { seed: RewriteSeed; close(): void }) {
  const [session] = useState(app.session);
  const [version] = useState(session.version);
  const [paragraphs] = useState(() => session.script().paragraphs);
  const [body] = useState(() => rewriteBody(paragraphs, seed.script.paragraphs[0]!));
  const [points] = useState(() => resumePoints(seed.original));
  const [suggestion] = useState(() => suggestedResume(seed.original, body));
  const [partial, setPartial] = useState(!!suggestion);
  const [resumeAt, setResumeAt] = useState(suggestion ?? points[0]?.id);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const resume = partial ? points.find(p => p.id === resumeAt) : undefined;
  const heading = visibleText(seed.script.paragraphs[0]!);
  const revisedHeading = visibleText(paragraphs[0]!);
  const last = body.findLast(p => !NON_PRINTING.has(p.type) && visibleText(p))!;
  const { removed, added } = useMemo(() => replacement(seed.original.slice(0, resume?.index), body), [seed, resume, body]);
  const changedHeading = headingChanged(seed.script.paragraphs[0]!, paragraphs[0]!);
  const affected = changedHeading ? [seed.script.paragraphs[0]!, ...removed] : removed;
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
      const request: RewriteRequest = { paragraphs, resumeAt: resume?.id ?? null };
      const problem = await desktop.invoke<string | null>(REWRITE.apply, request);
      if (problem) throw new Error(problem);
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
    {points.length > 0 && <div className="rewrite-scope" role="group" aria-label="Replace">
      <label><input type="radio" name="scope" checked={!partial} disabled={busy} onChange={() => setPartial(false)} /> Whole scene</label>
      <label><input type="radio" name="scope" checked={partial} disabled={busy} onChange={() => setPartial(true)} /> Opening only</label>
    </div>}
    {resume && <label className="field">
      <span>Keep the original from</span>
      <select value={resumeAt} disabled={busy} onChange={e => setResumeAt(e.target.value)}>
        {points.map(p => <option key={p.id} value={p.id}>{p.index + 1}. {p.line.slice(0, 100)}</option>)}
      </select>
      {resume.id === suggestion && <small>Your last line matches the original just before this point.</small>}
    </label>}
    {resume && <div className="rewrite-join">
      <span>Rewrite ends</span><p>{visibleText(last).slice(-200)}</p>
      <span>Original resumes</span><p>{resume.line.slice(0, 200)}</p>
    </div>}
    <p role="status">{unchanged ? "These lines already match the original." : `${summary} One Undo in the script restores the original.`}</p>
    {affected.some(p => seed.annotated.includes(p.id)) && <p>Some notes or alternate lines may need to be reattached after the rewrite.</p>}
    {removed.some(p => p.runs.some(r => r.note)) && <p>Replacing these lines also removes their inline notes.</p>}
    {error && <p role="alert">{error}</p>}
    <div className="modal-actions">
      <button className="button" disabled={busy} onClick={() => { close(); requestAnimationFrame(() => app.editor?.focus()); }}>Keep writing</button>
      <button className="button primary" disabled={busy || unchanged} onClick={() => void apply()}>
        {busy ? "Applying…" : resume ? "Replace opening" : seed.original.length ? "Replace scene" : "Add scene text"}
      </button>
    </div>
  </div>;
}

/** A separate, unsaved screenplay with its own Undo, recovery copy, and Save As destination. */
export async function rewriteWindow() {
  const seed = await desktop.invoke<RewriteSeed | null>(REWRITE.take);
  if (!seed) return null;
  app.setSession(rewriteSession(seed));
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
      component: ({ close }: ModalProps) => <Review seed={seed} close={close} />,
    }],
  });
  return <Shell titleBar={<RewriteBar seed={seed} />} />;
}
