// The one Notes panel: script notes and Cold Open's own records together, written and edited in place.
import { expect, test, type Page } from "@playwright/test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { close, confirmNextPrompt, launch, runCommand } from "./helpers.ts";

const KEY = process.platform === "darwin" ? "Meta" : "Control";

async function seed(page: Page): Promise<void> {
  await page.evaluate(() => {
    const app = (window as any).__app;
    app.session.edit(() => app.session.doc.load({ titlePage: [], paragraphs: [
      { id: "h", sceneId: "s1", type: "sceneHeading", runs: [{ text: "INT. PIER - DAY" }] },
      { id: "a", type: "action", runs: [{ text: "Gulls circle a stalled crane." }] },
      { id: "c", type: "character", runs: [{ text: "NOOR" }] },
      { id: "d", type: "dialogue", runs: [{ text: "It moved last night." }] },
      { id: "z", type: "action", runs: [{ text: "The crane groans." }] },
    ] }));
    app.session.undo.clear();
    app.editor.setSelection({ paragraphId: "a", offset: 0 });
    app.editor.focus();
  });
}
const select = (page: Page, id: string, from: number, to = from, end = id) => page.evaluate(([id, from, to, end]) => {
  const app = (window as any).__app;
  app.editor.setSelection({ paragraphId: id, offset: from }, { paragraphId: end, offset: to });
  app.editor.focus();
}, [id, from, to, end] as const);
const panel = (page: Page) => page.getByRole("region", { name: "Notes", exact: true });
const rows = (page: Page) => panel(page).locator(".note-item");
const texts = (page: Page) => panel(page).locator(".note-item > .note-text").allTextContents();
const button = (page: Page, name: string) => panel(page).getByRole("button", { name, exact: true });
const records = (page: Page) => page.evaluate(() => [...(window as any).__app.session.doc.meta.entries()]
  .filter(([k]: [string]) => k.startsWith("workbench.record.")).map(([, v]: [string, any]) => ({ kind: v.kind, text: v.text, title: v.title, anchor: v.anchor?.paragraphId, parentId: v.parentId, resolved: v.resolved })));

/** New note on whatever is selected, saved with ⌘Return. */
async function write(page: Page, text: string, general = false): Promise<void> {
  await button(page, "New note").click();
  await panel(page).getByLabel("Note text").fill(text);
  if (general) await panel(page).getByRole("checkbox", { name: /General note/ }).check();
  await panel(page).getByLabel("Note text").press(`${KEY}+Enter`);
  await expect(panel(page).locator(".note-editor")).toHaveCount(0);
}
async function exportFdx(run: { electronApp: any; page: Page }, path: string): Promise<string> {
  await run.electronApp.evaluate(({ dialog }: any, file: string) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: file });
    (globalThis as any).e2eMessageBox = () => 0;
  }, path);
  await runCommand(run.page, "file.exportFdx");
  await expect.poll(() => existsSync(path)).toBe(true);
  return readFileSync(path, "utf8");
}

test("the old Script Notes panel and commands all land in the one Notes panel", async () => {
  const run = await launch();
  try {
    const { page } = run;
    await seed(page);
    expect(await page.evaluate(() => (window as any).__app.panels.filter((p: any) => /note/i.test(p.title)).map((p: any) => p.id))).toEqual(["rewrite"]);
    const right = () => page.evaluate(() => (window as any).__app.ui.rightPanel);
    for (const open of ["fdxNotes.open", "rewrite.open", "panel.fdxNotes", "panel.rewrite"]) {
      await page.evaluate(() => { const a = (window as any).__app; if (a.ui.rightPanel) a.togglePanel(a.ui.rightPanel, false); });
      await runCommand(page, open);
      expect(await right()).toBe("rewrite");
      await expect(panel(page)).toBeVisible();
    }
    await page.evaluate(() => (window as any).__app.togglePanel("fdxNotes"));
    expect(await right()).toBeNull();
    await page.evaluate(() => (window as any).__app.togglePanel("fdxNotes", true));
    await expect(panel(page)).toContainText("Select a passage and choose New note.");
    // Each action is offered once: no two palette entries or Tools items share a name.
    const names = await page.evaluate(() => {
      const list = (window as any).__app.commands.filter((c: any) => /note|bookmark|cuts|alternate/i.test(c.label));
      return { palette: list.filter((c: any) => !c.hidden).map((c: any) => c.label), tools: list.filter((c: any) => c.menu === "Tools" && c.group === "rewrite").map((c: any) => c.label) };
    });
    expect(new Set(names.palette).size).toBe(names.palette.length);
    expect(names.tools).toEqual(["Quick Note", "New Bookmark", "Save Selection to Cuts", "New Alternate Line", "Show Notes", "Notes Since Last Time"]);
  } finally { await close(run.electronApp, run.page); }
});

test("New note pins to the selection, else to the caret's paragraph, or stays general, and the list follows the script", async () => {
  const run = await launch();
  try {
    const { page } = run;
    await seed(page);
    await runCommand(page, "rewrite.open");
    await select(page, "z", 4, 9);
    await write(page, "Which crane?");
    await expect(page.locator(".editor-pm")).toBeFocused();
    await select(page, "a", 7);
    await write(page, "Gulls first");
    // A second note on the same line is the current one once it's saved.
    await write(page, "Gulls again");
    await expect(panel(page).locator("[aria-current]")).toHaveText(/Gulls again/);
    await page.evaluate(() => (window as any).__app.session.undo.undo());
    await expect(rows(page)).toHaveCount(2);
    await write(page, "Ask the harbor master", true);
    // ⌘⇧M still opens the quick box and files a project note on the caret's line.
    await select(page, "d", 3);
    await page.keyboard.press(`${KEY}+Shift+M`);
    await page.keyboard.type("Say it flatly");
    await page.keyboard.press("Escape");
    await expect.poll(() => texts(page)).toEqual(["Gulls first", "Say it flatly", "Which crane?", "Ask the harbor master"]);
    await expect(panel(page).locator(".note-quote")).toHaveText(["Gulls circle a stalled crane.", "It moved last night.", "crane"]);
    expect((await records(page)).map((r) => [r.text, r.anchor])).toEqual([["Ask the harbor master", undefined], ["Say it flatly", "d"]]);
    await expect(page.getByRole("complementary", { name: "Notes Since Last Time" })).toHaveCount(0);

    // Filters: a kind with nothing in it isn't offered.
    const group = panel(page).getByRole("group", { name: "Show" });
    await expect(group.getByRole("button")).toHaveText(["All 4", "On the page 3", "General 1"]);
    await button(page, "General 1").click();
    expect(await texts(page)).toEqual(["Ask the harbor master"]);
    await button(page, "All 4").click();
    await panel(page).getByRole("searchbox").fill("crane");
    expect(await texts(page)).toEqual(["Gulls first", "Which crane?"]);
    await panel(page).getByRole("searchbox").fill("");

    // The caret marks its note, and clicking a note goes to its passage without selecting it for overtyping.
    await select(page, "z", 6);
    await expect(rows(page).filter({ hasText: "Which crane?" })).toHaveAttribute("aria-current", "true");
    await rows(page).filter({ hasText: "Gulls first" }).locator("> .note-text").click();
    await expect.poll(() => page.evaluate(() => (window as any).__app.editor.getSelection())).toEqual({ anchor: { paragraphId: "a", offset: 0 }, head: { paragraphId: "a", offset: 0 } });
    await expect(panel(page).locator("[aria-current]")).toHaveText(/Gulls first/);
    await expect(page.locator(".editor-pm .note-passage")).toHaveText("Gulls circle a stalled crane.");
    // A note made at the cursor marks its whole line too.
    await select(page, "d", 0);
    await expect(panel(page).locator("[aria-current]")).toHaveText(/Say it flatly/);
    await expect(page.locator(".editor-pm .note-passage")).toHaveText("It moved last night.");
    await select(page, "a", 0);
    // The keyboard does the same.
    await rows(page).first().focus();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect.poll(() => page.evaluate(() => (window as any).__app.editor.getSelection().head.paragraphId)).toBe("d");

    // One Undo takes a note back.
    await select(page, "c", 1);
    await write(page, "Undo me");
    await expect(rows(page)).toHaveCount(5);
    await page.evaluate(() => (window as any).__app.session.undo.undo());
    await expect(rows(page)).toHaveCount(4);
  } finally { await close(run.electronApp, run.page); }
});

test("a note is edited in place, resolved, replied to and deleted, and Cancel leaves it alone", async () => {
  const run = await launch();
  try {
    const { page } = run;
    await seed(page);
    await runCommand(page, "rewrite.open");
    await write(page, "First thought", true);
    const row = rows(page).filter({ hasText: "First thought" });
    await row.hover();
    await row.getByRole("button", { name: "Edit" }).click();
    expect(await page.evaluate(() => (window as any).__app.ui.modal)).toBeNull();
    await panel(page).getByLabel("Note text").fill("Second thought");
    await button(page, "Cancel").click();
    expect(await texts(page)).toEqual(["First thought"]);
    await row.focus();
    await row.getByRole("button", { name: "Edit" }).click();
    await panel(page).getByLabel("Note text").fill("Second thought");
    await button(page, "Save").click();
    await expect.poll(() => texts(page)).toEqual(["Second thought"]);
    const edited = rows(page).filter({ hasText: "Second thought" });
    await edited.hover();
    await edited.getByRole("button", { name: "Reply" }).click();
    await panel(page).getByLabel("Reply text").fill("Agreed");
    await button(page, "Save").click();
    await expect(edited.locator(".note-reply")).toContainText("Agreed");
    await edited.hover();
    await edited.getByRole("button", { name: "Resolve" }).click();
    await expect(rows(page)).toHaveCount(0);
    await button(page, "Show resolved").click();
    await expect(edited).toBeVisible();
    await edited.hover();
    await edited.getByRole("button", { name: "Reopen" }).click();
    await expect(edited.getByRole("button", { name: "Resolve" })).toHaveCount(1);
    await confirmNextPrompt(run.electronApp);
    await edited.hover();
    await edited.getByRole("button", { name: "Delete", exact: true }).click();
    await expect.poll(() => records(page)).toEqual([]);
    await page.evaluate(() => (window as any).__app.session.undo.undo());
    await expect.poll(async () => (await records(page)).map((r) => r.text).sort()).toEqual(["Agreed", "Second thought"]);
  } finally { await close(run.electronApp, run.page); }
});

test("a reply that arrives while Delete asks is counted before it goes, and never deleted unseen", async () => {
  const run = await launch();
  try {
    const { page, electronApp } = run;
    await seed(page);
    await runCommand(page, "rewrite.open");
    await write(page, "Move the crane", true);
    const row = rows(page).filter({ hasText: "Move the crane" });
    const reply = (words: string) => page.evaluate((words) => {
      const { doc } = (window as any).__app.session, now = new Date().toISOString(), id = crypto.randomUUID();
      const parent = [...doc.meta.entries()].find(([key, value]: [string, any]) => key.startsWith("workbench.record.") && !value.parentId)![1];
      doc.ydoc.transact(() => doc.meta.set(`workbench.record.${id}`, { id, revision: "r1", kind: "note", parentId: parent.id, title: "Reply", text: words, created: now, updated: now }), "co-writer");
    }, words);
    await reply("Which one?");
    await expect(row.locator(".note-reply")).toHaveCount(1);

    // Each question stays up until the test answers it.
    await electronApp.evaluate(({ ipcMain }) => {
      const g = globalThis as any;
      g.asked = [];
      ipcMain.removeHandler("shell:message-box");
      ipcMain.handle("shell:message-box", (_event, options) => new Promise((done) => {
        g.asked.push(options.detail);
        g.answer = (response: number) => done({ response, checkboxChecked: false });
      }));
    });
    const asked = () => electronApp.evaluate(() => (globalThis as any).asked as string[]);
    const answer = (button: number) => electronApp.evaluate((_electron, response) => (globalThis as any).answer(response), button);
    await row.hover();
    await row.getByRole("button", { name: "Delete", exact: true }).click();
    await expect.poll(asked).toEqual(["Move the crane\n\nIts reply goes too."]);
    await reply("The north one.");
    await answer(1);
    await expect.poll(asked).toHaveLength(2);
    expect((await asked())[1]).toBe("Move the crane\n\nIts replies changed while you were deciding. Its 2 replies go too.");
    expect(await records(page)).toHaveLength(3);
    await answer(0);
    await page.waitForTimeout(200);
    expect(await records(page)).toHaveLength(3);

    await row.hover();
    await row.getByRole("button", { name: "Delete", exact: true }).click();
    await expect.poll(asked).toHaveLength(3);
    expect((await asked())[2]).toBe("Move the crane\n\nIts 2 replies go too.");
    await answer(1);
    await expect.poll(() => records(page)).toEqual([]);
    expect(await asked()).toHaveLength(3);
  } finally { await close(run.electronApp, run.page); }
});

test("a half-written note survives switching panels and typing in the script, and Save writes it", async () => {
  const run = await launch();
  try {
    const { page } = run;
    await seed(page);
    await runCommand(page, "rewrite.open");
    await select(page, "z", 4, 9);
    await button(page, "New note").click();
    const words = panel(page).getByLabel("Note text");
    await words.fill("Which cr");
    await page.evaluate(() => { const a = (window as any).__app; a.togglePanel("reference", true); a.session.edit(() => a.session.doc.insertText("z", 0, "Slowly. ")); });
    await expect(panel(page)).toHaveCount(0);
    await runCommand(page, "rewrite.open");
    await expect(words).toHaveValue("Which cr");
    // A file save writes what is there and leaves the form open; carrying on edits the same note.
    await page.evaluate(() => (window as any).__app.flushPending());
    await expect(words).toHaveValue("Which cr");
    await expect(rows(page)).toHaveCount(0);
    const stored = () => page.evaluate(() => JSON.stringify((window as any).__app.session.doc.meta.toJSON()));
    expect(await stored()).toContain("Which cr");
    await words.fill("Which crane?");
    await button(page, "Save").click();
    await expect.poll(() => texts(page)).toEqual(["Which crane?"]);
    await expect(rows(page).locator(".note-quote")).toHaveText("crane");
    // Cancelling after such a save takes the note back out.
    await select(page, "a", 0, 5);
    await button(page, "New note").click();
    await words.fill("Never mind");
    await page.evaluate(() => (window as any).__app.flushPending());
    // Escape with words in the form only goes back to the script.
    expect(await stored()).toContain("Never mind");
    await words.fill("Never mind this");
    await words.press("Escape");
    await expect(words).toHaveValue("Never mind this");
    await button(page, "Cancel").click();
    await expect.poll(() => texts(page)).toEqual(["Which crane?"]);
    expect(await stored()).not.toContain("Never mind");
    // The passage goes away while the note is being written: the words stay and can be pinned elsewhere.
    await select(page, "a", 0, 5);
    await button(page, "New note").click();
    await words.fill("Kept words");
    await page.evaluate(() => { const s = (window as any).__app.session; s.edit(() => s.doc.deleteParagraph("a")); });
    await button(page, "Save").click();
    await expect(panel(page).getByRole("alert")).toContainText("The passage was deleted");
    await select(page, "d", 0, 2);
    await button(page, "Pin to selection").click();
    await button(page, "Save").click();
    await expect.poll(() => texts(page)).toEqual(["Kept words", "Which crane?"]);
  } finally { await close(run.electronApp, run.page); }
});

test("a script note that lost its passage is listed first and reattaches to the selection", async () => {
  const run = await launch();
  try {
    const { page } = run;
    await seed(page);
    await runCommand(page, "rewrite.open");
    await select(page, "a", 0, 5);
    await write(page, "Why gulls?");
    await select(page, "z", 0, 9);
    await write(page, "Too loud?");
    await page.evaluate(() => { const s = (window as any).__app.session; s.edit(() => s.doc.deleteParagraph("z")); });
    await expect.poll(() => texts(page)).toEqual(["Too loud?", "Why gulls?"]);
    const lost = rows(page).first();
    await expect(lost).toContainText("Its passage was deleted.");
    await select(page, "d", 3, 8);
    await lost.hover();
    await expect(lost.getByRole("button", { name: "Go to" })).toHaveCount(0);
    await lost.getByRole("button", { name: "Reattach" }).click();
    await expect.poll(() => texts(page)).toEqual(["Why gulls?", "Too loud?"]);
    await expect(rows(page).last().locator(".note-quote")).toHaveText("moved");
    const xml = await exportFdx(run, join(run.userData, "reattached.fdx"));
    expect(xml).toContain("Too loud?");
  } finally { await close(run.electronApp, run.page); }
});

test("bookmarks, cuts and alternatives go into the same list, and the panel says what a Final Draft file leaves out", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "cold-open-notes-")), "Pier.fdx");
  writeFileSync(path, '<FinalDraft DocumentType="Script" Template="No" Version="5"><Content>' +
    '<Paragraph Type="Scene Heading"><Text>INT. PIER - DAY</Text></Paragraph><Paragraph Type="Action"><Text>Gulls circle a stalled crane.</Text></Paragraph></Content>' +
    '<ScriptNotes><ScriptNote Range="16,21" Color="#0000ffff0000" WriterName="Mo" Custom="kept"><Paragraph><Text>Why gulls?</Text></Paragraph></ScriptNote></ScriptNotes></FinalDraft>');
  const run = await launch([path]);
  try {
    const { page } = run;
    await expect(page.locator(".editor-pm")).toContainText("Gulls circle");
    await runCommand(page, "rewrite.open");
    const imported = rows(page).filter({ hasText: "Why gulls?" });
    await expect(imported).toContainText("Mo");
    await expect(imported.locator(".note-quote")).toHaveText("Gulls");
    await expect(imported).toHaveCSS("border-left-color", "rgb(0, 255, 0)");
    await expect(panel(page).locator(".notes-format")).toHaveCount(0);
    // Reading and clicking through notes writes nothing: the exported note is the one that came in.
    const note = /<ScriptNote [\s\S]*?<\/ScriptNote>/;
    const first = await exportFdx(run, path.replace("Pier", "Pier copy"));
    expect(first.match(note)?.[0]).toContain('Range="16,21" Color="#0000ffff0000" WriterName="Mo" Custom="kept"');

    const id = await page.evaluate(() => (window as any).__app.session.doc.paragraphs()[1].id as string);
    await select(page, id, 0, 5);
    await runCommand(page, "rewrite.new.cut");
    await expect(button(page, "Cuts 1")).toHaveAttribute("aria-pressed", "true");
    await expect(rows(page)).toContainText("Gulls");
    await expect(page.locator(".editor-pm")).toBeFocused();
    await select(page, id, 8);
    await page.keyboard.press(`${KEY}+Shift+B`);
    await expect(panel(page).getByLabel("Title")).toBeFocused();
    await page.keyboard.type("Start here");
    await page.keyboard.press("Enter");
    await select(page, id, 8);
    await runCommand(page, "rewrite.new.alternative");
    await panel(page).getByLabel("Alternate wording").fill("Gulls wheel over the crane.");
    await button(page, "Save").click();
    await expect(panel(page).getByRole("group", { name: "Show" }).getByRole("button")).toHaveText(["All 4", "On the page 1", "General 0", "Cuts 1", "Bookmarks 1", "Alternates 1"]);
    await expect(panel(page).locator(".notes-format")).toHaveText("Final Draft files leave out 3 of these. Save as a Cold Open file to keep them.");
    const second = await exportFdx(run, path.replace("Pier", "Pier copy 2"));
    expect(second.match(note)?.[0]).toBe(first.match(note)?.[0]);
    expect(second).not.toContain("Start here");
  } finally { await close(run.electronApp, run.page); }
});

test("a read-only script lists its notes and lets the reader go to them, nothing more", async () => {
  const run = await launch();
  try {
    const { page } = run;
    await seed(page);
    await runCommand(page, "rewrite.open");
    await select(page, "z", 4, 9);
    await write(page, "Which crane?");
    await select(page, "a", 0);
    await page.evaluate(() => (window as any).__app.session.setReadOnly(true));
    await expect(button(page, "New note")).toBeDisabled();
    await rows(page).first().hover();
    await expect(rows(page).first().getByRole("button")).toHaveText(["Go to"]);
    await rows(page).first().getByRole("button", { name: "Go to" }).click();
    await expect.poll(() => page.evaluate(() => (window as any).__app.editor.getSelection().head)).toEqual({ paragraphId: "z", offset: 4 });
    for (const id of ["fdxNotes.new", "rewrite.new.bookmark", "rewrite.new.cut"]) await runCommand(page, id);
    await expect(panel(page).locator(".note-editor")).toHaveCount(0);
    expect(await records(page)).toEqual([]);
  } finally { await close(run.electronApp, run.page); }
});

test("typing in a long script doesn't touch the panel", async () => {
  const run = await launch();
  try {
    const { page } = run;
    await page.evaluate(() => {
      const app = (window as any).__app;
      app.session.edit(() => app.session.doc.load({ titlePage: [], paragraphs: Array.from({ length: 3000 }, (_, i) => ({ id: `p${i}`, type: "action", runs: [{ text: `The tide turns, count ${i}.` }] })) }));
      app.editor.setSelection({ paragraphId: "p5", offset: 0 }, { paragraphId: "p5", offset: 8 });
    });
    await runCommand(page, "rewrite.open");
    await write(page, "Which tide?");
    await select(page, "p5", 20);
    await expect(panel(page).locator("[aria-current]")).toHaveCount(1);
    await select(page, "p40", 3);
    await expect(panel(page).locator("[aria-current]")).toHaveCount(0);
    await page.evaluate(() => {
      (window as any).__touched = 0;
      new MutationObserver((list) => ((window as any).__touched += list.length)).observe(document.querySelector(".notes-panel")!, { subtree: true, childList: true, characterData: true, attributes: true });
    });
    await page.keyboard.type("slack water ", { delay: 30 });
    await page.waitForTimeout(700);
    expect(await page.evaluate(() => (window as any).__touched)).toBe(0);
  } finally { await close(run.electronApp, run.page); }
});

test("a half-written note whose passage is deleted is kept as a general note by a save", async () => {
  const run = await launch();
  try {
    const { page } = run;
    await seed(page);
    await runCommand(page, "rewrite.open");
    await select(page, "a", 0, 5);
    await button(page, "New note").click();
    await panel(page).getByLabel("Note text").fill("Too many birds?");
    await page.evaluate(() => {
      const app = (window as any).__app, paragraphs = app.session.doc.paragraphs().filter((p: any) => p.id !== "a");
      app.session.edit(() => app.session.doc.load({ titlePage: [], paragraphs }));
    });
    expect(await page.evaluate(() => (window as any).__app.flushPending())).toBe(true);
    expect((await records(page)).map((r: any) => [r.kind, r.text, r.anchor])).toEqual([["note", "Too many birds?", undefined]]);
    await expect(panel(page).getByRole("alert")).toContainText("saved as a general note");
    // The same words are not saved twice.
    await page.evaluate(() => (window as any).__app.flushPending());
    expect(await records(page)).toHaveLength(1);
    await button(page, "Cancel").click();
    expect(await records(page)).toHaveLength(0);
  } finally { await close(run.electronApp, run.page); }
});

test("typing after a note is saved or cancelled goes on after the passage, and never over it", async () => {
  const run = await launch();
  try {
    const { page } = run;
    await seed(page);
    await runCommand(page, "rewrite.open");
    const line = page.locator('.editor-p[data-id="a"]');
    await select(page, "a", 0, 29);
    await write(page, "Too many birds?");
    await expect(page.locator(".editor-pm")).toBeFocused();
    await page.keyboard.type(" Then");
    await expect(line).toContainText("Gulls circle a stalled crane. Then");
    await select(page, "a", 0, 34);
    await button(page, "New note").click();
    await page.keyboard.press("Escape");
    await expect(panel(page).locator(".note-editor")).toHaveCount(0);
    await page.keyboard.type(" quiet");
    await expect(line).toContainText("Gulls circle a stalled crane. Then quiet");
    // Editing goes on from the end of the note.
    await rows(page).first().hover();
    await button(page, "Edit").first().click();
    await page.keyboard.type(" Yes.");
    await page.keyboard.press(`${KEY}+Enter`);
    await expect.poll(() => texts(page)).toEqual(["Too many birds? Yes."]);
  } finally { await close(run.electronApp, run.page); }
});

test("a reply is edited and deleted in place", async () => {
  const run = await launch();
  try {
    const { page } = run;
    await seed(page);
    await runCommand(page, "rewrite.open");
    await write(page, "Cut the birds?", true);
    const reply = rows(page).locator(".note-reply");
    await rows(page).first().hover();
    await button(page, "Reply").click();
    await page.keyboard.type("Agred");
    await page.keyboard.press(`${KEY}+Enter`);
    await expect(rows(page).first()).toBeFocused();
    await reply.hover();
    await button(page, "Edit reply").click();
    await expect(rows(page).locator(".note-editor")).toHaveCount(1);
    await panel(page).getByLabel("Reply text").fill("Agreed");
    await page.keyboard.press(`${KEY}+Enter`);
    await expect(reply.locator(".note-text")).toHaveText("Agreed");
    expect((await records(page)).map((r: any) => [r.text, !!r.parentId])).toEqual([["Cut the birds?", false], ["Agreed", true]]);
    await reply.hover();
    await confirmNextPrompt(run.electronApp);
    await button(page, "Delete reply").click();
    await expect(reply).toHaveCount(0);
    expect((await records(page)).map((r: any) => r.text)).toEqual(["Cut the birds?"]);
  } finally { await close(run.electronApp, run.page); }
});
