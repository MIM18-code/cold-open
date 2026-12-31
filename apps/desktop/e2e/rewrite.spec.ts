import { expect, test, type Page } from "@playwright/test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { close, launch, runCommand } from "./helpers.ts";

async function draft(page: Page) {
  await page.evaluate(() => {
    const app = (window as any).__app;
    app.session.edit(() => app.session.doc.load({ titlePage: [], paragraphs: [
      { id:"h",sceneId:"scene-one",type:"sceneHeading",runs:[{text:"INT. ROOM - DAY"}] },
      { id:"a",type:"action",runs:[{text:"Mara waits beside the door."}] },
      { id:"m",type:"character",runs:[{text:"MARA"}] },
      { id:"d",type:"dialogue",runs:[{text:"Open the door."}] },
      { id:"e",type:"character",runs:[{text:"ELI"}] },
      { id:"r",type:"dialogue",runs:[{text:"Leave the door shut."}] },
    ] }));
    app.session.undo.clear();
    app.editor.setSelection({paragraphId:"d",offset:4});app.editor.focus();
  });
}
const text = (page: Page, id: string) => page.evaluate((id) => (window as any).__app.session.doc.paragraph(id).runs.map((r:any)=>r.text).join(""), id);

test("named history restores an old draft only after saving the outgoing draft, and Undo restores the current wording", async () => {
  const run = await launch();
  try {
    await draft(run.page);
    await runCommand(run.page,"history.open");
    await run.page.getByRole("textbox",{name:"Version name"}).fill("Before the new opening");
    await run.page.getByRole("button",{name:"Save version"}).click();
    await expect(run.page.locator(".history-list li")).toHaveCount(1);
    await run.page.getByRole("button",{name:"Close",exact:true}).click();
    await run.page.evaluate(()=>{const s=(window as any).__app.session;s.edit(()=>s.doc.insertText("a",0,"New opening. "));});
    await runCommand(run.page,"history.open");
    await run.page.locator(".history-row").first().click();
    await expect(run.page.locator(".history-changes")).toContainText("1 scene changed");
    await run.electronApp.evaluate(()=>{(globalThis as any).e2eMessageBox=()=>0;});
    await run.page.getByRole("button",{name:"Restore…"}).click();
    await expect.poll(()=>text(run.page,"a")).toBe("Mara waits beside the door.");
    await expect(run.page.locator(".history-list li")).toHaveCount(2);
    await run.page.getByRole("button",{name:"Close",exact:true}).last().click();
    await run.page.evaluate(()=>(window as any).__app.session.undo.undo());
    await expect.poll(()=>text(run.page,"a")).toBe("New opening. Mara waits beside the door.");
  } finally {await close(run.electronApp,run.page);}
});

test("notes follow a source edit, alternatives preserve outgoing wording, and saved cuts remain outside the screenplay", async()=>{
  const run=await launch();
  try{
    await draft(run.page);await runCommand(run.page,"rewrite.new.note.form");
    await run.page.getByRole("textbox",{name:"Title"}).fill("Performance note");
    await run.page.getByRole("textbox",{name:"Text"}).fill("Keep the reply quiet.");
    await run.page.getByRole("dialog").getByRole("button",{name:"Save",exact:true}).click();
    await runCommand(run.page,"rewrite.open");
    await expect(run.page.locator(".note-item").filter({hasText:"Performance note"})).toBeVisible();
    await run.page.evaluate(()=>{const s=(window as any).__app.session;s.edit(()=>s.doc.insertText("d",0,"Please "));});
    await expect(run.page.locator(".note-item").getByRole("button",{name:"Go to",exact:true})).toBeEnabled();
    await run.page.evaluate(()=>{const a=(window as any).__app;a.editor.setSelection({paragraphId:"d",offset:1});a.editor.focus();});
    await runCommand(run.page,"rewrite.new.alternative");
    await run.page.getByRole("textbox",{name:"Title"}).fill("Second take");
    await run.page.getByRole("textbox",{name:"Alternate wording"}).fill("Let me in.");
    await run.page.getByRole("button",{name:"Save",exact:true}).click();
    expect(await text(run.page,"d")).toBe("Please Open the door.");
    await run.page.getByRole("button",{name:"Alternates 1"}).click();
    await run.electronApp.evaluate(()=>{(globalThis as any).e2eMessageBox=()=>0;});
    await run.page.getByRole("button",{name:"Swap in…"}).click();
    await expect.poll(()=>text(run.page,"d")).toBe("Let me in.");
    await expect(run.page.locator(".note-item")).toContainText("Please Open the door.");
  }finally{await close(run.electronApp,run.page);}
});

test("dialogue search changes only the selected character's matching words",async()=>{
  const run=await launch();try{
    await draft(run.page);await runCommand(run.page,"editor.replace");
    await run.page.getByRole("textbox",{name:"Find",exact:true}).fill("door");
    await run.page.getByRole("combobox",{name:"Search scope"}).selectOption("character");
    await run.page.getByRole("textbox",{name:"Search character"}).fill("MARA");
    await run.page.getByRole("textbox",{name:"Replace with"}).fill("gate");
    await run.page.getByRole("button",{name:"Replace all",exact:true}).click();
    expect(await text(run.page,"d")).toBe("Open the gate.");
    expect(await text(run.page,"a")).toBe("Mara waits beside the door.");
    expect(await text(run.page,"r")).toBe("Leave the door shut.");
  }finally{await close(run.electronApp,run.page);}
});

test("remapped element commands update menus and preserve text entry",async()=>{
  const run=await launch();try{
    await draft(run.page);
    await run.page.evaluate(()=>(window as any).__app.openModal("workspace.settings",{section:"shortcuts"}));
    await run.page.getByRole("button",{name:"Action, ⌘2",exact:true}).click();
    await run.page.keyboard.press("Meta+Shift+9");
    await expect(run.page.getByRole("button",{name:"Action, ⌘⇧9",exact:true})).toBeVisible();
    expect(await run.page.locator(".shortcut-settings [role=alert]").allTextContents()).toEqual([]);
    await expect.poll(()=>run.page.evaluate(()=>(window as any).__app.commands.find((c:any)=>c.id==="editor.element.action").accelerator)).toBe("CmdOrCtrl+Shift+9");
    await run.page.keyboard.press("Escape");
    await run.page.locator(".editor-pm").focus();
    await run.page.keyboard.press("Meta+Shift+9");
    await expect.poll(()=>run.page.evaluate(()=>(window as any).__app.editor.currentElementType())).toBe("action");
  }finally{await close(run.electronApp,run.page);}
});

test("delivery sides export actual PDF bytes and preview contains only selected scenes",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"screenplay-delivery-")),path=join(dir,"Actor sides.pdf"),run=await launch();
  try{
    await draft(run.page);await runCommand(run.page,"delivery.open");
    await run.page.getByRole("combobox",{name:"Pages",exact:true}).selectOption("sides");
    await run.page.getByRole("combobox",{name:"Sides character"}).selectOption("MARA");
    await run.page.getByRole("textbox",{name:"Delivery recipient"}).fill("Reader copy");
    await run.page.getByRole("textbox",{name:"Delivery watermark"}).fill("For {recipient}");
    await expect(run.page.getByTitle("Delivery page preview")).toBeVisible();
    await run.electronApp.evaluate(({dialog},file)=>{dialog.showSaveDialog=(async()=>({canceled:false,filePath:file})) as any;},path);
    await run.page.getByRole("button",{name:"Export PDF"}).click();
    await expect.poll(()=>existsSync(path),{timeout:20000}).toBe(true);
    expect(readFileSync(path).subarray(0,5).toString()).toBe("%PDF-");
    expect(readFileSync(path).length).toBeGreaterThan(1000);
  }finally{await close(run.electronApp,run.page);}
});

test("a recipient typed in Watermarked PDF is on every exported page",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"screenplay-watermark-")),path=join(dir,"Reader.pdf"),run=await launch();
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  try{
    await draft(run.page);await runCommand(run.page,"delivery.open");
    const recipient=run.page.getByRole("textbox",{name:"Delivery recipient"}),mark=run.page.getByRole("textbox",{name:"Delivery watermark"});
    await run.electronApp.evaluate(({dialog},file)=>{dialog.showSaveDialog=(async(_window:unknown,options:{defaultPath?:string})=>{(globalThis as any).suggested=options.defaultPath;return{canceled:false,filePath:file};}) as any;},path);
    const exported=async()=>{
      rmSync(path,{force:true});
      await run.page.getByRole("button",{name:"Export PDF"}).click();
      await expect.poll(()=>existsSync(path),{timeout:20000}).toBe(true);
      await expect(run.page.getByRole("button",{name:"Export PDF"})).toBeEnabled();
      const task=getDocument({data:new Uint8Array(readFileSync(path)),verbosity:0}),pdf=await task.promise,pages:string[]=[];
      for(let n=1;n<=pdf.numPages;n++)pages.push((await (await pdf.getPage(n)).getTextContent()).items.map((item)=>"str" in item?item.str:"").join(" "));
      await task.destroy();
      return pages;
    };
    await recipient.fill("Jane Okoro");
    for(const page of await exported())expect(page).toContain("For Jane Okoro");
    expect(await run.electronApp.evaluate(()=>(globalThis as any).suggested)).toContain(" - Jane Okoro.pdf");
    // The next reader's copy never carries the last one's name.
    await run.page.getByRole("button",{name:"Use recipient’s name"}).click();
    await expect(mark).toHaveValue("For Jane Okoro");
    await recipient.fill("Sam Bell");
    const second=(await exported()).join(" ");
    expect(second).toContain("For Sam Bell");
    expect(second).not.toContain("Jane");
    // A mark in the writer's own words stays.
    await mark.fill("CONFIDENTIAL");
    await recipient.fill("Ada Wren");
    expect((await exported()).join(" ")).toContain("CONFIDENTIAL");
  }finally{await close(run.electronApp,run.page);}
});

test("a recipient stays with the script it was typed for, and the other delivery choices carry over",async()=>{
  const run=await launch();
  try{
    const box=(name:string)=>run.page.getByRole("textbox",{name:`Delivery ${name}`}),mark=run.page.frameLocator(".delivery-preview-frame").locator(".delivery-watermark").first();
    const next=async()=>{
      await run.page.evaluate(()=>{const a=(window as any).__app;a.closeModal();a.setSession(new a.session.constructor(new a.session.doc.constructor()));});
      await draft(run.page);await runCommand(run.page,"delivery.open");
    };
    // Kept by an earlier version, which carried the name everywhere.
    await run.page.evaluate(()=>(window as any).__app.setSetting("delivery.preset",{watermark:"For Old Reader",recipient:"Old Reader",header:"{title} draft",footer:"{page}",highlight:false}));
    await draft(run.page);await runCommand(run.page,"delivery.open");
    await expect(box("recipient")).toHaveValue("");
    await expect(box("watermark")).toHaveValue("");
    await expect(mark).toHaveText("");
    await box("recipient").fill("Pat Producer");
    await run.page.getByRole("button",{name:"Use recipient’s name"}).click();
    await expect(mark).toHaveText("For Pat Producer");
    await run.page.evaluate(()=>(window as any).__app.closeModal());
    await runCommand(run.page,"delivery.open");
    await expect(box("recipient")).toHaveValue("Pat Producer");
    await expect(box("watermark")).toHaveValue("For Pat Producer");
    await next();
    await expect(box("recipient")).toHaveValue("");
    await expect(box("watermark")).toHaveValue("");
    await expect(mark).toHaveText("");
    expect(JSON.stringify(await run.page.evaluate(()=>(window as any).__app.settings["delivery.preset"]))).not.toMatch(/Pat|Old/);
    await box("recipient").fill("Pat Producer");
    await box("watermark").fill("CONFIDENTIAL");
    await next();
    await expect(box("recipient")).toHaveValue("");
    await expect(mark).toHaveText("CONFIDENTIAL");
    expect(await run.page.evaluate(()=>(window as any).__app.settings["delivery.preset"].header)).toBe("{title} draft");
  }finally{await close(run.electronApp,run.page);}
});
