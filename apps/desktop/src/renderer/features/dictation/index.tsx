// Built-in dictation continues in the editor; the panel holds takes that need review.
import { useEffect, useState } from "react";
import { app, type Feature } from "../../core/app.ts";
import { useApp, useEditor, useSessionState } from "../../core/hooks.ts";
import { hasSelection } from "../format-draft/target.ts";
import { formatAccelerator } from "../../shell/Shell.tsx";
import { DictationPanel, MicIcon, SHORTCUT } from "./Panel.tsx";
import { DictationSettings } from "./Settings.tsx";
import * as controller from "./controller.ts";
import { store, useDictation } from "./store.ts";
import "./dictation.css";

const ARIA_NAMED_KEYS: Record<string, string> = {
  up: "ArrowUp", arrowup: "ArrowUp",
  down: "ArrowDown", arrowdown: "ArrowDown",
  left: "ArrowLeft", arrowleft: "ArrowLeft",
  right: "ArrowRight", arrowright: "ArrowRight",
  enter: "Enter", return: "Enter",
  esc: "Escape", escape: "Escape",
  tab: "Tab", space: "Space",
  backspace: "Backspace", delete: "Delete",
  home: "Home", end: "End",
  pageup: "PageUp", pagedown: "PageDown",
  plus: "Plus",
};

function ariaKeyShortcuts(accelerator: string): string {
  const parts = accelerator.trim().split("+");
  let rawKey = parts.pop() ?? "";
  if (!rawKey && parts.at(-1) === "") { parts.pop(); rawKey = "Plus"; }
  const lowerKey = rawKey.toLowerCase();
  const key = ARIA_NAMED_KEYS[lowerKey]
    ?? (/^f(?:[1-9]|1[0-9]|2[0-4])$/.test(lowerKey) ? lowerKey.toUpperCase() : rawKey.length === 1 ? rawKey.toUpperCase() : rawKey);
  const mapMod = (m: string, mac: boolean): string => {
    const lower = m.toLowerCase();
    if (lower === "cmdorctrl" || lower === "commandorcontrol") return mac ? "Meta" : "Control";
    if (lower === "cmd" || lower === "command" || lower === "meta" || lower === "super") return "Meta";
    if (lower === "ctrl" || lower === "control") return "Control";
    if (lower === "option" || lower === "alt") return "Alt";
    if (lower === "shift") return "Shift";
    return m;
  };
  const hasEither = parts.some((p) => {
    const lower = p.toLowerCase();
    return lower === "cmdorctrl" || lower === "commandorcontrol";
  });
  const format = (mac: boolean) => [...parts.map((p) => mapMod(p, mac)), key].filter(Boolean).join("+");
  return hasEither ? `${format(true)} ${format(false)}` : format(true);
}

function ToolbarButton() {
  const { phase, seconds, stage, replacing } = useDictation();
  const editor = useEditor();
  const { readOnly } = useSessionState();
  const [selected, setSelected] = useState(false);
  useEffect(() => {
    const update = () => setSelected(hasSelection(editor?.getSelection()));
    update();
    return editor?.onSelectionChange(update);
  }, [editor]);
  const onScript = useApp(a => a.ui.view === "script");
  const shortcut = useApp(a => a.commands.find(c => c.id === "dictation.toggle")?.accelerator);
  const recording = phase === "recording";
  const busy = phase === "working";
  // Both buttons act on the script page, and Brainstorm has its own Dictate. Off the script, a take that is
  // recording keeps its Stop button, and one being worked on keeps only its progress.
  if (!onScript && !recording) return busy ? <div className="dictation-toolbar-group" role="group" aria-label="Dictation">
    <span className="dictation-toolbar-status" role="status">{stage}…</span></div> : null;
  const label = recording ? "Stop" : selected ? "Dictate over selected text with review" : "Dictate at end of script";
  return (
    <div className="dictation-toolbar-group" role="group" aria-label="Dictation">
    <button className="button dictation-end" disabled={!editor || readOnly || recording || busy} onMouseDown={event => event.preventDefault()}
      title="Put the cursor at the end of the script" onClick={controller.continueAtEnd}>
      <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5v9M4 7l4 4 4-4M2.5 14.5h11" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
      <span>Go to end</span>
    </button>
    <button className={`button dictation-toolbar ${recording ? "on" : ""}`} aria-pressed={recording} aria-label={selected && !recording ? "Dictate selection" : undefined}
      aria-keyshortcuts={shortcut ? ariaKeyShortcuts(shortcut) : undefined}
      disabled={busy || (!recording && (readOnly || !editor))}
      title={shortcut ? `${label} (${formatAccelerator(shortcut)})` : label}
      onMouseDown={event => event.preventDefault()}
      onClick={() => void controller.toggleRecording()}>
      <MicIcon /><span>{recording ? "Stop" : "Dictate"}</span>
    </button>
    {recording || busy ? <span className="dictation-toolbar-status" role="status">{recording
      ? `Listening ${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}${replacing ? " · selected text" : " · end of script"}`
      : `${stage}…`}</span> : null}
    </div>
  );
}

const feature: Feature = {
  id: "dictation",
  commands: [
    { id: "dictation.toggle", label: "Start/Stop Dictation", menu: "Tools", group: "dictation", accelerator: SHORTCUT,
      // A dialog must not keep the microphone on, but a take starts only on the page.
      inDialogs: () => store.state.phase === "recording",
      checked: () => store.state.phase === "recording", run: () => controller.toggleRecording() },
    { id: "dictation.continue", label: "Go to End of Script", menu: "Tools", group: "dictation",
      enabled: a => !!a.editor && a.ui.view === "script" && !a.session.readOnly && !a.ui.modal,
      run: controller.continueAtEnd },
  ],
  panels: [{ id: "dictation", title: "Dictate", side: "right", order: 40, component: DictationPanel }],
  toolbar: [{ id: "dictation", order: 60, component: ToolbarButton }],
  settings: [{ id: "dictation", title: "Dictation", order: 40, component: DictationSettings }],
  activate() {
    controller.startListening();
    app.onSession(() => controller.resetForNewDocument());
    // The menu shows a check mark while recording, so refresh it when the phase changes (including a time-limit stop).
    let phase = store.state.phase;
    store.subscribe(() => {
      if (store.state.phase !== phase) {
        phase = store.state.phase;
        app.refreshMenu();
      }
    });
    // Tests and the developer console reach the workflow here; there is no microphone in tests.
    (window as unknown as { __dictation: unknown }).__dictation = { store, ...controller };
  },
};

export default feature;
