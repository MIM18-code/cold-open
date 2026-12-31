import { countWords } from "@screenplay/engine";
import { useEffect, useState } from "react";
import { app, type Feature } from "../../core/app.ts";
import { useScript, useSession, useSetting } from "../../core/hooks.ts";
import type { DocumentSession } from "../../core/session.ts";
const baselines = new WeakMap<DocumentSession, number>();
function Goal() { const [enabled] = useSetting("personal.goals", false); return enabled ? <GoalValue /> : null; }
function GoalValue() { const s = useSession(), script = useScript(700), [target] = useSetting("personal.wordGoal", 500); const words = script.paragraphs.filter(p => !["note", "section", "synopsis"].includes(p.type)).reduce((n, p) => n + countWords(p.runs.filter(r => !r.note).map(r => r.text).join("")), 0); if (!baselines.has(s))
    baselines.set(s, words); const delta = words - baselines.get(s)!; return <span title="Words added since the script was opened">{delta >= 0 ? "+" : ""}{delta} / {target} words</span>; }
function preset(name: "writing" | "rewriting" | "rehearsal") { app.setFocusMode(false); app.setView("script"); if (app.ui.leftPanel)
    app.togglePanel(app.ui.leftPanel, false); if (app.ui.rightPanel)
    app.togglePanel(app.ui.rightPanel, false); app.togglePanel("navigator", true); if (name === "rewriting")
    app.togglePanel("rewrite", true); if (name === "rehearsal")
    app.togglePanel("tableRead", true); }
function TargetInput({ value, onCommit }: { value: number; onCommit: (n: number) => void }) {
    const [text, setText] = useState(String(value));
    useEffect(() => setText(String(value)), [value]);
    const commit = () => { const n = Number(text); if (text.trim() !== "" && Number.isInteger(n) && n >= 1 && n <= 100000) {
        if (n !== value) onCommit(n);
        setText(String(n));
    }
    else
        setText(String(value)); };
    return <input aria-label="Words per session" type="number" min={1} max={100000} value={text} onChange={e => setText(e.target.value)} onBlur={commit} onKeyDown={e => { if (e.key === "Enter")
        commit(); }}/>;
}
const PRESET_LABELS = { writing: "Writing", rewriting: "Rewriting", rehearsal: "Rehearsal" } as const;
const PRESET_TITLES = { writing: "Write view with only the Scenes sidebar open", rewriting: "Write view with the Scenes and Notes sidebars open", rehearsal: "Write view with the Scenes and Table Read sidebars open" } as const;
function Settings() { const [enabled, setEnabled] = useSetting("personal.goals", false), [target, setTarget] = useSetting("personal.wordGoal", 500), [custom, setCustom] = useSetting<{
    view: string;
    left: string | null;
    right: string | null;
    focus: boolean;
} | null>("personal.workspace", null), [note, setNote] = useState(""); return <div>
  <label className="check"><input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)}/><span>Show a word goal in the status bar<small>Counts words added since the script was opened.</small></span></label>
  {enabled && <label className="field personal-goal"><span>Words per session</span><TargetInput value={target} onCommit={n => void setTarget(n)}/></label>}
  <h4>Arrange the window for</h4>
  <div className="preference-actions">{(["writing", "rewriting", "rehearsal"] as const).map(name => <button className="button" key={name} title={PRESET_TITLES[name]} onClick={() => preset(name)}>{PRESET_LABELS[name]}</button>)}</div>
  <h4>My arrangement</h4>
  <div className="preference-actions">
    <button className="button" onClick={() => { void setCustom({ view: app.ui.view, left: app.ui.leftPanel, right: app.ui.rightPanel, focus: !!app.ui.focusMode }); setNote("Saved the view and sidebars that are open now."); }}>Save what's open now</button>
    <button className="button" disabled={!custom} onClick={() => { if (!custom) return;
      app.setFocusMode(custom.focus);
      if (app.viewFor(custom.view)) app.setView(custom.view);
      if (app.ui.leftPanel) app.togglePanel(app.ui.leftPanel, false);
      if (app.ui.rightPanel) app.togglePanel(app.ui.rightPanel, false);
      if (custom.left) app.togglePanel(custom.left, true);
      if (custom.right) app.togglePanel(custom.right, true); }}>Use it</button>
  </div>
  {note && <p role="status">{note}</p>}
</div>; }
const feature: Feature = { id: "personal", settings: [{ id: "personal", title: "Word goal and window layout", order: 60, component: Settings }], status: [{ id: "personal.goal", order: 70, component: Goal }], commands: [
  { id: "personal.wordGoal", label: "Word Goal…", menu: "Tools", group: "settings", run: () => app.openModal("workspace.settings", { section: "personal" }) },
  ...(["writing", "rewriting", "rehearsal"] as const).map(name => ({ id: `workspace.preset.${name}`, label: `${name[0]!.toUpperCase() + name.slice(1)} Layout`, menu: "View" as const, group: "workspace-presets", run: () => preset(name) })),
] };
export default feature;
