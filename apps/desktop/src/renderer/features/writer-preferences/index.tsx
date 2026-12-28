import { useState } from "react";
import { app, type Feature } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useDocVersion, useSession, useSetting } from "../../core/hooks.ts";
import { installRecorder } from "./recorder.ts";
import { ShortcutList } from "./shortcut-list.tsx";
import "./preferences.css";

const fields=["names","locations","transitions","times","extensions","excluded"] as const;
type Lists=Record<(typeof fields)[number],string[]>;
export function normalizeSmartLists(value:unknown):Lists {
  const raw=value&&typeof value==="object"?value as Partial<Lists>:{};
  return Object.fromEntries(fields.map((key)=>[key,Array.isArray(raw[key])?[...new Set(raw[key]!.filter((s):s is string=>typeof s==="string").map((s)=>s.trim().toUpperCase()).filter(Boolean))].slice(0,250):[]])) as Lists;
}
type ListText=Record<(typeof fields)[number],string>;
// Unsaved list edits outlive the Settings dialog, so closing it or switching sections does not throw them away.
let smartTypeDraft:{session:unknown;base:unknown;text:ListText}|null=null;
function SmartTypeSettings(){
  useDocVersion();const session=useSession();const [base,setBase]=useState(()=>session.doc.meta.get("editor.smartType.v1"));
  const saved=(value:unknown)=>Object.fromEntries(fields.map((f)=>[f,normalizeSmartLists(value)[f].join("\n")])) as ListText;
  const [text,setTextState]=useState<ListText>(()=>smartTypeDraft&&smartTypeDraft.session===session&&smartTypeDraft.base===base?smartTypeDraft.text:saved(base)),[error,setError]=useState("");
  const setText=(next:ListText)=>{smartTypeDraft={session,base,text:next};setTextState(next);};
  const unsaved=fields.some((f)=>text[f]!==saved(base)[f]);
  return <div className="smarttype-settings"><p>Names and places already in the script are suggested on their own. Add others here, one per line. These lists belong to this script.</p>
    <div className="smarttype-lists">{fields.map((field)=><label className="field" key={field}><span>{({names:"Character names",locations:"Locations",transitions:"Transitions",times:"Times of day",extensions:"Cue extensions",excluded:"Never suggest"})[field]}</span><textarea aria-label={`SmartType ${field}`} rows={3} maxLength={20000} value={text[field]} onChange={(e)=>setText({...text,[field]:e.target.value})}/></label>)}</div>
    <button className="button" disabled={session.readOnly} onClick={()=>{try{if(app.session!==session||session.doc.meta.get("editor.smartType.v1")!==base)throw new Error("These lists changed elsewhere. Reopen Settings before applying.");const next=normalizeSmartLists(Object.fromEntries(fields.map((f)=>[f,text[f].split(/\r?\n/)])));session.undo.stopCapturing();session.edit(()=>session.doc.meta.set("editor.smartType.v1",next));session.undo.stopCapturing();setBase(next);smartTypeDraft=null;setTextState(saved(next));setError("");app.toast(session.format==="screenplay"?"SmartType lists saved with this script.":"SmartType lists updated. Save the script as a Cold Open file to keep them after closing.","success");}catch(e){setError(errorMessage(e));}}}>Save lists</button>{unsaved&&<span className="smarttype-unsaved" role="status"> Unsaved changes</span>}{error&&<p role="alert">{error}</p>}
    {session.format!=="screenplay"&&<p role="status">Save the script as a Cold Open file to keep these lists after you close it.</p>}
  </div>;
}
function ReadabilitySettings() {
  const [size, setSize] = useSetting("appearance.uiSize", "normal");
  const [density, setDensity] = useSetting("appearance.density", "compact");
  const [contrast, setContrast] = useSetting("appearance.highContrast", false);
  const [paper, setPaper] = useSetting("appearance.paper", "theme");
  const [flow, setFlow] = useSetting("editor.continuous", false);
  return <div>
    <label className="field"><span>Page color</span><select aria-label="Paper appearance" value={paper} onChange={(e) => void setPaper(e.target.value)}><option value="theme">Match the theme</option><option value="white">White</option><option value="sepia">Warm</option></select></label>
    <label className="field"><span>Text size in menus and sidebars</span><select aria-label="Interface text size" value={size} onChange={(e) => void setSize(e.target.value)}><option value="normal">Normal</option><option value="large">Large</option></select></label>
    <label className="field"><span>Button size</span><select aria-label="Control density" value={density} onChange={(e) => void setDensity(e.target.value)}><option value="compact">Compact</option><option value="comfortable">Comfortable</option></select></label>
    <label className="check"><input type="checkbox" checked={contrast} onChange={(e) => void setContrast(e.target.checked)} /><span>Higher contrast<small>Always on when Increase contrast is on in System Settings.</small></span></label>
    <label className="check"><input type="checkbox" checked={flow} onChange={(e) => void setFlow(e.target.checked)} /><span>Write without page breaks<small>On screen only. Printing and page counts stay the same.</small></span></label>
  </div>;
}
const feature:Feature={id:"writer-preferences",settings:[{id:"shortcuts",title:"Keyboard shortcuts",order:16,component:ShortcutList},{id:"smarttype",title:"SmartType",order:17,component:SmartTypeSettings},{id:"readability",title:"Readability",order:1,component:ReadabilitySettings}],activate(a){const contrast=matchMedia("(prefers-contrast: more)");const update=()=>{const root=document.documentElement;root.dataset.uiSize=a.setting("appearance.uiSize","normal");root.dataset.density=a.setting("appearance.density","compact");root.dataset.highContrast=String(a.setting("appearance.highContrast",false)||contrast.matches);root.dataset.paper=a.setting("appearance.paper","theme");root.dataset.continuous=String(a.setting("editor.continuous",false));};update();a.subscribe(update);contrast.addEventListener("change",update);installRecorder();}};
export default feature;
