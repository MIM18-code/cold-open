import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Y from "yjs";
import { ScreenplayDoc, plainText, type Paragraph } from "@screenplay/engine";
import { HistoryStore } from "../src/main/history/store.ts";
import { encodeNative, decodeNative } from "../src/renderer/core/fileformat.ts";
import { DocumentSession } from "../src/renderer/core/session.ts";
import { anchorAt, resolveAnchor, createRecord, deleteRecord, followUndo, putRecord, records, RECORD_PREFIX, type ProjectRecord } from "../src/renderer/features/rewrite/records.ts";
import { scopedMatches } from "../src/renderer/features/editor/search-scope.ts";
import { findMatches, suggestions } from "../src/renderer/features/editor/rules.ts";
import { canonicalBinding, validateBindings, resolveCommands } from "../src/renderer/core/shortcuts.ts";

const scene: Paragraph[] = [
  { id:"head",sceneId:"scene-one",type:"sceneHeading",runs:[{text:"INT. ROOM - DAY"}] },
  { id:"action",type:"action",runs:[{text:"Mara waits by the door."}] },
  { id:"mara",type:"character",runs:[{text:"MARA"}] },
  { id:"line",type:"dialogue",runs:[{text:"Open the door."}] },
  { id:"eli",type:"character",runs:[{text:"ELI"}] },
  { id:"answer",type:"dialogue",runs:[{text:"Leave the door shut."}] },
];
const makeDoc = () => ScreenplayDoc.fromScript({titlePage:[],paragraphs:structuredClone(scene)});

test("history persists native snapshots, deduplicates automatic state and validates every read",async()=>{
  const root=await mkdtemp(join(tmpdir(),"screenplay-history-")),key=crypto.randomUUID(),store=new HistoryStore(root),doc=makeDoc();
  try{
    const first=await store.record({documentId:key,label:"Automatic",named:false,data:encodeNative(doc,"Draft")});
    const again=await store.record({documentId:key,label:"Another time",named:false,data:encodeNative(doc,"Draft")});
    assert.equal(first.id,again.id);
    doc.insertText("action",0,"Later: ");
    const named=await store.record({documentId:key,label:"Before changing the ending",named:true,data:encodeNative(doc,"Draft")});
    assert.notEqual(named.id,first.id);assert.equal((await store.list(key)).length,2);
    const old=decodeNative(await store.read(key,first.id));assert.equal(plainText(old.doc.paragraph("action").runs),"Mara waits by the door.");old.doc.ydoc.destroy();
    await writeFile(join(root,key,`${first.id}.screenplay`),"corrupted");
    await assert.rejects(()=>store.read(key,first.id),/damaged/);
    await assert.rejects(()=>store.read("../../secrets",named.id),/identifier/);
    await assert.rejects(()=>store.remove(key,"../../other"),/identifier/);
    assert.equal(plainText(doc.paragraph("action").runs),"Later: Mara waits by the door.");
  }finally{doc.ydoc.destroy();await rm(root,{recursive:true,force:true});}
});

test("history serializes concurrent records and never silently prunes named snapshots",async()=>{
  const root=await mkdtemp(join(tmpdir(),"screenplay-history-")),key=crypto.randomUUID(),store=new HistoryStore(root),doc=makeDoc();
  try{
    await Promise.all(Array.from({length:20},(_,i)=>store.record({documentId:key,label:`Named ${i}`,named:true,data:encodeNative(doc)})));
    assert.equal((await store.list(key)).length,20);
    await assert.rejects(()=>store.record({documentId:key,label:"One too many",named:true,data:encodeNative(doc)}),/Twenty/);
    assert.equal((await store.list(key)).filter((e)=>e.named).length,20);
  }finally{doc.ydoc.destroy();await rm(root,{recursive:true,force:true});}
});

test("opening a snapshot while another change removes it never reports a false integrity error",async()=>{
  const root=await mkdtemp(join(tmpdir(),"screenplay-history-")),key=crypto.randomUUID(),store=new HistoryStore(root),doc=makeDoc();
  try{
    const entry=await store.record({documentId:key,label:"Automatic",named:false,data:encodeNative(doc,"Draft")});
    // The removal gets its chance between the read's index lookup and its file read.
    let removal:Promise<void>|undefined;
    const bytes=(store as any).bytes.bind(store);
    (store as any).bytes=async(path:string,limit:number)=>{
      if(path.endsWith(`${entry.id}.screenplay`))await Promise.race([removal,new Promise((resolve)=>setTimeout(resolve,200))]);
      return bytes(path,limit);
    };
    const read=store.read(key,entry.id);
    removal=store.remove(key,entry.id);
    assert.equal((await read).length,entry.bytes);
    await removal;
    await assert.rejects(()=>store.read(key,entry.id),/no longer in Draft History/);
  }finally{doc.ydoc.destroy();await rm(root,{recursive:true,force:true});}
});

test("history keeps the state hash to itself, refuses a null index plainly, and listing creates nothing",async()=>{
  const root=await mkdtemp(join(tmpdir(),"screenplay-history-")),key=crypto.randomUUID(),store=new HistoryStore(root),doc=makeDoc();
  try{
    assert.deepEqual(await store.list(key),[]);
    await assert.rejects(()=>stat(join(root,key)),/ENOENT/);
    const entry=await store.record({documentId:key,label:"Automatic",named:false,data:encodeNative(doc,"Draft")});
    assert.equal("stateHash" in entry,false);
    assert.equal("stateHash" in await store.record({documentId:key,label:"Same state",named:false,data:encodeNative(doc,"Draft")}),false);
    await writeFile(join(root,key,"index.json"),"null");
    await assert.rejects(()=>store.list(key),/Draft History's list is damaged/);
  }finally{doc.ydoc.destroy();await rm(root,{recursive:true,force:true});}
});

test("note anchors track edits before their text, recover moved exact text, and never guess a deleted target",()=>{
  const doc=makeDoc();
  const anchor=anchorAt(doc,{paragraphId:"action",offset:5},{paragraphId:"action",offset:10});
  doc.insertText("action",0,"Now ");
  assert.deepEqual(resolveAnchor(doc,anchor),{paragraphId:"action",from:9,to:14});
  const script=doc.toScript();doc.load(script); // simulate a remove/reinsert of paragraphs retaining IDs
  assert.deepEqual(resolveAnchor(doc,anchor),{paragraphId:"action",from:9,to:14});
  doc.deleteParagraph("action");assert.equal(resolveAnchor(doc,anchor),null);doc.ydoc.destroy();
});

test("notes and inactive alternatives remain out of normal screenplay text and use independent record revisions",()=>{
  const doc=makeDoc(),a=createRecord("alternative","Try another line","Let me in."),b=createRecord("note","Producer note","Quietly.");
  putRecord(doc,a);putRecord(doc,b);
  const saved=records(doc).find((r)=>r.id===a.id)!;
  putRecord(doc,{...saved,text:"Open up."},saved.revision);
  assert.throws(()=>putRecord(doc,{...saved,text:"Stale overwrite"},saved.revision),/changed/);
  assert.equal(records(doc,"note").length,1);
  assert(!doc.toScript().paragraphs.some((p)=>plainText(p.runs).includes("Open up.")));
  assert.equal((doc.meta.get(RECORD_PREFIX+a.id) as ProjectRecord).text,"Open up.");doc.ydoc.destroy();
});

/** Two writers with the same script and one beat, in both orders of Yjs, which decide whose record is kept. */
function twoWriters(check:(a:DocumentSession,b:DocumentSession,sync:()=>unknown[])=>void,watch=[followUndo,followUndo]){
  for(const clients of [[1,2],[2,1]]) {
    const start=makeDoc();putRecord(start,createRecord("beat","Opening","Nell waits."));
    const [a,b]=clients.map((client,i)=>{
      const session=new DocumentSession(ScreenplayDoc.fromUpdate(start.encodeState()));
      session.doc.ydoc.clientID=client;watch[i]?.(session);return session;
    }) as [DocumentSession,DocumentSession];
    check(a,b,()=>{
      // The second round carries what each app puts back.
      for(let round=0;round<2;round++){
        const [mine,theirs]=[a,b].map(({doc})=>doc.encodeState());
        Y.applyUpdate(a.doc.ydoc,theirs!,"co-writer");Y.applyUpdate(b.doc.ydoc,mine!,"co-writer");
      }
      assert.deepEqual(records(a.doc),records(b.doc));
      const [beat]=records(a.doc);return [beat!.title,beat!.text,!!beat!.resolved];
    });
    for(const session of [a,b]){session.destroy();session.doc.ydoc.destroy();}start.ydoc.destroy();
  }
}
const change=(session:DocumentSession,patch:Partial<ProjectRecord>)=>{
  const [record]=records(session.doc);
  session.undo.stopCapturing();session.edit(()=>putRecord(session.doc,{...record!,...patch},record!.revision));
};
test("two writers who change different parts of one record at once keep both changes",()=>twoWriters((a,b,sync)=>{
  change(a,{title:"Storm"});change(a,{resolved:true});change(b,{text:"Nell sits."});change(b,{text:"Nell sleeps."});
  assert.deepEqual(sync(),["Storm","Nell sleeps.",true]);
  a.undo.undo();b.undo.undo();
  assert.equal(sync()[0],"Storm");
  change(a,{text:"Nell runs."});sync();change(b,{title:"Flood"});
  assert.deepEqual(sync().slice(0,2),["Flood","Nell runs."]);
  a.edit(()=>deleteRecord(a.doc,records(a.doc)[0]!.id));
  assert.deepEqual([...a.doc.meta.keys()].filter(key=>key.startsWith("workbench.")),[]);
}));
test("a deleted note stays deleted while the co-writer's app merges two changes to it, but a newer change of theirs is not taken out",()=>{
  for(const again of [false,true]) twoWriters((a,b)=>{
    change(a,{title:"Storm"});change(b,{text:"Nell sleeps."});
    const [mine,theirs]=[a,b].map(({doc})=>doc.encodeState());
    Y.applyUpdate(b.doc.ydoc,mine!,"co-writer");
    b.edit(()=>deleteRecord(b.doc,records(b.doc)[0]!.id));
    Y.applyUpdate(a.doc.ydoc,theirs!,"co-writer");
    if(again)change(a,{title:"Flood"});
    for(let round=0;round<2;round++)for(const [from,to] of [[a,b],[b,a]] as const)Y.applyUpdate(to.doc.ydoc,from.doc.encodeState(),"co-writer");
    // A deletion and a newer change at the same moment: Yjs keeps that of the higher client ID.
    const isKept=again&&a.doc.ydoc.clientID===2;
    for(const {doc} of [a,b])assert.deepEqual(records(doc).map(({title,text})=>[title,text]),isKept?[["Flood","Nell sleeps."]]:[]);
  });
});
test("a writer with beta 43 gets what its record had replaced, and its next change to that counts",()=>twoWriters((a,b,sync)=>{
  const old=(patch:Partial<ProjectRecord>)=>{
    const [key,record]=[...a.doc.meta.entries()].find(([key])=>key.startsWith(RECORD_PREFIX)) as [string,ProjectRecord];
    a.edit(()=>a.doc.meta.set(key,{...record,...patch,revision:crypto.randomUUID()}));
  };
  old({title:"Storm"});change(b,{text:"Nell sleeps."});
  assert.equal(sync()[1],"Nell sleeps.");
  old({text:"Nell runs."});assert.equal(sync()[1],"Nell runs.");
},[()=>()=>{},followUndo]));
test("character and action search scopes cannot modify another speaker's matching words",()=>{
  const matches=findMatches(scene,"door",{matchCase:false,wholeWord:true});assert.equal(matches.length,3);
  assert.deepEqual(scopedMatches(scene,matches,"character",{character:"MARA"}).map((m)=>m.paragraphId),["line"]);
  assert.deepEqual(scopedMatches(scene,matches,"action",{}).map((m)=>m.paragraphId),["action"]);
  assert.equal(scopedMatches(scene,matches,"selection",{from:{paragraphId:"line",offset:0},to:{paragraphId:"line",offset:13}}).length,1);
  assert.equal(scopedMatches(scene,matches,"scene",{sceneId:"missing"}).length,0);
});

test("shortcut overrides preserve default commands and reject collisions or plain typing keys",()=>{
  const commands=[{id:"a",label:"Action",accelerator:"CmdOrCtrl+2",run(){}},{id:"b",label:"Dialogue",accelerator:"CmdOrCtrl+5",run(){}}];
  assert.strictEqual(resolveCommands(commands,{})[0],commands[0]);
  assert.equal(resolveCommands(commands,{a:"CmdOrCtrl+Shift+A"})[0]!.accelerator,"CmdOrCtrl+Shift+A");
  assert.equal(canonicalBinding("Command+Shift+A"),canonicalBinding("Shift+Cmd+A"));
  assert.throws(()=>validateBindings(commands,{a:"CmdOrCtrl+5"}),/use the same shortcut/);
  assert.throws(()=>validateBindings(commands,{a:"Alt+A"}),/accent/);
  assert.throws(()=>validateBindings(commands,{a:"CmdOrCtrl+V"}),/reserved/);
});

test("project SmartType custom lists add suggestions and suppress misspellings",()=>{
  assert.deepEqual(suggestions("character","MAR",3,scene,{names:["MARIAN"],excluded:["MARA"]})?.items,["MARIAN"]);
  assert(suggestions("sceneHeading","INT. WARE",9,scene,{locations:["WAREHOUSE"]})?.items.includes("WAREHOUSE - "));
});
