import { useEffect, useState, useSyncExternalStore } from "react";
import { app, type Feature, type ModalProps } from "../../core/app.ts";
import { useEditor, useSessionState, useSetting } from "../../core/hooks.ts";
import { desktop } from "../../core/platform.ts";
import { inOtherTextField } from "../../core/keyboard.ts";
import { buildTakeContext } from "../dictation/context.ts";
import { cancelAiRetry, openAiSetup, openAiSetupFor, retryWhenAiReady } from "../assistant/setup.ts";
import { ELEMENT_LABELS } from "../editor/rules.ts";
import { DICTATION, formattedByText, type FormatterFix, type FormatterReadiness } from "../../../shared/channels/dictation.ts";
import { formatAccelerator } from "../../shell/Shell.tsx";
import { FormatWithSetting } from "../dictation/Settings.tsx";
import { DraftFormatController } from "./controller.ts";
import { hasSelection } from "./target.ts";
import { AUTO_INCOMING, AUTO_INCOMING_DEFAULT, IncomingFormatter } from "./incoming.ts";
import { FormatterGate, type FormatterProblem } from "./gate.ts";
import "./format-draft.css";

const SHORTCUT = "CmdOrCtrl+Shift+Enter";
export const formatterGate = new FormatterGate({
  check: () => desktop.invoke<FormatterReadiness>(DICTATION.readiness),
  openSetup: (purpose) => purpose ? openAiSetupFor(purpose) : openAiSetup(),
  showProblem: (problem, purpose) => app.openModal("format-draft.problem", { ...problem, purpose }),
  modalOpen: () => !!app.ui.modal,
  subscribe: (listener) => app.subscribe(listener),
  whenSetupDone: retryWhenAiReady,
  cancelSetupWait: cancelAiRetry,
});
/** Turns Auto-format on only with a formatter that can run; otherwise setup comes first and Auto-format stays off. */
export async function turnOnAutoFormat(): Promise<void> {
  const on = () => void app.setSetting(AUTO_INCOMING, true);
  if (await formatterGate.ensure(on, "Auto-format")) on();
}
export const draftFormatter = new DraftFormatController({
  session: () => app.session, editor: () => app.editor,
  context: (target) => buildTakeContext(app.session.script(), target.from.paragraphId, target.from.offset),
  invoke: (...args) => desktop.invoke(...args),
  alwaysReview: () => app.setting("draftFormat.alwaysReview", false),
  offerFormatterSetup: () => openAiSetupFor("Format Draft"),
  ensureReady: (resume) => formatterGate.ensure(resume, "Format Draft"),
  cancelReady: () => formatterGate.cancel(),
  review: () => app.openModal("format-draft.review"),
  notify: (message, error) => app.toast(message, error === true ? "error" : error === false ? "info" : "success"),
  takeHeld: (session, target) => incomingFormatter.takeHeld(session, target),
  heldContinuation: (session, selection, caret) => incomingFormatter.heldContinuation(session, selection, caret),
  clearHeld: (target) => incomingFormatter.clearHeld(target),
});
export const incomingFormatter = new IncomingFormatter({
  session: () => app.session, editor: () => app.editor,
  context: target => buildTakeContext(app.session.script(), target.from.paragraphId, target.from.offset),
  invoke: (...args) => desktop.invoke(...args),
  enabled: () => app.setting(AUTO_INCOMING, AUTO_INCOMING_DEFAULT),
  notify: (message, error) => app.toast(message, error ? "error" : "info"),
});
function useDraftFormat() { return useSyncExternalStore(draftFormatter.subscribe, draftFormatter.snapshot); }
function FormatButton() {
  const state = useDraftFormat();
  const editor = useEditor();
  const { readOnly } = useSessionState();
  const [automatic, setAutomatic] = useSetting(AUTO_INCOMING, AUTO_INCOMING_DEFAULT);
  const [checkingAuto, setCheckingAuto] = useState(false);
  const pending = useSyncExternalStore(incomingFormatter.subscribe, incomingFormatter.snapshot);
  const [scope,setScope] = useState("current paragraph");
  useEffect(() => {
    const update = () => { const s=editor?.getSelection(); setScope(s && (s.anchor.paragraphId!==s.head.paragraphId || s.anchor.offset!==s.head.offset) ? "selected passage" : "current paragraph"); };
    update(); return editor?.onSelectionChange(update);
  }, [editor]);
  if (!editor) return null;
  return <div className="draft-format-toolbar" role="group" aria-label="Draft formatting">
    <button className="button draft-format-button" disabled={readOnly || state.phase !== "idle"}
      title={`Turn the ${scope} into screenplay format (${formatAccelerator(app.commands.find((c)=>c.id==="draftFormat.run")?.accelerator ?? SHORTCUT)}). Undo brings the original back.`}
      onMouseDown={(event) => event.preventDefault()} onClick={() => void app.runCommand("draftFormat.run")}>
      <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 3h12M2 7h7M5 11h9M5 14h9" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
      {state.phase === "working" ? "Formatting…" : "Format Draft"}
    </button>
    {state.phase === "working" ? <button className="icon-button" onClick={() => draftFormatter.cancel()}>Cancel</button> : null}
    <button className="button auto-format-toggle" disabled={checkingAuto} aria-label="Auto-format incoming text" aria-pressed={automatic}
      title={`Auto-format is ${automatic ? "on" : "off"}. When on, text you dictate or paste is put into screenplay format as it arrives.`}
      onMouseDown={event => event.preventDefault()} onClick={() => {
        if (!automatic) {
          setCheckingAuto(true);
          void turnOnAutoFormat().finally(() => setCheckingAuto(false));
          return;
        }
        incomingFormatter.cancel();
        setAutomatic(false);
      }}><span className="auto-format-switch" aria-hidden="true" />Auto-format</button>
    {pending ? <span className="incoming-format-status" role="status">Formatting incoming text…</span> : null}
  </div>;
}
function Review({ close }: ModalProps) {
  const state = useDraftFormat();
  const { readOnly } = useSessionState();
  useEffect(() => () => { if (draftFormatter.snapshot().phase === "review") draftFormatter.cancel(); }, []);
  if (!state.take || !state.target) return <p>Your original draft has not been changed.</p>;
  return <div className="draft-format-review">
    <p>Only this passage will change. One Undo restores the original.{state.take.formattedBy ? ` ${formattedByText(state.take.formattedBy)}.` : ""}</p>
    {!!state.warnings?.length && <div className="draft-format-warnings" role="status"><strong>Check these before applying</strong><ul>{state.warnings.map((w) => <li key={w}>{w}</li>)}</ul></div>}
    <div className="draft-format-columns">
      <section><h3>Original draft</h3><pre>{state.target.text}</pre></section>
      <section><h3>Formatted screenplay</h3>{state.take.elements.map((e, i) => <div className={`draft-format-element draft-format-${e.type}`} key={i}><span>{ELEMENT_LABELS[e.type]}</span><p>{e.text}</p></div>)}</section>
    </div>
    <div className="modal-actions"><button className="button" onClick={close}>Keep original</button><button className="button primary" disabled={readOnly} onClick={() => { if (draftFormatter.apply()) close(); }}>Apply formatting</button></div>
  </div>;
}
const FIXES: Record<FormatterFix, { label: string; run(purpose?: string): void }> = {
  "ai-setup": { label: "Set up AI…", run: (purpose) => purpose ? openAiSetupFor(purpose) : openAiSetup() },
  "ai-settings": { label: "Open AI settings", run: () => app.openModal("workspace.settings", { section: "ai" }) },
  "dictation-settings": { label: "Open Format Draft settings", run: () => app.openModal("workspace.settings", { section: "format-draft" }) },
  "formatting-models": { label: "Open local formatting settings", run: () => app.openModal("workspace.settings", { section: "modelManager" }) },
};
/** A formatter that was set up and stopped working: what is wrong, and the one place that fixes it. */
function Problem({ close, props }: ModalProps<FormatterProblem & { purpose?: string }>) {
  const fix = FIXES[props.fix];
  return <div className="draft-format-problem">
    <p role="alert">{props.message}</p>
    <div className="modal-actions"><button className="button" onClick={close}>Not now</button>
      <button className="button primary" onClick={() => fix.run(props.purpose)}>{fix.label}</button></div>
  </div>;
}
function FormatSettings() {
  const [review, setReview] = useSetting("draftFormat.alwaysReview", false);
  const [automatic, setAutomatic] = useSetting(AUTO_INCOMING, AUTO_INCOMING_DEFAULT);
  return <div className="format-draft-settings">
    <label className="check"><input type="checkbox" checked={automatic} onChange={e => {
      if (e.target.checked) return void turnOnAutoFormat();
      incomingFormatter.cancel();
      setAutomatic(false);
    }} /><span>Auto-format text I dictate or paste<small>Cold Open keeps the original passage if formatting would change or drop words.</small></span></label>
    <label className="check"><input type="checkbox" checked={review} onChange={(e) => setReview(e.target.checked)} /><span>Always show Format Draft's changes before applying them<small>Otherwise it asks only when a result is uncertain.</small></span></label>
    <FormatWithSetting />
  </div>;
}
const feature: Feature = {
  id: "format-draft",
  commands: [{ id: "draftFormat.run", label: "Format Draft", menu: "Format", group: "draft", accelerator: SHORTCUT,
    enabled: (a) => !!a.editor && a.ui.view === "script" && !a.session.readOnly && !a.ui.modal && !inOtherTextField() && draftFormatter.snapshot().phase === "idle",
    run: () => draftFormatter.format() }],
  toolbar: [{ id: "format-draft", order: 30, component: FormatButton }],
  modals: [{ id: "format-draft.review", title: "Review Draft Formatting", width: 920, component: Review },
    { id: "format-draft.problem", title: "Formatting Can't Run", width: 480, component: Problem }],
  settings: [{ id: "format-draft", title: "Format Draft and Auto-format", order: 35, component: FormatSettings }],
  activate(a) {
    const off = a.onSession(() => { draftFormatter.cancel(); incomingFormatter.cancel(); });
    let editor = a.editor;
    let offPaste = editor?.onPlainTextPaste(incomingFormatter.accept);
    const appState = a.subscribe(() => {
      if (!a.setting(AUTO_INCOMING, AUTO_INCOMING_DEFAULT)) {
        incomingFormatter.clearHeld();
        if (incomingFormatter.snapshot()) incomingFormatter.cancel();
      }
      if (a.editor === editor) return;
      offPaste?.();
      incomingFormatter.cancel();
      editor = a.editor;
      offPaste = editor?.onPlainTextPaste(incomingFormatter.accept);
    });
    const state = draftFormatter.subscribe(() => a.refreshMenu());
    // UI testing uses the same controller; this does not expose any credentials or file access.
    (window as unknown as { __draftFormatter: unknown }).__draftFormatter = draftFormatter;
    return () => { off(); state(); appState(); offPaste?.(); draftFormatter.cancel(); incomingFormatter.cancel(); };
  },
};
export { hasSelection };
export default feature;
