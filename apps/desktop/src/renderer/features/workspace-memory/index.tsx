import { type Feature } from "../../core/app.ts";
import { useSetting } from "../../core/hooks.ts";
import { isDesktop } from "../../core/platform.ts";
import type { EditorBridge } from "../../core/editor-bridge.ts";
import { RecentScripts } from "./recent.tsx";

interface PositionMemory { paragraphId: string; offset: number; scrollTop: number; at: number; }
const pathKeys = new Map<string, Promise<string>>();
function positionKey(path: string): Promise<string> {
  let key = pathKeys.get(path);
  if (!key) { key = crypto.subtle.digest("SHA-256",new TextEncoder().encode(path)).then((bytes)=>"workspace.position."+[...new Uint8Array(bytes)].map((b)=>b.toString(16).padStart(2,"0")).join(""));pathKeys.set(path,key); }
  return key;
}
function MemorySettings() {
  const [restore, setRestore] = useSetting("workspace.restorePosition", true);
  const [windows, setWindows] = useSetting("workspace.restoreWindows", false);
  return <div>
    <label className="check"><input type="checkbox" checked={restore} onChange={(e) => void setRestore(e.target.checked)} /><span>Return to where I was writing when a script reopens</span></label>
    <label className="check"><input type="checkbox" checked={windows} onChange={(e) => void setWindows(e.target.checked)} /><span>Reopen my scripts when Cold Open starts<small>Up to 20 saved scripts, in the windows they were in. Leave this off on a Mac you share.</small></span></label>
  </div>;
}
const feature:Feature={id:"workspace-memory",commands:[{id:"file.recent",label:"Open Recent…",menu:"File",group:"open",run:(a)=>a.openModal("file.recent")}],modals:[{id:"file.recent",title:"Open Recent",width:560,component:RecentScripts}],settings:[{id:"workspaceMemory",title:"Reopening scripts",order:19,component:MemorySettings}],activate(a){
  let boundSession = a.session;
  let editor:EditorBridge|null=null, offSelection=()=>{},offState=()=>{},timer:ReturnType<typeof setTimeout>|undefined,epoch=0,key:string|null=null;
  let scroller:HTMLElement|null=null,scrolled=()=>{},typing=false;
  // The saved place is for a script's first showing in this window. After that the editor keeps its own place between
  // views, and putting an older one back would undo a jump made from a planning view.
  const placed=new WeakSet<object>();
  const bind=()=>{
    if(a.editor===editor && a.session===boundSession)return;
    boundSession=a.session;
    offSelection();offState();scroller?.removeEventListener("scroll",scrolled);clearTimeout(timer);epoch++;key=null;editor=a.editor;
    if(!editor||!isDesktop)return;
    const active=editor,session=a.session,myEpoch=epoch,first=!placed.has(session);
    placed.add(session);
    const caret=()=>{const at=active.getSelection()?.head;return at?`${at.paragraphId}:${at.offset}`:"";},opened=caret();
    const save=()=>{clearTimeout(timer);timer=setTimeout(()=>{
      if(myEpoch!==epoch||!key||!session.path||!a.setting("workspace.restorePosition",true))return;
      const point=active.getSelection()?.head;if(!point)return;
      const value:PositionMemory={...point,scrollTop:scroller?.scrollTop??0,at:Date.now()};
      void a.setSetting(key,value).catch(()=>undefined);
    },500);};
    scroller=document.querySelector<HTMLElement>(".editor-scroll");scrolled=save;scroller?.addEventListener("scroll",scrolled,{passive:true});
    const configure=async()=>{
      if(!session.path)return;
      const token=epoch,path=session.path,version=session.version;
      const next=await positionKey(path);if(token!==epoch||a.session!==session||session.path!==path)return;
      const was=key;key=next;
      if(!first||was===next||!a.setting("workspace.restorePosition",true)||session.version!==version)return;
      const stored=a.setting<PositionMemory|null>(next,null);
      if(!stored||typeof stored.paragraphId!=="string"||!Number.isFinite(stored.offset)||!Number.isFinite(stored.scrollTop)||!session.doc.has(stored.paragraphId))return;
      requestAnimationFrame(()=>{if(epoch!==token||typing||caret()!==opened||a.session!==session||session.version!==version)return;active.setSelection({paragraphId:stored.paragraphId,offset:Math.max(0,Math.min(stored.offset,session.doc.paragraph(stored.paragraphId).runs.reduce((n,r)=>n+r.text.length,0)))});if(scroller)scroller.scrollTop=Math.max(0,stored.scrollTop);});
    };
    typing=false;const markInput=()=>{typing=true;};document.addEventListener("beforeinput",markInput,{once:true,capture:true});
    offSelection=active.onSelectionChange(save);offState=session.onState(()=>{void configure().catch(()=>undefined);});
    const oldOff=offState;offState=()=>{oldOff();document.removeEventListener("beforeinput",markInput,true);};
    void configure().catch(()=>undefined);
  };
  bind();const off=a.subscribe(bind);return()=>{off();offSelection();offState();scroller?.removeEventListener("scroll",scrolled);clearTimeout(timer);};
}};
export default feature;
