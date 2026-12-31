import { assertUniqueSceneNumbers, characterPresence, cueCharacter, escapeReportHtml, goesBy, scenesOf, type ElementType, type OtherNames, type Pagination, type Script } from "@screenplay/engine";
import { useMemo, useRef, useState } from "react";
import { app } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useScript, useSession, useSetting } from "../../core/hooks.ts";
import type { DocumentSession } from "../../core/session.ts";
import { CHANNELS } from "../../../shared/api.ts";
import { desktop } from "../../core/platform.ts";
import { assertOpened, chooseDestination } from "../../core/save-sheet.ts";
import { useOtherNames } from "../characters/use-names.ts";
import { ELEMENT_LABELS } from "../editor/rules.ts";
import { holdExportedVersion } from "../history/exported.ts";
import { writtenScript } from "../navigator/structure-model.ts";
import { currentPagination } from "../print/live.ts";
import { printOptions, readPrintSettings } from "../print/options.ts";
import { confirmFormat, printedParagraphs } from "../proofread/format-check.ts";
import { resolveSceneNumbersForDelivery } from "../revisions/settle.ts";
import { daySidesHelp, type SidesSelection } from "./open.ts";
import { compactSides } from "./sides.ts";
import { drawPages, pageSvg } from "../print/pages.ts";
import "./delivery.css";

interface DeliveryPrefs { watermark:string;recipient:string;header:string;footer:string;highlight:boolean; }
const defaults:DeliveryPrefs={watermark:"",recipient:"",header:"{title}",footer:"Sheet {page} of {pages} · Script page {source}",highlight:false};
/** The name belongs to the script it was typed for, and a watermark that names them goes with it. The rest is for every script. */
const recipients=new WeakMap<DocumentSession,Pick<DeliveryPrefs,"recipient"|"watermark">>();
const namedMark=(recipient:string)=>recipient.trim()&&`For ${recipient.trim()}`;
export function deliveryLabel(template:string,values:Record<string,string>):string{return template.replace(/\{(title|date|page|pages|recipient|source)\}/g,(_,key:string)=>values[key]??"");}
/** The scenes a character speaks in, or was added to without a line (true for those). */
function scenesWith(script: Script, name: string, others: OtherNames): Map<string, boolean> {
  return new Map(characterPresence(script, others).find((row) => row.name === name)?.scenes
    .flatMap(({ sceneId, how }) => how === "named" ? [] : [[sceneId, how === "confirmed"] as const]));
}
export function DeliveryModal({ selection }: { selection: SidesSelection | undefined }){
  const session=useSession(),script=useScript(0),others=useOtherNames(script),[mode,setMode]=useState<"draft"|"sides"|"elements">(selection ? "sides" : "draft"),[character,setCharacter]=useState(selection?.character ?? ""),[chosen,setChosen]=useState<Set<string>>(() => selection?.character ? new Set(scenesWith(script, selection.character, others).keys()) : new Set(selection?.sides));
  const sidesHint = useMemo(() => mode === "sides" ? daySidesHelp(app, script) : "", [mode, script]);
  const [compact,setCompact]=useState(false);
  const [types,setTypes]=useState<Set<ElementType>>(new Set(["sceneHeading","action","dialogue","character","parenthetical"]));
  const [preset,setPreset]=useSetting<DeliveryPrefs>("delivery.preset",defaults),[busy,setBusy]=useState(false),[error,setError]=useState("");
  const leftover=!!preset.recipient&&preset.watermark===namedMark(preset.recipient),own=recipients.get(session);
  const prefs:DeliveryPrefs={...preset,recipient:own?.recipient??"",watermark:own?.watermark||(leftover?"":preset.watermark)};
  const setPrefs=(next:DeliveryPrefs)=>{
    const mark=next.watermark===namedMark(next.recipient)?next.watermark:"";
    recipients.set(session,{recipient:next.recipient,watermark:mark});
    setPreset({...next,recipient:"",watermark:mark?"":next.watermark});
  };
  const scenes=scenesOf(writtenScript(script).paragraphs),names=[...new Set(script.paragraphs.filter((p)=>p.type==="character").map((p)=>goesBy(others,cueCharacter(p))))].sort();
  const present = useMemo(() => scenesWith(script, character, others), [script, character, others]);
  const selectCharacter = (name: string) => {
    setCharacter(name);
    if (!name) return; // Switching back to manual selection keeps the scenes already checked.
    setChosen(new Set(scenesWith(script, name, others).keys()));
  };
  const prepared=useMemo(()=>{
    const original=currentPagination(app,script),ids=new Set(scenes.filter((s)=>chosen.has(s.sceneId)).flatMap((s)=>s.paragraphIds));
    let currentSpeaker="";const highlight=new Set<string>();for(const p of script.paragraphs){if(p.type==="character")currentSpeaker=goesBy(others,cueCharacter(p));else if(!["dialogue","parenthetical","lyrics","note"].includes(p.type))currentSpeaker="";if(character&&currentSpeaker===character)highlight.add(p.id);}
    const compactResult = mode === "sides" && compact ? compactSides(script, original, chosen, printOptions(script, readPrintSettings(app.settings))) : null;
    const base = compactResult?.pagination ?? original;
    const pages=base.pages.map((p)=>({...p,lines:p.lines.filter((line)=>mode==="draft"||(mode==="sides"?ids.has(line.paragraphId):types.has(line.type))).map((line)=>mode==="sides"&&prefs.highlight&&highlight.has(line.paragraphId)?{...line,runs:line.runs.map((r)=>({...r,bold:true as const}))}:line)})).filter((p)=>p.lines.length);
    const pagination:Pagination={...base,pages};
    const drawings=drawPages(compactResult?.script ?? script,pagination,{sceneNumbers:"both",header:"",titlePage:null});
    return{drawings,page:original.layout.page,sourcePages:compactResult?.sourcePages,pagination};
  },[script,mode,chosen,types,character,others,prefs.highlight,compact]);
  // A typed name marks the pages by itself. A mark the writer worded stays theirs.
  const recipient = prefs.recipient.trim(), named = namedMark(recipient), worded = prefs.watermark.trim();
  const html=()=>{
    const e=escapeReportHtml,page=prepared.page,date=new Date().toLocaleDateString();
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${e(session.name)}</title><style>@page{size:${page.width}in ${page.height}in;margin:0}body{margin:0}section{position:relative;width:${page.width}in;height:${page.height}in;break-after:page;overflow:hidden}section:last-child{break-after:auto}.delivery-head,.delivery-foot{position:absolute;left:.65in;right:.65in;font:10px Arial;color:#444;white-space:nowrap}.delivery-head{top:.25in}.delivery-foot{bottom:.25in;text-align:center}.delivery-watermark{position:absolute;left:6%;right:6%;top:46%;transform:rotate(-32deg);text-align:center;font:42px Arial;color:rgba(80,80,80,.18);overflow-wrap:anywhere;pointer-events:none}@media screen{body{background:#ddd}section{margin:0 auto 16px;background:#fff}}</style></head><body>${prepared.drawings.map((d,i)=>{const source=(prepared.sourcePages?.get(d.key) ?? [d.key]).join(", ");const values={title:session.name,date,page:String(i+1),pages:String(prepared.drawings.length),source,recipient};return `<section aria-label="${compact && mode==="sides"?"Booklet page":"Source page"} ${e(d.key)}">${pageSvg(d,page)}<div class="delivery-head">${e(deliveryLabel(prefs.header,values))}</div><div class="delivery-foot">${e(deliveryLabel(prefs.footer,values))}${mode!=="draft" && !prefs.footer.includes("{source}")?` · Script page${source.includes(",")?"s":""} ${e(source)}`:""}</div><div class="delivery-watermark">${e(worded && worded !== "For {recipient}" ? deliveryLabel(worded,values) : named)}</div></section>`;}).join("")}</body></html>`;
  };
  const exportPdf=async()=>{setBusy(true);setError("");try{
    assertOpened(session);
    resolveSceneNumbersForDelivery(session);
    assertUniqueSceneNumbers(session.script());
    if(!prepared.drawings.length)throw new Error("Choose at least one scene or printable element.");
    app.flushPending();if(session!==app.session||session.script()!==script)throw new Error("The draft changed. Let the preview refresh first.");
    const included = mode === "draft" ? undefined : printedParagraphs(prepared.pagination);
    if (!await confirmFormat(app, script, "export", included)) return;
    const request={title:session.name,width:prepared.page.width,height:prepared.page.height,html:html()};
    const keep=holdExportedVersion(session);
    const path=await chooseDestination(session,{title:"Export PDF",defaultPath:`${session.name}${mode==="draft"?"":" "+mode}${recipient?` - ${recipient.replace(/[/:\\]/g,"-")}`:""}.pdf`,filters:[{name:"PDF",extensions:["pdf"]}]});if(!path)return;
    const bytes=await desktop.invoke<Uint8Array>("print:pdf",request);await desktop.invoke(CHANNELS.writeFile,path,bytes);app.toast(`Exported ${path.split("/").pop()}, ${prepared.drawings.length} ${prepared.drawings.length === 1 ? "page" : "pages"}.`,"success");
    await keep?.(path);
  }catch(e){setError(errorMessage(e));}finally{setBusy(false);}};
  const frame = useRef<HTMLIFrameElement>(null);
  // Fit the sheet to the preview's width and start at the first printed line, which on sides is often far down the page.
  const settle = () => {
    const view = frame.current, inside = view?.contentDocument;
    if (!view || !inside?.body) return;
    inside.documentElement.style.setProperty("zoom", String(Math.min(1, (view.clientWidth - 24) / (prepared.page.width * 96))));
    const first = mode === "draft" ? null : inside.querySelector("section svg text");
    if (first) inside.defaultView?.scrollTo(0, Math.max(0, first.getBoundingClientRect().top + inside.defaultView.scrollY - 48));
  };
  const field = (key: "watermark" | "header" | "footer", label: string, placeholder?: string) => <label className="field"><span>{label}</span>
    <input aria-label={`Delivery ${key}`} maxLength={160} placeholder={placeholder} value={prefs[key]} onChange={(e) => setPrefs({ ...prefs, [key]: e.target.value })} /></label>;
  // A watermark that names the recipient follows a change of name, so a copy never carries the last person's.
  const rename = (value: string) => setPrefs({ ...prefs, recipient: value,
    watermark: named && prefs.watermark === named ? namedMark(value) : prefs.watermark });
  return <div className="delivery-workspace">
    <div className="delivery-side">
      <div className="delivery-controls">
        <label className="field"><span>Pages</span><select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
          <option value="draft">Full script</option><option value="sides">Sides</option><option value="elements">Selected elements</option>
        </select></label>
        {mode === "sides" && <>
          <label className="field"><span>Character</span>
            <select aria-label="Sides character" value={character} onChange={(e) => selectCharacter(e.target.value)}>
              <option value="">Choose scenes below</option>{names.map((name) => <option key={name}>{name}</option>)}
            </select>
          </label>
          <div className="delivery-scene-list" role="group" aria-label="Scenes">
            {scenes.length ? scenes.map((scene, index) => <label key={scene.sceneId} className="check">
              <input type="checkbox" checked={chosen.has(scene.sceneId)} onChange={() => setChosen((old) => {
                const next = new Set(old);
                if (!next.delete(scene.sceneId)) next.add(scene.sceneId);
                return next;
              })} />
              <span>{scene.number?.trim() || index + 1} {scene.heading || "Untitled scene"}{present.get(scene.sceneId) ? <small>No lines</small> : null}</span>
            </label>) : <p className="empty-note">No scenes yet.</p>}
          </div>
          <small>{chosen.size} of {scenes.length} scenes.{character ? " Add scenes without a line in the Characters panel." : ""}</small>
          <label className="check"><input type="checkbox" checked={compact} onChange={(e) => setCompact(e.target.checked)} /><span>Fit scenes on fewer pages</span></label>
          <label className="check"><input type="checkbox" checked={prefs.highlight} disabled={!character} onChange={(e) => setPrefs({ ...prefs, highlight: e.target.checked })} /><span>Bold the character’s lines</span></label>
          {sidesHint && <small>{sidesHint}</small>}
        </>}
        {mode === "elements" && <fieldset><legend>Include</legend>{(["sceneHeading", "action", "character", "dialogue", "parenthetical", "transition", "shot", "lyrics"] as ElementType[]).map((type) =>
          <label key={type} className="check"><input type="checkbox" checked={types.has(type)} onChange={() => setTypes((old) => { const next = new Set(old); if (!next.delete(type)) next.add(type); return next; })} /><span>{ELEMENT_LABELS[type]}</span></label>)}</fieldset>}
        <label className="field"><span>Recipient</span><input aria-label="Delivery recipient" maxLength={100} value={prefs.recipient} onChange={(e) => rename(e.target.value)} /></label>
        {field("watermark", "Watermark", named)}
        <div className="preference-actions">
          <button className="button" disabled={!named} onClick={() => setPrefs({ ...prefs, watermark: named, footer: "{date} · Sheet {page} of {pages} · Script page {source}" })}>Use recipient’s name</button>
          <button className="button" onClick={() => setPrefs(defaults)}>Reset</button>
        </div>
        <details><summary>Header and footer</summary>
          {field("header", "Header")}{field("footer", "Footer")}
          <small>You can use {"{title}, {date}, {page}, {pages}, {recipient} and {source}"}. Source is the page number in the full script.</small>
        </details>
      </div>
      <div className="delivery-actions">
        {error && <p role="alert">{error}</p>}
        {mode === "sides" && <button className="button" disabled={busy} onClick={() => app.openModal("reports.sides", { sides: [...chosen] })}>Export editable sides…</button>}
        <button className="button primary" disabled={busy || !prepared.drawings.length} onClick={() => void exportPdf()}>{busy ? "Exporting…" : "Export PDF…"}</button>
      </div>
    </div>
    {/* No scripts run in the frame. Same origin only lets this dialog scroll it. */}
    {prepared.drawings.length ? <iframe ref={frame} className="delivery-preview-frame" title="Delivery page preview" sandbox="allow-same-origin" srcDoc={html()} onLoad={settle} />
      : <div className="delivery-preview empty-note">{mode === "sides" ? "Choose a character or check scenes." : "Nothing in the script to show yet."}</div>}
  </div>;
}

export default DeliveryModal;
