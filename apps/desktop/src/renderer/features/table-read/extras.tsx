import { compileReadPlan, scenesOf, NARRATOR, type ReadCue, type ReadOptions, type Script } from "@screenplay/engine";
import { useEffect, useRef, useState } from "react";
import { app } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useSession } from "../../core/hooks.ts";
import { desktop } from "../../core/platform.ts";
import { CHANNELS } from "../../../shared/api.ts";
import type { ReadEngine } from "../../../shared/channels/table-read.ts";
import { listeningNote } from "./notes.ts";
import { cancelSpeech } from "./voice-download.ts";
import { captureRead, restrictPassages } from "./workflow.ts";
import type { ReadPlayer } from "./player.ts";
import { mergePronunciations, parsePronunciationLines, parsePronunciations, pronunciationLines, pronounce, PRONUNCIATION_KEY, type Pronunciation } from "./pronunciation.ts";
import { anchorAt, createRecord, putRecord } from "../rewrite/records.ts";
import { caretParagraph } from "../story-map/caret.ts";

export { PRONUNCIATION_KEY };
export function scopedRead(source: Script, options: ReadOptions, scope: string): ReadCue[] {
  let cues=compileReadPlan(source,options);
  const current=caretParagraph(app.session), selection=app.editor?.getSelection();
  if(scope.startsWith("scene:")) cues=cues.filter((c)=>c.sceneId===scope.slice(6));
  else if(scope==="scene"){
    const scene=scenesOf(source.paragraphs).find((s)=>!!current&&s.paragraphIds.includes(current));
    if(!scene)throw new Error("Put the cursor in a scene, or choose Whole script.");
    cues=cues.filter((c)=>c.sceneId===scene.sceneId);
  }else if(scope==="caret"){
    const index=source.paragraphs.findIndex((p)=>p.id===current);
    if(index<0)throw new Error("Place the cursor in the screenplay first.");
    const ids=new Set(source.paragraphs.slice(index).map((p)=>p.id));
    cues=restrictPassages(cues,ids,source);
  }else if(scope==="selection"){
    if(!selection||(selection.anchor.paragraphId===selection.head.paragraphId&&selection.anchor.offset===selection.head.offset))throw new Error("Select a passage in the screenplay first.");
    const start=source.paragraphs.findIndex((p)=>p.id===selection.anchor.paragraphId),end=source.paragraphs.findIndex((p)=>p.id===selection.head.paragraphId);
    if(start<0||end<0)throw new Error("The selected passage changed. Select it again.");
    const high=start>end?selection.anchor:selection.head;
    const ids=new Set(source.paragraphs.slice(Math.min(start,end),Math.max(start,end)+(start!==end&&high.offset===0?0:1)).map((p)=>p.id));
    cues=restrictPassages(cues,ids,source);
  }
  return cues;
}
/** Shown while a reading goes on with words the writer has changed since it began. */
export function ChangedNotice({player,options,scope,onError}:{player:ReadPlayer;options:ReadOptions;scope:string;onError(message:string):void}){
  const session=useSession();
  const update=()=>{
    let cues=compileReadPlan(session.script(),options);
    // Preserve the original scope, even if the writer moved the caret elsewhere during playback.
    if(scope==="scene" || scope.startsWith("scene:")){const ids=new Set(player.cues.map((c)=>c.sceneId));cues=cues.filter((c)=>ids.has(c.sceneId));}
    else if(scope==="selection"){const ids=new Set(player.cues.flatMap((c)=>c.paragraphIds));cues=cues.filter((c)=>c.paragraphIds.some((id)=>ids.has(id)));}
    else if(scope==="caret"){const first=player.cues[0]?.paragraphIds[0],at=session.script().paragraphs.findIndex((p)=>p.id===first);if(at<0)throw new Error("The reading's starting paragraph was removed. Restart from a new cursor position.");const ids=new Set(session.script().paragraphs.slice(at).map((p)=>p.id));cues=cues.filter((c)=>c.paragraphIds.some((id)=>ids.has(id)));}
    player.queueUpdatedPlan(cues);
  };
  if(!player.stale||!player.active)return null;
  return <div className="reader-changed" role="status"><p>The script changed. This reading is still using the earlier version.</p><button className="button" disabled={player.updateQueued} onClick={()=>{onError("");try{update();}catch(e){onError(errorMessage(e));}}}>{player.updateQueued?"Changes start after this speech":"Read the changed script"}</button></div>;
}
export function ReaderExtras({player,engine,voices,options,scope,ready,onExporting}:{player:ReadPlayer;engine:ReadEngine;voices:Record<string,string>;options:ReadOptions;scope:string;ready:boolean;onExporting(active:boolean):void}){
  const session=useSession(),savedRules=()=>parsePronunciations(session.doc.meta.get(PRONUNCIATION_KEY)),[opened,setOpened]=useState(savedRules),[rules,setRules]=useState(()=>pronunciationLines(opened)),[error,setError]=useState("");
  const [exporting,setExporting]=useState(false),[progress,setProgress]=useState({completed:0,total:0}),[manifest,setManifest]=useState<unknown>(null);
  const activeExport=useRef<string|null>(null);
  const showRules=(list:Pronunciation[])=>{setOpened(list);setRules(pronunciationLines(list));};
  useEffect(()=>{showRules(savedRules());setManifest(null);},[session]);
  useEffect(()=>{
    const off=desktop.on("table-read:export-progress",(raw)=>{const p=raw as {id:string;completed:number;total:number};if(p?.id===activeExport.current)setProgress(p);});
    return()=>{off();if(activeExport.current){activeExport.current=null;void cancelSpeech().catch(()=>undefined);}};
  },[]);
  const handle=(fn:()=>void|Promise<void>)=>{setError("");void Promise.resolve().then(fn).catch((e)=>setError(errorMessage(e)));};
  const exportAudio=async()=>{
    if(exporting)return;
    app.flushPending();if(app.session!==session)throw new Error("The open script changed. Try exporting again.");
    const source=session.script(),cues=scopedRead(source,options,scope),rules=session.doc.meta.get(PRONUNCIATION_KEY);
    if(!cues.length)throw new Error("There is no readable text in this range.");
    const snapshot = captureRead(cues, voices);
    const planned=snapshot.cues.map((c)=>{const voice=snapshot.voices[c.speaker];if(!voice)throw new Error(`Choose a voice for ${c.speaker}.`);return{id:c.id,text:pronounce(c.text,rules),voice,scene:c.sceneHeading,speaker:c.speaker};});
    const path=await desktop.invoke<string|null>(CHANNELS.saveDialog,{title:"Export Table Read",defaultPath:`${session.name} table read.wav`,filters:[{name:"WAV audio",extensions:["wav"]}]});
    if(!path||app.session!==session)return;
    player.stop();await cancelSpeech();
    const id=crypto.randomUUID();activeExport.current=id;setExporting(true);onExporting(true);setProgress({completed:0,total:planned.length});setManifest(null);
    try{
      const result=await desktop.invoke<unknown>("table-read:export",{id,path,engine,title:session.name,cues:planned,gapMs:player.gapMs});
      if(activeExport.current===id){setManifest({ sourceRevision: snapshot.sourceRevision, voices: snapshot.voices, result });app.toast("Audio exported at normal speed.","success");}
    }finally{if(activeExport.current===id)activeExport.current=null;setExporting(false);onExporting(false);}
  };
  return <section className="reader-extras" aria-label="Reading and rehearsal tools">
    <label className="check"><input type="checkbox" checked={player.repeat} onChange={(e)=>player.setRepeat(e.target.checked)}/><span>Repeat when finished</span></label>
    <label className="field"><span>Rehearse a role</span><select disabled={player.active||exporting} value={player.rehearsalSpeaker} onChange={(e)=>{const speaker=e.target.value;handle(()=>player.setRehearsalSpeaker(speaker));}}><option value="">Nobody, read every role</option>{Object.keys(voices).filter((name)=>name!==NARRATOR).map((name)=><option key={name}>{name}</option>)}</select></label>
    {player.awaitingCue&&<button className="button primary" onClick={()=>player.resume()}>Your cue: continue after your line</button>}
    <button className="button" disabled={!player.active || session.readOnly} onClick={()=>handle(()=>{
      const cue = player.cues[player.index];
      if (!cue) return;
      const record = listeningNote(session, cue, { id: player.sessionId, revision: player.sourceRevision });
      app.openModal("rewrite.edit", { sessionId: session.id, isNew: true, record });
    })}>Note at this line</button>
    <div className="reader-footer"><button className="button" disabled={!player.cues[player.index]?.paragraphIds.length||session.readOnly} onClick={()=>handle(()=>{
      const cue=player.cues[player.index]!,id=cue.paragraphIds.find((id)=>session.doc.has(id));if(!id)throw new Error("That passage was removed.");
      session.undo.stopCapturing();session.edit(()=>putRecord(session.doc,createRecord("bookmark",`Listening: ${cue.sceneHeading}`,cue.text.slice(0,300),{anchor:anchorAt(session.doc,{paragraphId:id,offset:0})})));session.undo.stopCapturing();app.toast("Reading position saved in Bookmarks.","success");
    })}>Bookmark</button><button className="button" disabled={!ready||exporting} onClick={()=>handle(exportAudio)}>Export audio…</button></div>
    {exporting&&<div role="status"><progress value={progress.completed} max={Math.max(1,progress.total)}/><p>{progress.completed} / {progress.total} passages</p><button className="button" onClick={()=>handle(async()=>{await cancelSpeech();})}>Cancel audio export</button></div>}
    {manifest!==null&&<button className="button" onClick={()=>handle(async()=>{const path=await desktop.invoke<string|null>(CHANNELS.saveDialog,{title:"Save Chapter List",defaultPath:`${session.name} reading chapters.json`,filters:[{name:"JSON",extensions:["json"]}]});if(path)await desktop.invoke(CHANNELS.writeFile,path,JSON.stringify(manifest,null,2));})}>Save chapter list…</button>}
    <details><summary>Pronunciations</summary><p>One per line, such as Mara = Mah-rah. The script itself doesn't change.</p><textarea aria-label="Project pronunciations" rows={5} value={rules} maxLength={25000} onChange={(e)=>setRules(e.target.value)}/><button className="button" disabled={session.readOnly||player.active||exporting} onClick={()=>handle(()=>{const merged=mergePronunciations(opened,parsePronunciationLines(rules),savedRules());session.undo.stopCapturing();session.edit(()=>session.doc.meta.set(PRONUNCIATION_KEY,merged));session.undo.stopCapturing();showRules(merged);app.toast("Pronunciations saved.","success");})}>Save pronunciations</button></details>
    {error&&<p role="alert">{error}</p>}
  </section>;
}
