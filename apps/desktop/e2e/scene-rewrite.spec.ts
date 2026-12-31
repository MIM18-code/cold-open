import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../src/renderer/core/app.ts";
import { decodeNative } from "../src/renderer/core/fileformat.ts";
import { close, launch, runCommand } from "./helpers.ts";

declare global {
  interface Window { __app: App }
}

let electronApp: ElectronApplication, source: Page, userData: string;

test.beforeEach(async () => {
  ({ electronApp, page: source, userData } = await launch());
  await source.evaluate(() => {
    const a = window.__app;
    a.session.edit(() => a.session.doc.load({ titlePage: [], paragraphs: [
      { id: "depot", type: "sceneHeading", sceneId: "stop", sceneNumber: "8A", runs: [{ text: "INT. BUS DEPOT - NIGHT" }] },
      { id: "bus", type: "action", runs: [{ text: "The midnight bus idles." }] },
      { id: "cue", type: "character", runs: [{ text: "RUTH" }] },
      { id: "ticket", type: "dialogue", runs: [{ text: "You have a ticket?" }] },
      { id: "map", type: "action", runs: [{ text: "She folds the map." }] },
      { id: "dock", type: "sceneHeading", sceneId: "water", runs: [{ text: "EXT. DOCK - DAY" }] },
      { id: "gull", type: "action", runs: [{ text: "A gull circles." }] },
    ] }));
    a.session.undo.clear();
    a.editor!.setSelection({ paragraphId: "bus", offset: 5 });
  });
});
test.afterEach(async () => close(electronApp, source));

async function popOut(fromNavigator = false) {
  const next = electronApp.waitForEvent("window");
  if (fromNavigator) {
    await source.getByRole("button", { name: "Scene actions" }).click();
    await source.getByRole("menuitem", { name: /^Rewrite Scene/ }).click();
  }
  else await runCommand(source, "scenes.rewrite");
  const rewrite = await next;
  await expect(rewrite.locator(".editor-pm")).toBeFocused();
  await expect(rewrite.getByRole("combobox", { name: "Element", exact: true })).toHaveValue("action");
  return rewrite;
}

const rows = (page: Page) => page.evaluate(() => window.__app.session.script().paragraphs);
const review = (page: Page) => page.getByRole("button", { name: "Review rewrite…" });

async function saveTo(page: Page, file: string) {
  await electronApp.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath });
  }, file);
  await runCommand(page, "file.saveAs");
}

test("the separate blank page uses the script's names and formatting, then replaces just that scene in one Undo", async () => {
  const before = await rows(source);
  const rewrite = await popOut(true);
  await expect(review(rewrite)).toBeDisabled();
  await expect(rewrite.locator(".navigator")).toHaveCount(0);
  expect(await rows(rewrite)).toMatchObject([
    { type: "sceneHeading", sceneNumber: "8A", runs: [{ text: "INT. BUS DEPOT - NIGHT" }] },
    { type: "action", runs: [] },
  ]);
  const note = rewrite.getByText("The original stays in your script until you replace it.");
  await expect(note).toBeVisible();
  await rewrite.keyboard.type("The bus pulls away.");
  await expect(note).toHaveCount(0);
  await rewrite.keyboard.press("Enter");
  await rewrite.keyboard.press("Tab");
  await rewrite.keyboard.type("RU");
  await expect(rewrite.getByRole("option", { name: "RUTH" })).toBeVisible();
  await rewrite.keyboard.press("Enter");
  await rewrite.keyboard.press("Enter");
  await rewrite.keyboard.type("Too late.");
  expect(await rows(source)).toEqual(before);
  await review(rewrite).click();
  await rewrite.getByRole("button", { name: "Replace scene" }).click();
  await expect.poll(() => rewrite.isClosed()).toBe(true);
  expect(await rows(source)).toMatchObject([
    before[0], { type: "action", runs: [{ text: "The bus pulls away." }] },
    { type: "character", runs: [{ text: "RUTH" }] }, { type: "dialogue", runs: [{ text: "Too late." }] },
    ...before.slice(5),
  ]);
  const updated = source.locator(".toast", { hasText: "Scene updated." });
  await expect(updated).toBeVisible();
  await runCommand(source, "editor.undo");
  expect(await rows(source)).toEqual(before);
  await expect(updated).toHaveCount(0);
});

test("the review can keep an original speech and the rest of the scene, even after an edit elsewhere", async () => {
  const before = await rows(source);
  const rewrite = await popOut();
  await rewrite.keyboard.type("Ruth tears the stub in half.");
  await source.evaluate(() => {
    const s = window.__app.session;
    s.edit(() => s.doc.insertText("gull", 0, "A wave breaks. "));
  });
  const edited = await rows(source);
  await review(rewrite).click();
  await rewrite.getByRole("radio", { name: "Opening only" }).check();
  const keep = rewrite.getByRole("combobox", { name: "Keep the original from" });
  await expect(keep.locator("option")).toHaveCount(2);
  await keep.selectOption("cue");
  await expect(rewrite.getByRole("dialog")).toContainText("You have a ticket?");
  await rewrite.getByRole("button", { name: "Replace opening" }).click();
  await expect.poll(() => rewrite.isClosed()).toBe(true);
  const result = await rows(source);
  expect(result).toMatchObject([before[0], { runs: [{ text: "Ruth tears the stub in half." }] }, ...edited.slice(2)]);
  expect(await source.evaluate(() => window.__app.editor!.getSelection()?.head))
    .toEqual({ paragraphId: result[1]!.id, offset: "Ruth tears the stub in half.".length });
  await runCommand(source, "editor.undo");
  expect(await rows(source)).toEqual(edited);
});

test("a change in the source scene blocks replacement, leaving both versions available", async () => {
  const rewrite = await popOut();
  await rewrite.keyboard.type("Doors slam.");
  await review(rewrite).click();
  await source.evaluate(() => {
    const s = window.__app.session;
    s.edit(() => s.doc.insertText("bus", 0, "Smoke. "));
  });
  const changed = await rows(source);
  await rewrite.getByRole("button", { name: "Replace scene" }).click();
  await expect(rewrite.getByRole("alert")).toContainText("original scene changed");
  expect(await rows(source)).toEqual(changed);
  await rewrite.getByRole("button", { name: "Keep writing" }).click();
  await expect(rewrite.locator(".editor-pm")).toContainText("Doors slam.");
  await rewrite.getByRole("button", { name: "Close", exact: true }).click();
  await expect.poll(() => rewrite.isClosed()).toBe(true);
  expect(await rows(source)).toEqual(changed);
});

test("a changed source scene can be replaced once the rewrite window has shown it, as one Undo", async () => {
  const rewrite = await popOut();
  await rewrite.keyboard.type("Doors slam.");
  await review(rewrite).click();
  await rewrite.getByRole("radio", { name: "Opening only" }).check();
  await rewrite.getByRole("combobox", { name: "Keep the original from" }).selectOption("map");
  const edit = (id: string, text: string) => source.evaluate(([id, text]) => {
    const s = window.__app.session;
    s.undo.stopCapturing();
    s.edit(() => text ? s.doc.insertText(id!, 0, text) : s.doc.deleteParagraph(id!));
    s.undo.stopCapturing();
  }, [id, text]);
  await edit("depot", "OLD ");
  await edit("bus", "Smoke. ");
  // The line the original was to go on from is gone too, so the writer has to say where it goes on now.
  await edit("map", "");
  let changed = await rows(source);
  const dialog = rewrite.getByRole("dialog"), now = dialog.getByRole("region", { name: "The original scene now" });
  await dialog.getByRole("button", { name: "Replace opening" }).click();
  await expect(dialog.getByRole("alert")).toContainText("original scene changed");
  await expect(now).toContainText("Smoke. The midnight bus idles.");
  await expect(now.locator(".differs")).toHaveCount(2);
  await expect(dialog.getByRole("button", { name: "Replace the updated opening" })).toBeDisabled();
  await dialog.getByRole("radio", { name: "Whole scene" }).check();
  // Going back to the page and changing the scene once more: refused again, and shown again.
  await dialog.getByRole("button", { name: "Keep writing" }).click();
  await edit("bus", "Rain. ");
  changed = await rows(source);
  await review(rewrite).click();
  await dialog.getByRole("button", { name: "Replace the updated scene" }).click();
  await expect(now).toContainText("Rain. Smoke. The midnight bus idles.");
  expect(await rows(source)).toEqual(changed);
  await dialog.getByRole("button", { name: "Replace the updated scene" }).click();
  await expect.poll(() => rewrite.isClosed()).toBe(true);
  // The heading was only changed in the script, so it stays.
  expect((await rows(source)).map(p => p.runs[0]?.text)).toEqual(["OLD INT. BUS DEPOT - NIGHT", "Doors slam.", "EXT. DOCK - DAY", "A gull circles."]);
  await runCommand(source, "editor.undo");
  expect(await rows(source)).toEqual(changed);
});

test("a unique matching final line suggests where to pick up, and the author can override it", async () => {
  const rewrite = await popOut();
  await rewrite.keyboard.type("Rain lashes the glass.");
  await rewrite.keyboard.press("Enter");
  await rewrite.keyboard.type("The midnight bus idles.");
  await review(rewrite).click();
  await expect(rewrite.getByRole("radio", { name: "Opening only" })).toBeChecked();
  await expect(rewrite.getByRole("combobox", { name: "Keep the original from" })).toHaveValue("cue");
  await rewrite.getByRole("radio", { name: "Whole scene" }).check();
  await rewrite.getByRole("button", { name: "Replace scene" }).click();
  await expect.poll(() => rewrite.isClosed()).toBe(true);
  expect((await rows(source)).map(p => p.runs[0]?.text)).toEqual([
    "INT. BUS DEPOT - NIGHT", "Rain lashes the glass.", "The midnight bus idles.", "EXT. DOCK - DAY", "A gull circles.",
  ]);
});

test("a rewrite saves separately and Draft History keeps the prior script after applying", async () => {
  const original = join(userData, "Night bus.screenplay"), copy = join(userData, "New opening.screenplay");
  await saveTo(source, original);
  const onDisk = readFileSync(original);
  const rewrite = await popOut();
  await rewrite.keyboard.type("A brake light flickers.");
  const alternateCase = join(userData, "night bus.screenplay");
  await electronApp.evaluate(() => {
    const g = globalThis as any;
    g.e2eMessageBox = (options: any) => ((g.refused = options.message), options.cancelId);
  });
  await saveTo(rewrite, existsSync(alternateCase) ? alternateCase : original);
  expect(await electronApp.evaluate(() => { const g = globalThis as any; delete g.e2eMessageBox; return g.refused; })).toMatch(/choose a different file for this scene/i);
  expect(readFileSync(original)).toEqual(onDisk);
  await saveTo(rewrite, copy);
  expect(decodeNative(readFileSync(copy)).doc.paragraphs().map(p => p.runs[0]?.text))
    .toEqual(["INT. BUS DEPOT - NIGHT", "A brake light flickers."]);
  expect(await rows(source)).toHaveLength(7);
  await review(rewrite).click();
  await rewrite.getByRole("button", { name: "Replace scene" }).click();
  await expect.poll(() => rewrite.isClosed()).toBe(true);
  const previous = await source.evaluate(async () => {
    const id = window.__app.session.historyId;
    const entries = await window.desktop!.invoke<{ id: string; label: string }[]>("history:list", id);
    const entry = entries.find(e => e.label === "Before scene rewrite")!;
    return Array.from(await window.desktop!.invoke<Uint8Array>("history:read", id, entry.id));
  });
  expect(decodeNative(Uint8Array.from(previous)).doc.paragraphs()).toEqual(decodeNative(onDisk).doc.paragraphs());
  await runCommand(source, "file.save");
  expect(decodeNative(readFileSync(original)).doc.paragraphs().map(p => p.runs[0]?.text))
    .toEqual(["INT. BUS DEPOT - NIGHT", "A brake light flickers.", "EXT. DOCK - DAY", "A gull circles."]);
});

test("canceling Close keeps the draft, even if the script window then closes", async () => {
  const rewrite = await popOut();
  await rewrite.keyboard.type("His ticket is gone.");
  await electronApp.evaluate(() => {
    const g = globalThis as { e2eMessageBox?: () => number; asked?: boolean };
    g.e2eMessageBox = () => { g.asked = true; delete g.e2eMessageBox; return 2; };
  });
  await rewrite.getByRole("button", { name: "Close", exact: true }).click();
  await expect.poll(() => electronApp.evaluate(() => (globalThis as { asked?: boolean }).asked)).toBe(true);
  await expect(rewrite.locator(".editor-pm")).toContainText("His ticket is gone.");
  await (await electronApp.browserWindow(source)).evaluate(w => w.close());
  await expect.poll(() => source.isClosed()).toBe(true);
  await review(rewrite).click();
  await rewrite.getByRole("button", { name: "Replace scene" }).click();
  await expect(rewrite.getByRole("alert")).toContainText("original window closed");
  await rewrite.getByRole("button", { name: "Keep writing" }).click();
  const copy = join(userData, "Recovered scene.screenplay");
  await saveTo(rewrite, copy);
  expect(decodeNative(readFileSync(copy)).doc.paragraphs()[1]!.runs[0]?.text).toBe("His ticket is gone.");
});
