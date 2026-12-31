import { plainText, scenesOf } from "@screenplay/engine";
import { useState } from "react";
import { CHANNELS, GUIDE_URL } from "../../../shared/api.ts";
import { app, type App, type Feature, type ModalProps } from "../../core/app.ts";
import { useApp, useSetting } from "../../core/hooks.ts";
import { inOtherTextField } from "../../core/keyboard.ts";
import { desktop } from "../../core/platform.ts";
import { formatAccelerator } from "../../shell/Shell.tsx";
import { toggleLeftPanel } from "../../shell/scenes-sidebar.ts";
import { currentPagination } from "../print/live.ts";
import { ShortcutList } from "../writer-preferences/shortcut-list.tsx";
import "./writing-tools.css";
const inScript = (a: App) => !!a.editor && a.ui.view === "script" && !a.ui.modal && !inOtherTextField();
function sceneAtCaret(a: App) {
  const script = a.session.script();
  const scenes = scenesOf(script.paragraphs);
  const caret = a.editor?.currentParagraphId();
  const index = scenes.findIndex((s) => s.paragraphIds.includes(caret ?? ""));
  return { script, scenes, index };
}
function moveScene(a: App, direction: number) {
  const { scenes, index } = sceneAtCaret(a);
  const next = scenes[Math.min(scenes.length - 1, Math.max(0, index + direction))];
  if (next) a.editor?.revealParagraph(next.headingId, { select: true });
}
function selectScene(a: App) {
  const { scenes, index, script } = sceneAtCaret(a);
  const scene = scenes[index];
  if (!scene) return;
  const last = script.paragraphs[scene.end - 1]!;
  a.editor?.setSelection({ paragraphId: scene.headingId, offset: 0 }, { paragraphId: last.id, offset: plainText(last.runs).length });
  a.editor?.focus();
}
function GoToPage({ close }: ModalProps) {
  const [value, setValue] = useState("");
  const [error, setError] = useState("");
  const pages = currentPagination(app).pages;
  const go = () => {
    if (!value.trim()) return setError("Enter a page number.");
    const page = pages.find((p) => p.number.toUpperCase() === value.trim().toUpperCase());
    const line = page?.lines.find((l) => !l.generated && l.paragraphId);
    if (!line) return setError(`There is no page ${value.trim()}.`);
    close();
    app.editor?.revealParagraph(line.paragraphId, { select: true, offset: line.from });
    // To write there, wherever the dialog was opened from. Once the dialog has gone, and before it gives the focus back.
    requestAnimationFrame(() => app.editor?.focus());
  };
  return <form onSubmit={(e) => { e.preventDefault(); go(); }}><label className="field"><span>Page number</span><input className="input" autoFocus value={value} onChange={(e) => setValue(e.target.value)} placeholder={`${pages[0]?.number ?? 1} to ${pages.at(-1)?.number ?? 1}`} /></label>{error && <p role="alert">{error}</p>}
    <div className="modal-actions"><button type="button" className="button" onClick={close}>Cancel</button><button className="button primary" type="submit">Go</button></div></form>;
}
const Shortcuts = () => <ShortcutList autoFocus />;
function WritingSettings() {
  const [typewriter, setTypewriter] = useSetting("editor.typewriter", false);
  const [tabs, setTabs] = useSetting("workspace.openInTabs", true);
  return <div>
    <label className="check"><input type="checkbox" checked={typewriter} onChange={(e) => setTypewriter(e.target.checked)} /><span>Typewriter Mode: keep the current line near the middle of the window</span></label>
    {desktop.platform === "darwin" && <label className="check"><input type="checkbox" checked={tabs} onChange={(e) => setTabs(e.target.checked)} /><span>Open other scripts in tabs instead of new windows</span></label>}
  </div>;
}
function WritingToolbar() {
  const focused = useApp((a) => !!a.ui.focusMode);
  const onScript = useApp((a) => a.ui.view === "script");
  const shortcut = useApp((a) => a.commands.find((c) => c.id === "writing.focus")?.accelerator);
  if (!onScript && !focused) return null;
  return <button className={`button ${focused ? "on" : ""}`} aria-pressed={focused}
    title={`${focused ? "Bring back the sidebars" : "Hide the sidebars"}${shortcut ? ` (${formatAccelerator(shortcut)})` : ""}`}
    onMouseDown={(e) => e.preventDefault()} onClick={() => void app.runCommand("writing.focus")}>{focused ? "Exit Focus" : "Focus"}</button>;
}
const feature: Feature = {
  id: "writing-tools",
  commands: [
    { id: "writing.focus", label: "Focus Mode", menu: "View", group: "writing", accelerator: "CmdOrCtrl+Shift+F", checked: (a) => !!a.ui.focusMode, run: (a) => a.setFocusMode(!a.ui.focusMode) },
    { id: "writing.typewriter", label: "Typewriter Mode", menu: "View", group: "writing", checked: (a) => a.setting("editor.typewriter", false), run: (a) => a.setSetting("editor.typewriter", !a.setting("editor.typewriter", false)) },
    // Navigate among work regions without tabbing through every toolbar button or scene.
    { id: "writing.focusScript", label: "Go to Script", menu: "View", group: "focus", accelerator: "CmdOrCtrl+Alt+1",
      run: (a) => { a.setView("script"); requestAnimationFrame(() => a.editor?.focus()); } },
    { id: "writing.focusScenes", label: "Go to Scenes List", menu: "View", group: "focus", accelerator: "CmdOrCtrl+Alt+2",
      run: (a) => {
        a.setFocusMode(false); toggleLeftPanel(a, "navigator", true);
        requestAnimationFrame(() => document.querySelector<HTMLElement>('.navigator-list [data-scene-id][tabindex="0"]')?.focus());
      } },
    { id: "writing.focusInspector", label: "Go to Right Sidebar", menu: "View", group: "focus", accelerator: "CmdOrCtrl+Alt+3",
      run: (a) => {
        const panel = a.ui.rightPanel ?? a.panels.find((p) => p.side === "right")?.id;
        if (!panel) return;
        a.setFocusMode(false); a.togglePanel(panel, true);
        requestAnimationFrame(() => {
          for (const selector of [".sidepanel-body :is(input, textarea, select)", ".sidepanel-body button", ".panel-picker-title"]) {
            const control = [...document.querySelectorAll<HTMLElement>(`.sidepanel-right ${selector}`)].find((el) => el.matches(":enabled") && el.checkVisibility());
            if (control) return control.focus();
          }
        });
      } },
    { id: "writing.selectScene", label: "Select Current Scene", menu: "Edit", group: "selection", accelerator: "CmdOrCtrl+Shift+A", enabled: inScript, run: selectScene },
    { id: "writing.previousScene", label: "Previous Scene", menu: "View", group: "navigate", accelerator: "CmdOrCtrl+Alt+Up", enabled: inScript, run: (a) => moveScene(a, -1) },
    { id: "writing.nextScene", label: "Next Scene", menu: "View", group: "navigate", accelerator: "CmdOrCtrl+Alt+Down", enabled: inScript, run: (a) => moveScene(a, 1) },
    { id: "writing.goToPage", label: "Go to Page…", menu: "View", group: "navigate", accelerator: "CmdOrCtrl+Alt+G", enabled: inScript, run: (a) => a.openModal("writing.page") },
    { id: "help.guide", label: "Cold Open User Guide", menu: "Help", group: "guide", inDialogs: true, run: () => desktop.invoke(CHANNELS.openExternal, GUIDE_URL) },
    { id: "writing.shortcuts", label: "Keyboard Shortcuts…", menu: "Help", group: "shortcuts", accelerator: "CmdOrCtrl+/", run: (a) => a.openModal("writing.shortcuts") },
    ...(desktop.platform === "darwin" ? [
      { id: "writing.newTab", label: "New Document Tab", menu: "File" as const, group: "files", accelerator: "CmdOrCtrl+T", inDialogs: true, run: () => desktop.invoke(CHANNELS.newTab) },
      { id: "writing.nextTab", label: "Next Document Tab", menu: "View" as const, group: "tabs", accelerator: "Ctrl+Tab", inDialogs: true, run: () => desktop.invoke(CHANNELS.tabAction, "next") },
      { id: "writing.previousTab", label: "Previous Document Tab", menu: "View" as const, group: "tabs", accelerator: "Ctrl+Shift+Tab", inDialogs: true, run: () => desktop.invoke(CHANNELS.tabAction, "previous") },
    ] : []),
  ],
  modals: [{ id: "writing.shortcuts", title: "Keyboard Shortcuts", width: 640, component: Shortcuts }, { id: "writing.page", title: "Go to Page", width: 420, component: GoToPage }],
  toolbar: [{ id: "writing-tools", order: 100, component: WritingToolbar }],
  settings: [{ id: "writing", title: "Window", order: 15, component: WritingSettings }],
};
export default feature;
