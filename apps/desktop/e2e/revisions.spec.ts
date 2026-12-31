// Production revisions in the built app, window hidden: Revision Mode marks what is typed, revision sets,
// clearing marks, locked pages and A-pages, locked scene numbers, and revised pages in print preview.
import { expect, test, type Page } from "@playwright/test";

import { close, confirmNextPrompt, launch, runCommand } from "./helpers.ts";

const sentences = (count: number, word = "Sentence") => Array.from({ length: count }, (_, i) => `${word} ${i} is right here.`).join(" ");

function paragraphs(scenes: number) {
  const out: unknown[] = [];
  for (let scene = 1; scene <= scenes; scene++) {
    out.push({ id: `h${scene}`, type: "sceneHeading", sceneId: `s${scene}`, sceneNumber: String(scene), runs: [{ text: `INT. ROOM ${scene} - DAY` }] });
    out.push({ id: `a${scene}`, type: "action", runs: [{ text: sentences(6) }] });
    out.push({ id: `c${scene}`, type: "character", runs: [{ text: "ANNA" }] });
    out.push({ id: `d${scene}`, type: "dialogue", runs: [{ text: sentences(8) }] });
  }
  return out;
}

async function load(page: Page, scenes: number): Promise<void> {
  await page.evaluate((list) => {
    const app = (window as any).__app;
    app.session.doc.load({ titlePage: [], paragraphs: list });
    app.session.undo.clear();
  }, paragraphs(scenes));
}

const revisedRuns = (page: Page, id: string) => page.evaluate((paragraphId) => (window as any).__app.session.doc.paragraph(paragraphId).runs
  .filter((run: any) => run.fdx?.RevisionID && run.fdx.RevisionID !== "0").map((run: any) => [run.text, run.fdx.RevisionID]), id);

/** The text a paragraph shows as revised. A line's mark can cut it into more than one element. */
const tinted = (page: Page, id: string) => page.locator(`.editor-p[data-id="${id}"] .rev-text`).evaluateAll((spans) => spans.map((span) => span.textContent).join(""));

async function typeAt(page: Page, paragraphId: string, offset: number, text: string): Promise<void> {
  await page.evaluate(({ paragraphId, offset }) => {
    const editor = (window as any).__app.editor;
    editor.focus();
    editor.setSelection({ paragraphId, offset });
  }, { paragraphId, offset });
  await page.keyboard.type(text);
}

test("Revision Mode marks typed text in the current set, shows it, and undo takes text and mark together", async () => {
  const { electronApp, page } = await launch();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.waitForSelector(".editor-pm");
  await load(page, 4);

  await runCommand(page, "revisions.mode");
  await expect(page.locator(".revisions-status")).toContainText(/^Blue Rev\. \d\d\/\d\d\/\d\d$/);
  await typeAt(page, "a1", 0, "Quietly. ");
  expect(await revisedRuns(page, "a1")).toEqual([["Quietly. ", "1"]]);
  // The editor tints the revised text and, once the pages are laid out, draws the line's mark.
  await expect.poll(() => tinted(page, "a1")).toBe("Quietly. ");
  await expect(page.locator('.editor-p[data-id="a1"].rev-para .rev-text.rev-set-1').first()).toBeAttached();
  const mark = await page.locator('.editor-p[data-id="a1"] .rev-line').evaluate((node) => getComputedStyle(node, "::after").content);
  expect(mark).toBe('"*"');

  // Deleting text leaves a deletion mark on that paragraph.
  await page.evaluate(() => {
    const editor = (window as any).__app.editor;
    editor.setSelection({ paragraphId: "d2", offset: 0 }, { paragraphId: "d2", offset: 9 });
  });
  await page.keyboard.press("Backspace");
  await expect(page.locator('.editor-p[data-id="d2"] .rev-del')).toHaveCount(1);

  // Undo removes the deletion mark with the deletion, then the typing with its mark.
  await page.evaluate(() => (window as any).__app.session.undo.undo());
  await expect(page.locator('.editor-p[data-id="d2"] .rev-del')).toHaveCount(0);
  await page.evaluate(() => (window as any).__app.session.undo.undo());
  expect(await revisedRuns(page, "a1")).toEqual([]);
  await expect(page.locator(".rev-text")).toHaveCount(0);

  // Show Revision Marks hides and shows them.
  await typeAt(page, "a3", 0, "Later. ");
  await expect.poll(() => tinted(page, "a3")).toBe("Later. ");
  await expect(page.locator(".rev-line")).toHaveCount(1);
  await runCommand(page, "revisions.showMarks");
  await expect(page.locator(".rev-text")).toHaveCount(0);
  await expect(page.locator(".rev-line")).toHaveCount(0);
  await runCommand(page, "revisions.showMarks");
  await expect.poll(() => tinted(page, "a3")).toBe("Later. ");
  await expect(page.locator(".rev-line")).toHaveCount(1);

  // Revision Mode off: typing is not marked.
  await runCommand(page, "revisions.mode");
  await expect(page.locator(".revisions-status")).toHaveCount(0);
  await typeAt(page, "a4", 0, "Plain. ");
  expect(await revisedRuns(page, "a4")).toEqual([]);

  expect(errors).toEqual([]);
  await close(electronApp, page);
});

test("revision sets: a new set, switching sets, clearing one set's marks, and the FDX it writes", async () => {
  const { electronApp, page } = await launch();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.waitForSelector(".editor-pm");
  await load(page, 4);

  // New Revision Set… with no sets: Blue is suggested; create it, then Pink.
  await runCommand(page, "revisions.newSet");
  await expect(page.locator('.revisions-new input[name="name"]')).toHaveValue("Blue Rev.");
  await page.locator('.revisions-new input[name="date"]').fill("10/30/26");
  await page.getByRole("button", { name: "Create revision set" }).click();
  await expect(page.locator(".revisions-row")).toHaveCount(1);
  await page.getByRole("button", { name: "New revision set…" }).click();
  await expect(page.locator('.revisions-new input[name="name"]')).toHaveValue("Pink Rev.");
  await page.locator('.revisions-new input[name="date"]').fill("11/02/26");
  await page.getByRole("button", { name: "Create revision set" }).click();
  await expect(page.locator(".revisions-row")).toHaveCount(2);
  await expect(page.locator(".revisions-row.current")).toContainText("Pink Rev. 11/02/26");
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.locator(".revisions-status")).toHaveText("Pink Rev. 11/02/26");

  await typeAt(page, "a1", 0, "Pink text. ");
  await runCommand(page, "revisions.current");
  await page.getByRole("radio", { name: "Use Blue Rev." }).check();
  await page.getByRole("button", { name: "Done" }).click();
  await typeAt(page, "a2", 0, "Blue text. ");
  expect(await revisedRuns(page, "a1")).toEqual([["Pink text. ", "2"]]);
  expect(await revisedRuns(page, "a2")).toEqual([["Blue text. ", "1"]]);

  // The script as exported carries Final Draft's Revisions element.
  const revisions = await page.evaluate(() => {
    const fdx = (window as any).__app.session.script().fdx;
    const node = fdx.after.find((n: any) => n.name === "Revisions");
    return [Object.fromEntries(node.attrs).ActiveSet, Object.fromEntries(node.attrs).RevisionMode, node.children.map((c: any) => Object.fromEntries(c.attrs).Name)];
  });
  expect(revisions).toEqual(["1", "Yes", ["Blue Rev. (10/30/26)", "Pink Rev. (11/02/26)"]]);

  // Clear one set's marks, then all.
  await runCommand(page, "revisions.clear");
  await page.locator('.revisions-row[data-set="2"]').getByRole("button", { name: "Clear marks" }).click();
  expect(await revisedRuns(page, "a1")).toEqual([]);
  expect(await revisedRuns(page, "a2")).toEqual([["Blue text. ", "1"]]);
  await page.getByRole("button", { name: "Clear all marks" }).click();
  expect(await revisedRuns(page, "a2")).toEqual([]);
  await expect(page.getByRole("dialog")).toHaveCount(0);

  expect(errors).toEqual([]);
  await close(electronApp, page);
});

test("locked pages: added text makes A-pages in the editor and print preview; revised pages print with their header and marks", async () => {
  const { electronApp, page } = await launch();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.waitForSelector(".editor-pm");
  await load(page, 12);
  const numbers = () => page.locator(".editor-pagebreak-number").allTextContents();
  await expect.poll(async () => (await numbers()).length).toBeGreaterThan(2);
  const before = await numbers();

  await runCommand(page, "revisions.lockPages");
  await expect(page.locator(".revisions-status")).toHaveText("Pages locked");
  await runCommand(page, "revisions.mode");
  // A long passage on page 2 makes page 2A; page 3 stays page 3.
  await page.evaluate((text) => {
    const app = (window as any).__app;
    app.session.edit(() => app.session.doc.insertText("a5", 0, text));
  }, `${sentences(40, "Added")} `);
  await expect.poll(numbers).toContain("2A.");
  const after = await numbers();
  expect(after.filter((n) => !/A\.$/.test(n))).toEqual(before);

  // Print preview: the revised pages carry the set's name and date in the header and marks in the margin.
  await runCommand(page, "print.print");
  const page2a = page.locator('.print-page[data-page="2A"]');
  await expect(page2a.locator("text", { hasText: /^Blue Rev\. \d\d\/\d\d\/\d\d$/ })).toHaveCount(1);
  expect(await page.locator('.print-page[data-page="2"] text', { hasText: /^\*$/ }).count()).toBeGreaterThan(10);
  // Revised pages only.
  const all = await page.locator(".print-page").count();
  await page.locator(".print-toolbar .check input").check();
  await expect(page.locator(".print-count")).toHaveText(/^\d+ revised pages?$/);
  const revised = await page.locator(".print-page").count();
  expect(revised).toBeLessThan(all);
  expect(revised).toBeGreaterThan(0);
  await page.locator(".print-toolbar .check input").uncheck();
  await page.keyboard.press("Escape");

  // Unlocking renumbers the pages 1 to N.
  // It asks first, and Cancel leaves the locks: Undo would not bring them back.
  await runCommand(page, "revisions.unlockPages");
  expect(await numbers()).toContain("2A.");
  await confirmNextPrompt(electronApp);
  await runCommand(page, "revisions.unlockPages");
  await expect.poll(numbers).not.toContain("2A.");

  expect(errors).toEqual([]);
  await close(electronApp, page);
});

test("a page locked inside a paragraph keeps its first sentence when text is added above it", async () => {
  const { electronApp, page } = await launch();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.waitForSelector(".editor-pm");
  await page.evaluate((text) => {
    const app = (window as any).__app;
    app.session.doc.load({ titlePage: [], paragraphs: [
      { id: "h", type: "sceneHeading", runs: [{ text: "INT. HALL - NIGHT" }] },
      { id: "a", type: "action", runs: [{ text }] },
    ] });
    app.session.undo.clear();
  }, Array.from({ length: 300 }, (_, i) => `Sentence ${i + 1} is right here.`).join(" "));
  const numbers = () => page.locator(".editor-pagebreak-number").allTextContents();
  await expect.poll(numbers).toEqual(["2.", "3."]);
  /** The first script line printed on a page of the print preview. */
  const firstLine = async (number: string) => {
    await runCommand(page, "print.print");
    const line = await page.locator(`.print-page[data-page="${number}"] text`, { hasText: /^Sentence \d+ / }).first().textContent();
    await page.keyboard.press("Escape");
    return line?.split(" ").slice(0, 2).join(" ");
  };
  const page2 = await firstLine("2");
  expect(page2).toMatch(/^Sentence \d+$/);

  await runCommand(page, "revisions.lockPages");
  await page.evaluate(() => {
    const app = (window as any).__app;
    app.session.edit(() => app.session.doc.insertText("a", 0, "Inserted sentence. ".repeat(20)));
  });
  // The added text runs onto 1A; page 2 still starts with the sentence it started with.
  await expect.poll(numbers).toEqual(["1A.", "2.", "3."]);
  expect(await firstLine("2")).toBe(page2);

  expect(errors).toEqual([]);
  await close(electronApp, page);
});

test("Omit Scene leaves the act title in place, and Restore Omitted Scene brings the scene back whole", async () => {
  const { electronApp, page } = await launch();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.waitForSelector(".editor-pm");
  const original = [
    { id: "h1", type: "sceneHeading", sceneId: "s1", sceneNumber: "1", runs: [{ text: "INT. KITCHEN - DAY" }] },
    { id: "y1", type: "synopsis", runs: [{ text: "card text" }] },
    { id: "a1", type: "action", runs: [{ text: "Nell pours " }, { text: "check this", note: true }, { text: " coffee." }] },
    { id: "act", type: "section", depth: 1, runs: [{ text: "ACT TWO" }] },
    { id: "h2", type: "sceneHeading", sceneId: "s2", sceneNumber: "2", runs: [{ text: "EXT. YARD - DAY" }] },
    { id: "a2", type: "action", runs: [{ text: "The dog barks." }] },
  ];
  await page.evaluate((list) => {
    const app = (window as any).__app;
    app.session.doc.load({ titlePage: [], paragraphs: list });
    app.session.undo.clear();
  }, original);
  const outline = () => page.evaluate(() => (window as any).__app.session.doc.paragraphs()
    .map((p: any) => `${p.type} ${p.runs.map((r: any) => r.text).join("")}`));
  const before = await outline();

  await typeAt(page, "a1", 2, "");
  await runCommand(page, "revisions.omitScene");
  expect(await outline()).toEqual(["sceneHeading OMITTED", "section ACT TWO", "sceneHeading EXT. YARD - DAY", "action The dog barks."]);
  await expect(page.locator(".toast", { hasText: "Scene 1 is omitted." })).toHaveCount(1);
  // Gray in the scene list, and in neither the scene count nor the page count.
  await expect(page.locator(".navigator-row.structure-omitted")).toHaveText("1OMITTED");
  await expect(page.locator(".navigator-foot")).toContainText("1 scene · 1/8 pp");

  const omitted = await page.evaluate(() => {
    const app = (window as any).__app;
    // A writer's next command comes later than the undo manager's capture timeout.
    app.session.undo.stopCapturing();
    return app.session.doc.paragraphs()[0].id;
  });
  await typeAt(page, omitted, 0, "");
  await runCommand(page, "revisions.restoreScene");
  expect(await outline()).toEqual(before);
  expect(await page.evaluate(() => (window as any).__app.session.doc.paragraphs().slice(0, 3).map((p: any) => p.id))).toEqual(["h1", "y1", "a1"]);

  // Undo takes the restore back, then the omission.
  await page.evaluate(() => (window as any).__app.session.undo.undo());
  expect((await outline())[0]).toBe("sceneHeading OMITTED");
  await page.evaluate(() => (window as any).__app.session.undo.undo());
  expect(await outline()).toEqual(before);

  expect(errors).toEqual([]);
  await close(electronApp, page);
});

test("locked scene numbers: a deleted scene leaves OMITTED, a new scene gets an A-number", async () => {
  const { electronApp, page } = await launch();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.waitForSelector(".editor-pm");
  await load(page, 4);
  const headings = () => page.evaluate(() => (window as any).__app.session.script().paragraphs
    .filter((p: any) => p.type === "sceneHeading").map((p: any) => `${p.sceneNumber} ${p.runs.map((r: any) => r.text).join("")}`));

  await runCommand(page, "revisions.lockScenes");
  await page.evaluate(() => {
    const app = (window as any).__app;
    const doc = app.session.doc;
    // Cutting scene 2 from the navigator or index cards removes its paragraphs whole.
    app.session.edit(() => ["h2", "a2", "c2", "d2"].forEach((id) => doc.deleteParagraph(id)));
  });
  expect(await headings()).toEqual(["1 INT. ROOM 1 - DAY", "2 OMITTED", "3 INT. ROOM 3 - DAY", "4 INT. ROOM 4 - DAY"]);
  await expect(page.locator(".editor-p.editor-t-sceneHeading", { hasText: "OMITTED" })).toHaveAttribute("data-scene-number", "2");

  await page.evaluate(() => {
    const app = (window as any).__app;
    app.session.edit(() => app.session.doc.insertParagraph(app.session.doc.indexOf("h4"), { type: "sceneHeading", runs: [{ text: "INT. HALL - DAY" }] }));
  });
  expect(await headings()).toEqual(["1 INT. ROOM 1 - DAY", "2 OMITTED", "3 INT. ROOM 3 - DAY", "3A INT. HALL - DAY", "4 INT. ROOM 4 - DAY"]);

  // Remove Scene Numbers refuses while locked; unlocking lets Number Scenes renumber.
  await runCommand(page, "structure.removeSceneNumbers");
  await expect(page.locator(".toast", { hasText: "Scene numbers are locked. Unlock them first." })).toHaveCount(1);
  await runCommand(page, "revisions.lockScenes");
  await runCommand(page, "structure.numberScenes");
  expect((await headings()).map((h: string) => h.split(" ")[0])).toEqual(["1", "2", "3", "4", "5"]);

  expect(errors).toEqual([]);
  await close(electronApp, page);
});

test("locked scene numbers in the editor: a line passing through Scene Heading takes no number, and a heading retyped and back keeps its own", async () => {
  const { electronApp, page } = await launch();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.waitForSelector(".editor-pm");
  await load(page, 3);
  const headings = () => page.evaluate(() => (window as any).__app.session.doc.paragraphs()
    .filter((p: any) => p.type === "sceneHeading").map((p: any) => `${p.sceneNumber ?? "-"} ${p.runs.map((r: any) => r.text).join("")}`));
  await runCommand(page, "revisions.lockScenes");

  // Return at the end of an action line, make the new line a heading, change your mind.
  await typeAt(page, "d1", (await page.evaluate(() => (window as any).__app.session.doc.paragraph("d1").runs[0].text.length)), "");
  await page.keyboard.press("Enter");
  await page.evaluate(() => (window as any).__app.editor.setElementType("sceneHeading"));
  await expect.poll(headings).toEqual(["1 INT. ROOM 1 - DAY", "- ", "2 INT. ROOM 2 - DAY", "3 INT. ROOM 3 - DAY"]);
  await page.keyboard.press("Backspace");
  await expect.poll(headings).toEqual(["1 INT. ROOM 1 - DAY", "2 INT. ROOM 2 - DAY", "3 INT. ROOM 3 - DAY"]);

  // A heading made action leaves OMITTED; made a heading again, the placeholder goes.
  await typeAt(page, "h2", 3, "");
  await page.evaluate(() => (window as any).__app.editor.setElementType("action"));
  await expect.poll(headings).toEqual(["1 INT. ROOM 1 - DAY", "2 OMITTED", "3 INT. ROOM 3 - DAY"]);
  await page.evaluate(() => (window as any).__app.editor.setElementType("sceneHeading"));
  await expect.poll(headings).toEqual(["1 INT. ROOM 1 - DAY", "2 INT. ROOM 2 - DAY", "3 INT. ROOM 3 - DAY"]);

  expect(errors).toEqual([]);
  await close(electronApp, page);
});

test("locked scene numbers: Restore Omitted Scene turns a heading retyped as action back into that scene's heading", async () => {
  const { electronApp, page } = await launch();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.waitForSelector(".editor-pm");
  await load(page, 3);
  const headings = () => page.evaluate(() => (window as any).__app.session.doc.paragraphs()
    .filter((p: any) => p.type === "sceneHeading").map((p: any) => `${p.sceneNumber ?? "-"} ${p.runs.map((r: any) => r.text).join("")}`));
  await runCommand(page, "revisions.lockScenes");

  await typeAt(page, "h2", 3, "");
  await page.evaluate(() => (window as any).__app.editor.setElementType("action"));
  await expect.poll(headings).toEqual(["1 INT. ROOM 1 - DAY", "2 OMITTED", "3 INT. ROOM 3 - DAY"]);
  // A writer's next command comes later than the undo manager's capture timeout.
  await page.evaluate(() => (window as any).__app.session.undo.stopCapturing());

  await runCommand(page, "revisions.restoreScene");
  await expect.poll(headings).toEqual(["1 INT. ROOM 1 - DAY", "2 INT. ROOM 2 - DAY", "3 INT. ROOM 3 - DAY"]);
  await expect(page.locator('.editor-p[data-id="h2"].editor-t-sceneHeading')).toHaveAttribute("data-scene-number", "2");
  await expect(page.locator(".toast", { hasText: "Restored the omitted scene." })).toHaveCount(1);

  // One undo takes the restore back.
  await page.evaluate(() => (window as any).__app.session.undo.undo());
  await expect.poll(headings).toEqual(["1 INT. ROOM 1 - DAY", "2 OMITTED", "3 INT. ROOM 3 - DAY"]);
  expect(await page.evaluate(() => (window as any).__app.session.doc.paragraph("h2").type)).toBe("action");

  // With Revision Mode on, taking the OMITTED line away is not a deletion the reader needs marked.
  await runCommand(page, "revisions.mode");
  await typeAt(page, "h2", 3, "");
  await runCommand(page, "revisions.restoreScene");
  await expect.poll(headings).toEqual(["1 INT. ROOM 1 - DAY", "2 INT. ROOM 2 - DAY", "3 INT. ROOM 3 - DAY"]);
  await expect(page.locator(".editor-pm .rev-del")).toHaveCount(0);
  await runCommand(page, "revisions.mode");

  // A heading retyped as a parenthetical comes back without the parentheses the retype gave it.
  await page.evaluate(() => (window as any).__app.editor.setElementType("parenthetical"));
  await expect.poll(headings).toEqual(["1 INT. ROOM 1 - DAY", "2 OMITTED", "3 INT. ROOM 3 - DAY"]);
  expect(await page.evaluate(() => (window as any).__app.session.doc.paragraph("h2").runs.map((r: any) => r.text).join(""))).toBe("(INT. ROOM 2 - DAY)");
  // A paste over the line can clear the number it kept: the scene still comes back as 2, not as a new 2A.
  await page.evaluate(() => { const app = (window as any).__app; app.session.edit(() => app.session.doc.setField("h2", "sceneNumber", undefined)); app.session.undo.stopCapturing(); });
  await runCommand(page, "revisions.restoreScene");
  await expect.poll(headings).toEqual(["1 INT. ROOM 1 - DAY", "2 INT. ROOM 2 - DAY", "3 INT. ROOM 3 - DAY"]);
  // One undo takes back the type, the parentheses and the number together.
  await page.evaluate(() => (window as any).__app.session.undo.undo());
  await expect.poll(headings).toEqual(["1 INT. ROOM 1 - DAY", "2 OMITTED", "3 INT. ROOM 3 - DAY"]);
  expect(await page.evaluate(() => { const p = (window as any).__app.session.doc.paragraph("h2"); return [p.type, p.sceneNumber ?? null, p.runs.map((r: any) => r.text).join("")]; }))
    .toEqual(["parenthetical", null, "(INT. ROOM 2 - DAY)"]);

  expect(errors).toEqual([]);
  await close(electronApp, page);
});

test("Revision Mode follows the open document: a document opened in its place is tracked, and its own state shows", async () => {
  const { electronApp, page } = await launch();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.waitForSelector(".editor-pm");
  await load(page, 2);
  await runCommand(page, "revisions.mode");
  await expect(page.locator(".revisions-status")).toHaveCount(1);

  // Open another script into the window: it has no revision state of its own, so nothing is tracked.
  await page.evaluate((list) => {
    const app = (window as any).__app;
    const next = app.session.constructor.untitled();
    next.doc.load({ titlePage: [], paragraphs: list });
    next.undo.clear();
    app.setSession(next);
  }, paragraphs(2));
  await expect(page.locator(".revisions-status")).toHaveCount(0);
  await typeAt(page, "a1", 0, "Plain. ");
  expect(await revisedRuns(page, "a1")).toEqual([]);
  // Revision Mode on in the new document marks its typing.
  await runCommand(page, "revisions.mode");
  await typeAt(page, "a2", 0, "Marked. ");
  expect(await revisedRuns(page, "a2")).toEqual([["Marked. ", "1"]]);
  await expect.poll(() => tinted(page, "a2")).toBe("Marked. ");

  expect(errors).toEqual([]);
  await close(electronApp, page);
});

test("the first Show Revision Marks toggle after opening a marked draft clears the margin too", async () => {
  const { electronApp, page } = await launch();
  try {
    await page.waitForSelector(".editor-pm");
    await runCommand(page, "revisions.mode");
    await page.evaluate(() => {
      const app = (window as any).__app;
      const next = app.session.constructor.untitled();
      next.doc.load({ titlePage: [], paragraphs: [
        { id: "a", type: "action", runs: [{ text: "Rain falls.", fdx: { RevisionID: "1" } }] },
      ] });
      next.doc.meta.set("revisions", structuredClone(app.session.doc.meta.get("revisions")));
      app.setSession(next);
    });
    const stars = page.locator(".editor-pm .rev-line"), colors = page.locator(".editor-pm .rev-text");
    await expect(stars).toHaveCount(1);
    await expect.poll(() => tinted(page, "a")).toBe("Rain falls.");
    await runCommand(page, "revisions.showMarks");
    await expect(colors).toHaveCount(0);
    await expect(stars).toHaveCount(0);
    await runCommand(page, "revisions.showMarks");
    await expect(stars).toHaveCount(1);
    await expect.poll(() => tinted(page, "a")).toBe("Rain falls.");
  } finally {
    await close(electronApp, page);
  }
});

test("a read-only script cannot change Revision Mode, revision sets or locks", async () => {
  const { electronApp, page } = await launch();
  await page.waitForSelector(".editor-pm");
  await load(page, 2);
  const enabled = () => page.evaluate(() => {
    const app = (window as any).__app;
    return ["revisions.mode", "revisions.current", "revisions.newSet", "revisions.lockPages", "revisions.lockScenes", "revisions.omitScene"]
      .filter((id) => { const command = app.commands.find((c: any) => c.id === id); return !command.enabled || command.enabled(app); });
  });
  expect(await enabled()).toHaveLength(6);
  await page.evaluate(() => (window as any).__app.session.setReadOnly(true));
  expect(await enabled()).toEqual([]);
  await runCommand(page, "revisions.mode");
  await page.waitForTimeout(200);
  await expect(page.locator(".revisions-status")).toHaveCount(0);
  // With Revision Mode already on, clicking the status button opens Revisions for read-only inspection with editing disabled.
  await page.evaluate(() => (window as any).__app.session.setReadOnly(false));
  await runCommand(page, "revisions.mode");
  await expect(page.locator(".revisions-status")).toHaveCount(1);
  await page.evaluate(() => (window as any).__app.session.setReadOnly(true));
  await page.locator(".revisions-status").click();
  const dialog = page.getByRole("dialog", { name: "Revisions" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "New revision set…" })).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "Clear all marks" })).toBeDisabled();
  await dialog.getByRole("button", { name: "Done" }).click();
  await close(electronApp, page);
});

test("a number a merge duplicated is renumbered, and the writer can open the notice", async () => {
  const { electronApp, page } = await launch();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.waitForSelector(".editor-pm");
  await load(page, 3);
  const numbers = () => page.evaluate(() => (window as any).__app.session.doc.paragraphs()
    .filter((p: any) => p.type === "sceneHeading").map((p: any) => p.sceneNumber));
  await runCommand(page, "revisions.lockScenes");

  await page.evaluate(() => {
    const app = (window as any).__app;
    const doc = app.session.doc;
    // This window adds a scene between 2 and 3 while numbers are locked: 2A.
    app.session.edit(() => doc.insertParagraph(doc.indexOf("h3"), { type: "sceneHeading", sceneNumber: "2A", runs: [{ text: "INT. HALL - DAY" }] }));
    // A co-writer's scene, arriving later in a remote update, took 2A in the same gap.
    doc.ydoc.transact(() => doc.insertParagraph(doc.indexOf("h3"), { type: "sceneHeading", sceneNumber: "2A", runs: [{ text: "INT. GARAGE - DAY" }] }), "net");
  });

  await expect.poll(numbers).toEqual(["1", "2", "2A", "2B", "3"]);
  await expect(page.locator(".recovery-health", { hasText: "Scene numbers adjusted" })).toHaveCount(1);
  await page.locator(".recovery-health", { hasText: "Scene numbers adjusted" }).click();
  await expect(page.locator(".roadmap-dialog")).toContainText("2A → 2B");
  await page.getByRole("button", { name: "Dismiss notice" }).click();
  await expect(page.locator(".recovery-health", { hasText: "Scene numbers adjusted" })).toHaveCount(0);
  expect(await numbers()).toEqual(["1", "2", "2A", "2B", "3"]);

  expect(errors).toEqual([]);
  await close(electronApp, page);
});

test("locked scene numbers: deleting, cutting, typing or pasting over whole scenes keeps every number with its scene", async () => {
  const { electronApp, page } = await launch();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.waitForSelector(".editor-pm");
  const outline = () => page.evaluate(() => (window as any).__app.session.doc.paragraphs()
    .map((p: any) => `${p.type === "sceneHeading" ? `${p.sceneNumber ?? "-"}/${p.sceneId} ` : ""}${p.runs.map((r: any) => r.text).join("").slice(0, 18)}`));
  const select = (from: [string, number], to: [string, number]) => page.evaluate(([from, to]) => {
    const { editor, session } = (window as any).__app;
    session.undo.stopCapturing();
    editor.focus();
    editor.setSelection({ paragraphId: from[0], offset: from[1] }, { paragraphId: to[0], offset: to[1] });
  }, [from, to] as const);
  const clipboard = (type: "cut" | "paste", text = "") => page.evaluate(([type, text]) => {
    const data = new DataTransfer();
    if (text) data.setData("text/plain", text);
    document.querySelector(".editor-pm")!.dispatchEvent(new ClipboardEvent(type!, { clipboardData: data, bubbles: true, cancelable: true }));
  }, [type, text]);
  const undo = () => page.evaluate(() => (window as any).__app.session.undo.undo());
  const scene = (n: number) => [`${n}/s${n} INT. ROOM ${n} - DAY`, "Sentence 0 is righ", "ANNA", "Sentence 0 is righ"];

  // Scene 2 from the start of its heading to the start of scene 3's.
  for (const locked of [true, false]) {
    await load(page, 3);
    if ((await page.evaluate(() => !!(window as any).__app.commands.find((c: any) => c.id === "revisions.lockScenes").checked((window as any).__app))) !== locked) await runCommand(page, "revisions.lockScenes");
    const before = await outline(), gone = locked ? ["2/s2 OMITTED"] : [];
    const ways: [string, () => Promise<void>, string[]][] = [
      ["Delete", () => page.keyboard.press("Backspace"), scene(3)],
      ["Cut", () => clipboard("cut"), scene(3)],
      ["type over", () => page.keyboard.type("X"), ["3/s3 XINT. ROOM 3 - DAY", ...scene(3).slice(1)]],
      ["paste over", () => clipboard("paste", "X"), ["3/s3 XINT. ROOM 3 - DAY", ...scene(3).slice(1)]],
    ];
    for (const [name, act, third] of ways) {
      await select(["h2", 0], ["h3", 0]);
      await act();
      expect(await outline(), `${name}, ${locked ? "locked" : "unlocked"}`).toEqual([...scene(1), ...gone, ...third]);
      await undo();
      expect(await outline(), `${name}, undone`).toEqual(before);
    }
  }

  // Select Current Scene. The emptied heading keeps its number for a new title; without it, OMITTED holds the number.
  for (const revising of [false, true]) {
    await load(page, 3);
    await runCommand(page, "revisions.lockScenes");
    if (revising) await runCommand(page, "revisions.mode");
    const before = await outline();
    for (const [name, act, next] of [["Delete twice", () => page.keyboard.press("Backspace"), "Backspace"], ["Cut, then Forward Delete", () => clipboard("cut"), "Delete"]] as const) {
      await select(["a2", 3], ["a2", 3]);
      await runCommand(page, "writing.selectScene");
      await act();
      expect(await outline(), name).toEqual([...scene(1), "2/s2 ", ...scene(3)]);
      await page.evaluate(() => (window as any).__app.session.undo.stopCapturing());
      await page.keyboard.press(next);
      expect(await outline(), name).toEqual([...scene(1), "2/s2 OMITTED", ...scene(3)]);
      await undo();
      expect(await outline(), `${name}, undone once`).toEqual([...scene(1), "2/s2 ", ...scene(3)]);
      await undo();
      expect(await outline(), `${name}, undone twice`).toEqual(before);
    }
    if (!revising) await runCommand(page, "revisions.lockScenes");
  }

  expect(errors).toEqual([]);
  await close(electronApp, page);
});

test("a production message gives way to the next one about the same thing", async () => {
  const { electronApp, page } = await launch();
  await page.waitForSelector(".editor-pm");
  await load(page, 2);
  await typeAt(page, "a1", 3, "");
  const says = async (command: string, ...messages: RegExp[]) => {
    await runCommand(page, command);
    await expect(page.locator(".toast-message"), command).toHaveText(messages);
  };
  await says("revisions.mode", /^Revision Mode is on/);
  await says("revisions.mode");
  await says("revisions.omitScene", /is omitted/);
  await says("revisions.restoreScene", /^Restored/);
  await says("revisions.lockPages", /^Restored/, /^Locked/);
  await confirmNextPrompt(electronApp);
  await says("revisions.unlockPages", /^Restored/, /^Unlocked/);
  await close(electronApp, page);
});

test("Omit Scene leaves the caret on the OMITTED heading, ready for Restore Omitted Scene", async () => {
  const { electronApp, page } = await launch();
  await page.waitForSelector(".editor-pm");
  await load(page, 3);
  await typeAt(page, "a2", 3, "");
  await runCommand(page, "revisions.omitScene");
  const enabled = (id: string) => page.evaluate((id) => { const app = (window as any).__app; return app.commands.find((c: any) => c.id === id).enabled(app); }, id);
  expect(await page.evaluate(() => { const app = (window as any).__app; return app.session.doc.paragraph(app.editor.currentParagraphId()).runs[0].text; })).toBe("OMITTED");
  expect([await enabled("revisions.omitScene"), await enabled("revisions.restoreScene")]).toEqual([false, true]);
  await runCommand(page, "revisions.restoreScene");
  expect(await page.evaluate(() => (window as any).__app.session.doc.paragraphs().map((p: any) => p.id))).toEqual((paragraphs(3) as { id: string }[]).map((p) => p.id));
  await close(electronApp, page);
});

test("the new revision set form has one way to confirm and a Cancel", async () => {
  const { electronApp, page } = await launch();
  try {
    await runCommand(page, "revisions.newSet");
    const dialog = page.getByRole("dialog", { name: "Revisions" });
    await expect(dialog.locator(".button.primary")).toHaveText(["Create revision set"]);
    await expect(dialog.getByRole("button", { name: "Done" })).toHaveCount(0);
    await dialog.getByRole("button", { name: "Create revision set" }).click();
    await expect(dialog.getByRole("button", { name: "Done" })).toBeFocused();
    // With a set to go back to, Cancel closes only the form.
    await dialog.getByRole("button", { name: "New revision set…" }).click();
    await expect(dialog.locator(".button.primary")).toHaveText(["Create revision set"]);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog.locator(".revisions-row")).toHaveCount(1);
    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(dialog).toHaveCount(0);
  } finally { await close(electronApp, page); }
});

test("typing in a long heading keeps its scene number and revision mark clear of the words", async () => {
  const { electronApp, page } = await launch();
  try {
    await page.waitForSelector(".editor-pm");
    await page.evaluate(() => {
      const app = (window as any).__app;
      app.session.edit(() => app.session.doc.load({ titlePage: [], paragraphs: [{ id: "h1", type: "sceneHeading", sceneId: "h1", sceneNumber: "12", runs: [{ text: "INT. ".padEnd(59, "X"), fdx: { RevisionID: "1" } }] }] }));
    });
    await runCommand(page, "revisions.newSet");
    await page.getByRole("button", { name: "Create revision set" }).click();
    await page.getByRole("button", { name: "Done" }).click();
    /** Gaps after the text and after the number, in characters. */
    const gaps = () => page.locator('.editor-p[data-id="h1"]').evaluate((node) => {
      const range = document.createRange(), mark = node.querySelector(".rev-line");
      range.selectNodeContents(node);
      const box = node.getBoundingClientRect(), character = range.getBoundingClientRect().width / node.textContent!.length;
      const number = getComputedStyle(node, "::after"), end = box.left + parseFloat(number.left);
      return [(end - parseFloat(number.width) - range.getBoundingClientRect().right) / character, mark ? (box.left + parseFloat(getComputedStyle(mark, "::after").left) - end) / character : 0];
    });
    await expect.poll(async () => (await gaps()).every((gap) => gap > 0.9)).toBe(true);
    await page.evaluate(() => { const { editor } = (window as any).__app; editor.setSelection({ paragraphId: "h1", offset: 59 }); editor.focus(); });
    await page.keyboard.type("X");
    // Before the pages are laid out again it may be a character nearer, but never back over the words.
    expect((await gaps())[0]).toBeGreaterThan(-0.1);
    await expect.poll(async () => (await gaps()).every((gap) => gap > 0.9)).toBe(true);
  } finally { await close(electronApp, page); }
});
