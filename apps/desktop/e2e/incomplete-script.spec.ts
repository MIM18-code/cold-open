// A script with part of a co-writer's change missing: it can always be saved and recovered, and autosave waits only while
// the rest can still come.
import { expect, test, type Page } from "@playwright/test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScreenplayDoc } from "@screenplay/engine";

import { encodeNative } from "../src/renderer/core/fileformat.ts";
import { launch, quit, runCommand } from "./helpers.ts";

/** A script, and two steps of a co-writer's writing of which the second needs the first. */
function script() {
  const doc = new ScreenplayDoc(), steps: number[][] = [];
  doc.load({ titlePage: [], paragraphs: [{ id: "h", sceneId: "s1", type: "sceneHeading", runs: [{ text: "INT. BUS - NIGHT" }] }, { id: "a", type: "action", runs: [{ text: "Rain." }] }] });
  const other = ScreenplayDoc.fromUpdate(doc.encodeState());
  other.ydoc.on("update", (update: Uint8Array) => void steps.push([...update]));
  for (const text of ["A gull lands. ", "It looks around. "]) other.insertText("a", steps.length ? 14 : 0, text);
  return { doc, steps: steps as [number[], number[]] };
}
const apply = (page: Page, step: number[]) => page.evaluate((step) => { (window as any).__app.session.doc.applyUpdate(new Uint8Array(step)); }, step);
const type = (page: Page, text: string) => page.evaluate((text) => { const s = (window as any).__app.session; s.edit(() => s.doc.insertText("h", 0, text)); }, text);
const state = (page: Page) => page.evaluate(() => { const { dirty, doc } = (window as any).__app.session; return { dirty, waiting: doc.isWaiting }; });
/** The page's 30 second timers, sooner. */
async function hurry(page: Page): Promise<void> {
  await page.addInitScript(() => { const real = window.setInterval; (window as any).setInterval = (run: () => void, ms: number) => real(run, ms === 30_000 ? 500 : ms); });
  await page.reload();
  await expect(page.locator(".titlebar-name")).toHaveText("Night Bus");
}

test("a Draft History that can't be written stops neither Save, Save As nor the recovery copy of an incomplete script", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "screenplay-gap-")), "Night Bus.screenplay"), copy = path.replace("Night Bus", "Copy");
  const { doc, steps } = script();
  writeFileSync(path, encodeNative(doc, "Night Bus"));
  const { electronApp, page, userData } = await launch([path]);
  try {
    await hurry(page);
    writeFileSync(join(userData, "draft-history"), "");
    await apply(page, steps[1]);
    await type(page, "NEW WORDS ");
    expect(await state(page)).toEqual({ dirty: true, waiting: true });
    const backups = () => existsSync(join(userData, "autosave")) ? readdirSync(join(userData, "autosave")).filter((name) => name.endsWith(".screenplay")) : [];
    await expect.poll(backups).toHaveLength(1);
    expect(readFileSync(join(userData, "autosave", backups()[0]!)).includes("NEW WORDS")).toBe(true);
    await expect(page.locator(".toast-error")).toHaveCount(1);
    await expect(page.locator(".toast-error")).toContainText("Draft History couldn't save");
    await runCommand(page, "file.save");
    expect(await state(page)).toEqual({ dirty: false, waiting: true });
    expect(readFileSync(path).includes("NEW WORDS")).toBe(true);
    await electronApp.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as any; }, copy);
    await runCommand(page, "file.saveAs");
    expect(readFileSync(copy).includes("NEW WORDS")).toBe(true);
    // Told once.
    expect(await page.evaluate(() => (window as any).__app.activity.map((entry: any) => entry.count))).toEqual([1]);
  } finally { await quit(electronApp); }
});

test("autosave goes on for a script opened with an old gap, and pauses while co-writing until the rest arrives", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "screenplay-gap-")), "Night Bus.screenplay");
  const { doc, steps } = script();
  doc.applyUpdate(new Uint8Array(steps[1]));
  writeFileSync(path, encodeNative(doc, "Night Bus"));
  const { electronApp, page } = await launch([path]);
  try {
    await page.evaluate(() => (window as any).__app.setSetting("file.nativeAutosave", true));
    await hurry(page);
    await type(page, "SOLO ");
    expect((await state(page)).waiting).toBe(true);
    await expect.poll(async () => (await state(page)).dirty).toBe(false);
    expect(readFileSync(path).includes("SOLO ")).toBe(true);

    await runCommand(page, "collab.share");
    await page.getByRole("radio", { name: "On this Mac only" }).check();
    await expect(page.locator(".collab-invite-write")).toHaveValue(/^screenplay:/);
    await type(page, "SHARED ");
    const paused = page.getByRole("button", { name: "Autosave paused · review" });
    await expect(paused).toBeVisible();
    await expect(paused).toHaveAttribute("title", /haven’t arrived/);
    expect(readFileSync(path).includes("SHARED ")).toBe(false);
    await apply(page, steps[0]);
    await expect.poll(async () => await state(page)).toEqual({ dirty: false, waiting: false });
    await expect(paused).toHaveCount(0);
    expect(readFileSync(path).includes("SHARED ")).toBe(true);
  } finally { await quit(electronApp); }
});

test("leaving co-writing with a change still missing doesn't let autosave put the incomplete script over the whole one", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "screenplay-gap-")), "Night Bus.screenplay");
  const { doc, steps } = script();
  writeFileSync(path, encodeNative(doc, "Night Bus"));
  const { electronApp, page } = await launch([path]);
  try {
    await page.evaluate(() => (window as any).__app.setSetting("file.nativeAutosave", true));
    await hurry(page);
    await runCommand(page, "collab.share");
    await page.getByRole("radio", { name: "On this Mac only" }).check();
    await expect(page.locator(".collab-invite-write")).toHaveValue(/^screenplay:/);
    await apply(page, steps[1]);
    await type(page, "SHARED ");
    const paused = page.getByRole("button", { name: "Autosave paused · review" });
    await expect(paused).toBeVisible();
    await page.locator(".collab-stop").click();
    await expect(page.getByRole("button", { name: "Share for Co-writing" })).toBeVisible();
    await type(page, "ALONE ");
    await page.waitForTimeout(1500);
    await expect(paused).toBeVisible();
    expect(await state(page)).toEqual({ dirty: true, waiting: true });
    expect(readFileSync(path).includes("SHARED ")).toBe(false);
    // Once the writer has saved it like this, autosave goes on.
    await runCommand(page, "file.save");
    await expect(paused).toHaveCount(0);
    await type(page, "LATER ");
    await expect.poll(async () => (await state(page)).dirty).toBe(false);
    expect(readFileSync(path).includes("LATER ")).toBe(true);
  } finally { await quit(electronApp); }
});

test("a gap that comes while another is being saved pauses autosave", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "screenplay-gap-")), "Night Bus.screenplay");
  const first = script(), second = script();
  first.doc.applyUpdate(new Uint8Array(first.steps[1]));
  writeFileSync(path, encodeNative(first.doc, "Night Bus"));
  const { electronApp, page } = await launch([path]);
  try {
    await page.evaluate(() => (window as any).__app.setSetting("file.nativeAutosave", true));
    await hurry(page);
    expect((await state(page)).waiting).toBe(true);
    await electronApp.evaluate(({ ipcMain }, path) => {
      const g = globalThis as any, handlers = (ipcMain as any)._invokeHandlers as Map<string, (...args: any[]) => any>, write = handlers.get("files:write")!;
      const released = new Promise<void>((done) => { g.release = done; });
      handlers.set("files:write", async (event: unknown, ...args: any[]) => { if (args[0] === path && !g.waited) { g.waited = true; await released; } return write(event, ...args); });
    }, path);
    await type(page, "OLD GAP ");
    await expect.poll(() => electronApp.evaluate(() => (globalThis as any).waited)).toBe(true);
    // While the file is written, the missing part arrives, and then part of another writer's change does without the rest.
    await apply(page, first.steps[0]);
    expect((await state(page)).waiting).toBe(false);
    await apply(page, second.steps[1]);
    expect((await state(page)).waiting).toBe(true);
    await electronApp.evaluate(() => (globalThis as any).release());
    await type(page, "NEW GAP ");
    await expect(page.getByRole("button", { name: "Autosave paused · review" })).toBeVisible();
    await page.waitForTimeout(1500);
    expect(readFileSync(path).includes("OLD GAP ")).toBe(true);
    expect(readFileSync(path).includes("NEW GAP ")).toBe(false);
  } finally { await quit(electronApp); }
});
