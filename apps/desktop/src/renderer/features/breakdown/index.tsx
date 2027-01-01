import { scenesOf, TAG_CATEGORIES } from "@screenplay/engine";
import { useCallback, useRef, useSyncExternalStore } from "react";
import { judgesWholeScript, WHOLE_SCRIPT_NEEDS } from "../../../shared/channels/ai.ts";
import { app, type Feature } from "../../core/app.ts";
import { useEditor, useScript, useSessionState } from "../../core/hooks.ts";
import { useHeldFocus } from "../../shell/held-focus.ts";
import { preferredProvider, providerName } from "../assistant/provider.ts";
import { openAiSetup, withAi } from "../assistant/setup.ts";
import { hasSelection } from "../format-draft/target.ts";
import { writtenScript } from "../navigator/structure-model.ts";
import { categoryClass } from "./highlights.ts";
import { BreakdownStore, showTags } from "./store.ts";
import "./breakdown.css";

const store = new BreakdownStore();

function BreakdownPanel() {
  useSyncExternalStore(store.subscribe, store.getVersion);
  const script = useScript(), { readOnly } = useSessionState(), scenes = scenesOf(writtenScript(script).paragraphs), scene = scenes[store.sceneIndex];
  const checked = store.rows.filter(row => row.checked).length;
  const editor = useEditor();
  const onSelection = useCallback((onChange: () => void) => editor?.onSelectionChange(onChange) ?? (() => undefined), [editor]);
  const selected = useSyncExternalStore(onSelection, () => hasSelection(editor?.getSelection()));
  const needsSetup = store.providerKnown && !store.providerReady && !store.busy;
  const suggest = (all: boolean) => void withAi(() => void store.suggest(all), preferredProvider, store);
  const panel = useRef<HTMLDivElement>(null);
  useHeldFocus(panel);
  return <div className="breakdown-panel" ref={panel}>
    <div className="breakdown-controls">
      <p className="breakdown-scene">{scene ? `Scene ${scene.number || store.sceneIndex + 1}: ${scene.heading || "Untitled scene"}` : "Place the cursor in a scene."}</p>
      {store.resultProvider || store.providerReady ? <p className="breakdown-note">Suggestions from {providerName(store.resultProvider ?? store.provider)}.</p> : null}
      {needsSetup && !(store.error && store.setupRequired) && <button className="button" onClick={openAiSetup}>Set up AI…</button>}
      {store.resultProvider && store.resultProvider !== store.provider && store.providerReady && <p className="breakdown-note">Next request uses {providerName(store.provider)}.</p>}
      {!needsSetup && <>
        <button className="button" disabled={!scene || store.busy} onClick={() => suggest(false)}>Suggest for this scene</button>
        <button className="button" disabled={!scenes.length || store.busy || !judgesWholeScript(store.provider)} onClick={() => suggest(true)}>Suggest for every scene</button>
        {!judgesWholeScript(store.provider) && <span className="assistant-needs">{WHOLE_SCRIPT_NEEDS}</span>}
      </>}
      {store.busy && <div className="breakdown-progress" role="status"><span>{store.progress || "Preparing suggestions…"}</span><button className="button" onClick={store.cancel}>Cancel</button></div>}
      {store.all && <p className="breakdown-note">Reviewing suggestions from all scenes.</p>}
      {store.error && <p role="alert" className="breakdown-error">{store.error} {store.setupRequired && <button className="button" onClick={openAiSetup}>Set up AI…</button>}</p>}
      {store.message && <p role="status" className="breakdown-note">{store.message}</p>}
    </div>
    <div className="breakdown-list">
      {TAG_CATEGORIES.map(([category]) => {
        const rows = store.rows.filter(row => row.category === category);
        return rows.length ? <section key={category} className={categoryClass(category)}><h3>{category}</h3>{rows.map(row => <div key={row.id} className="breakdown-row" onFocus={() => store.reveal(row)} onClick={() => store.reveal(row)}>
          <input type="checkbox" aria-label={`Tag ${row.label}`} checked={row.checked} onChange={e => store.update(row.id, { checked: e.target.checked })}/>
          <div className="breakdown-element"><input type="text" aria-label={`Element name for ${row.quote}`} maxLength={200} value={row.label} onChange={e => store.update(row.id, { label: e.target.value })}/>
            <select aria-label={`Category for ${row.label}`} value={row.category} onChange={e => store.update(row.id, { category: e.target.value })}>
              {TAG_CATEGORIES.map(([name]) => <option key={name} value={name}>{name}</option>)}
            </select>
            <q>{row.quote}</q>{store.all && <span className="breakdown-note">Scene {row.sceneIndex + 1}</span>}
          </div>
        </div>)}</section> : null;
      })}
      {!store.rows.length && !store.busy && <p className="breakdown-note">Cast comes from character cues.</p>}
    </div>
    <div className="breakdown-actions">
      {readOnly && <p className="breakdown-note">This script is read-only. Tagging is disabled.</p>}
      {selected && <button className="button" disabled={readOnly} onMouseDown={event => event.preventDefault()} onClick={() => void app.runCommand("tags.selection")}>Tag Selected Text…</button>}
      {store.rows.length > 0 && <button className="button primary" disabled={readOnly || store.busyHere || !checked} onClick={store.tag}>{checked ? `Tag ${checked} suggestion${checked === 1 ? "" : "s"}` : "Tag suggestions"}</button>}
      <button className="button" disabled={store.sceneIndex < 0 || !scenes[store.sceneIndex + 1]} onClick={store.next}>Next scene</button>
    </div>
  </div>;
}

const feature: Feature = {
  id: "breakdown",
  panels: [{ id: "breakdown", title: "Breakdown", side: "right", order: 55, component: BreakdownPanel }],
  commands: [
    { id: "breakdown.suggest", label: "Suggest Breakdown Tags", menu: "Tools", group: "production", run: a => { a.flushPending(); a.togglePanel("breakdown", true); } },
    { id: "breakdown.showTags", label: "Show Breakdown Tags", menu: "View", group: "production", checked: showTags, run: async a => { await a.setSetting("breakdown.showTags", !showTags()); a.refreshMenu(); } },
  ],
  activate: () => store.start(),
};
export default feature;
