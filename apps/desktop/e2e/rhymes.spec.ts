// The Rhymes panel and Tools > Find Rhymes for Word, against the dictionary the build ships.
// With SCREENPLAY_RHYME_SHOTS set to a folder, also takes light and dark screenshots on the Night Ferry sample.
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { close, launch, runCommand } from "./helpers.ts";

interface Row { id: string; type: string; text: string }

async function loadScript(page: Page, rows: Row[]): Promise<void> {
  await page.evaluate((list) => {
    const app = (window as any).__app;
    app.session.edit(() => app.session.doc.load({ titlePage: [], paragraphs: list.map((r) => ({ id: r.id, type: r.type, runs: [{ text: r.text }] })) }));
  }, rows);
  await expect.poll(() => page.evaluate((id) => {
    const editor = (window as any).__app.editor;
    editor.setSelection({ paragraphId: id, offset: 0 });
    return editor.currentParagraphId();
  }, rows[0]!.id)).toBe(rows[0]!.id);
}

const caret = (page: Page, paragraphId: string, offset: number, head?: number) => page.evaluate(([id, from, to]) => {
  const editor = (window as any).__app.editor;
  editor.setSelection({ paragraphId: id, offset: from }, to === null ? undefined : { paragraphId: id, offset: to });
}, [paragraphId, offset, head ?? null] as const);

const text = (page: Page, paragraphId: string) => page.evaluate((id) => {
  const paragraph = (window as any).__app.session.script().paragraphs.find((p: any) => p.id === id);
  return paragraph.runs.map((run: any) => run.text).join("");
}, paragraphId);

const word = (page: Page, value: string) => page.locator(".rhymes-copy", { hasText: new RegExp(`^${value}$`) });

test("the Rhymes panel finds rhymes for the word at the caret, copies them and inserts them", async () => {
  const { electronApp, page } = await launch();
  try {
    await loadScript(page, [
      { id: "c1", type: "character", text: "DANA" },
      { id: "d1", type: "dialogue", text: "Under the summer night" },
      { id: "d2", type: "dialogue", text: "ALL THROUGH THE NIGHT" },
    ]);
    await caret(page, "d1", 22);
    // Record what the page and its workers request, and anything that reaches the network while the panel works.
    const requested: string[] = [];
    page.on("request", (request) => requested.push(request.url()));
    await electronApp.evaluate(({ session }) => {
      (globalThis as any).__network = [];
      session.defaultSession.webRequest.onSendHeaders({ urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] },
        (details) => (globalThis as any).__network.push(details.url));
    });
    await runCommand(page, "rhymes.find");

    const search = page.getByRole("searchbox", { name: "Word to rhyme" });
    await expect(search).toHaveValue("night");
    await expect(search).toBeFocused();
    await expect(page.getByRole("heading", { name: "Perfect rhymes" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "1 syllable" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "2 syllables" })).toBeVisible();
    await expect(word(page, "light")).toBeVisible();
    await expect(word(page, "delight")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Near rhymes" })).toBeVisible();
    await expect(page.locator("section[aria-labelledby=rhymes-near] .rhymes-copy").first()).toBeVisible();
    expect(await page.evaluate(() => [...document.querySelectorAll("section[aria-labelledby=rhymes-perfect] h4")].map((h) => h.textContent)))
      .toEqual(["1 syllable", "2 syllables", "3 syllables", "4 syllables"]);

    // A worker loaded the data from the app's own origin, once; nothing went to the network.
    expect(page.workers().some((worker) => /rhymes\.worker/.test(worker.url()))).toBe(true);
    expect(requested.filter((url) => url.includes("rhymes.bin"))).toEqual(["app://cold-open/rhymes/rhymes.bin"]);
    expect(requested.filter((url) => !url.startsWith("app://cold-open/"))).toEqual([]);

    // Rare words (names, places, uncommon words) are hidden until asked for, and the setting sticks.
    await expect(word(page, "dwight")).toHaveCount(0);
    await expect(page.getByText(/rare words hidden/)).toBeVisible();
    await page.getByRole("checkbox", { name: "Include rare words" }).check();
    await expect(word(page, "dwight")).toBeVisible();
    await expect(page.locator(".rhymes-word.rare", { has: word(page, "dwight") })).toHaveCount(1);
    expect(await page.evaluate(() => (window as any).__app.setting("rhymes.includeRare", false))).toBe(true);
    await page.getByRole("checkbox", { name: "Include rare words" }).uncheck();
    await expect(word(page, "dwight")).toHaveCount(0);

    // Clicking a word copies it. The test replaces the page's clipboard so the Mac's own clipboard is left alone.
    await page.evaluate(() => {
      (window as any).__copied = [];
      navigator.clipboard.writeText = async (value: string) => { (window as any).__copied.push(value); };
    });
    await word(page, "light").click();
    expect(await page.evaluate(() => (window as any).__copied)).toEqual(["light"]);
    await expect(page.getByText("Copied “light”")).toBeVisible();

    // ↵ inserts at the caret, with a space, and puts the caret after it.
    await page.getByRole("button", { name: "Insert “light” at cursor" }).click();
    expect(await text(page, "d1")).toBe("Under the summer night light");
    expect(await page.evaluate(() => (window as any).__app.editor.getSelection().head.offset)).toBe(28);
    // In a line written in capitals, the word goes in in capitals.
    await caret(page, "d2", 21);
    await page.getByRole("button", { name: "Insert “bright” at cursor" }).click();
    expect(await text(page, "d2")).toBe("ALL THROUGH THE NIGHT BRIGHT");
    // A selection dragged upward across lines: the word goes after its end, not where the drag stopped.
    await page.evaluate(() => (window as any).__app.editor.setSelection({ paragraphId: "d2", offset: 28 }, { paragraphId: "d1", offset: 0 }));
    await page.getByRole("button", { name: "Insert “light” at cursor" }).click();
    expect(await text(page, "d2")).toBe("ALL THROUGH THE NIGHT BRIGHT LIGHT");
    expect(await text(page, "d1")).toBe("Under the summer night light");
    // Return on a word inserts it too; a click still copies. The word says so.
    await caret(page, "d1", 28);
    await expect(word(page, "white")).toHaveAttribute("title", "Click to copy. Return inserts at cursor.");
    await word(page, "white").focus();
    await page.keyboard.press("Enter");
    expect(await text(page, "d1")).toBe("Under the summer night light white");
    expect(await page.evaluate(() => (window as any).__copied)).toEqual(["light"]);
    // Holding Return inserts once; the repeats don't reach the script, where they would add lines.
    const lines = await page.evaluate(() => (window as any).__app.session.script().paragraphs.length);
    await word(page, "bite").focus();
    await page.keyboard.down("Enter");
    await page.keyboard.down("Enter");
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    expect(await text(page, "d1")).toBe("Under the summer night light white bite");
    expect(await page.evaluate(() => (window as any).__app.session.script().paragraphs.length)).toBe(lines);

    // A selected phrase rhymes on its last word.
    await caret(page, "d1", 10, 22);
    await runCommand(page, "rhymes.find");
    await expect(search).toHaveValue("summer night");
    await expect(page.getByText("Rhyming on “night”.")).toBeVisible();
    await expect(word(page, "light")).toBeVisible();

    // A word with two pronunciations offers both; each has its own rhymes.
    await search.fill("read");
    const said = page.getByRole("group", { name: "“read” as in" });
    await expect(said.getByRole("button")).toHaveText(["bed", "bead"]);
    await expect(word(page, "fed")).toBeVisible();
    await expect(word(page, "need")).toHaveCount(0);
    await said.getByRole("button", { name: "bead" }).click();
    await expect(word(page, "need")).toBeVisible();
    await expect(word(page, "fed")).toHaveCount(0);

    // Words ending on a long open vowel list last-syllable rhymes, whatever stress CMUdict gives the ending.
    const lastSyllable = page.locator("section[aria-labelledby=rhymes-last]");
    await search.fill("day");
    await expect(page.getByRole("heading", { name: "Last-syllable rhymes" })).toBeVisible();
    await expect(lastSyllable.locator(".rhymes-copy", { hasText: /^yesterday$/ })).toBeVisible();
    await expect(lastSyllable.locator(".rhymes-copy", { hasText: /^holiday$/ })).toBeVisible();
    await search.fill("snow");
    await expect(lastSyllable.locator(".rhymes-copy", { hasText: /^rainbow$/ })).toBeVisible();
    await expect(lastSyllable.locator(".rhymes-copy", { hasText: /^sorrow$/ })).toBeVisible();
    await search.fill("time");
    await expect(page.getByRole("heading", { name: "Last-syllable rhymes" })).toHaveCount(0);

    // A worker that dies between lookups shows the error, and Try again starts a new one.
    const rhymeWorker = page.workers().find((worker) => /rhymes\.worker/.test(worker.url()))!;
    await rhymeWorker.evaluate(() => { setTimeout(() => { throw new Error("Simulated crash"); }); });
    await expect(page.getByRole("alert")).toContainText("Simulated crash");
    await expect(word(page, "rhyme")).toHaveCount(0);
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(word(page, "rhyme")).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);

    // An unknown word says so.
    await search.fill("zzyzxq");
    await expect(page.getByText("No rhymes found for “zzyzxq”.", { exact: false })).toBeVisible();

    // Reopening the panel (View > Show Rhymes) takes the word at the caret again.
    await page.evaluate(() => (window as any).__app.togglePanel("rhymes", false));
    await caret(page, "d1", 13);
    await page.evaluate(() => (window as any).__app.togglePanel("rhymes", true));
    await expect(search).toHaveValue("summer");
    await expect(word(page, "drummer")).toBeVisible();

    // A read-only script can't take inserts.
    await page.evaluate(() => (window as any).__app.session.setReadOnly(true));
    await expect(page.getByRole("button", { name: /^Insert “/ })).toHaveCount(0);
    await expect(page.getByText("This script is read-only.", { exact: false })).toBeVisible();
    // Without inserts, Return on a word copies it.
    await word(page, "drummer").focus();
    await page.keyboard.press("Enter");
    expect(await page.evaluate(() => (window as any).__copied)).toEqual(["light", "drummer"]);
    await page.evaluate(() => (window as any).__app.session.setReadOnly(false));

    // In Focus Mode the command leaves Focus Mode so the panel can show.
    await page.evaluate(() => { const app = (window as any).__app; app.togglePanel("rhymes", false); app.setFocusMode(true); });
    await caret(page, "d1", 5);
    await runCommand(page, "rhymes.find");
    expect(await page.evaluate(() => (window as any).__app.ui.focusMode)).toBe(false);
    await expect(search).toBeVisible();
    await expect(search).toHaveValue("Under");

    // Once for the first worker and once for the one Try again started.
    expect(requested.filter((url) => url.includes("rhymes.bin"))).toEqual(["app://cold-open/rhymes/rhymes.bin", "app://cold-open/rhymes/rhymes.bin"]);
    expect(requested.filter((url) => !url.startsWith("app://cold-open/"))).toEqual([]);
    expect(await electronApp.evaluate(() => (globalThis as any).__network)).toEqual([]);
  } finally {
    await close(electronApp, page);
  }
});

async function size(electronApp: ElectronApplication, width: number, height: number): Promise<void> {
  await electronApp.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0]!.setContentSize(w!, h!), [width, height]);
}

test("screenshots of the Rhymes panel on the Night Ferry sample", async () => {
  const out = process.env.SCREENPLAY_RHYME_SHOTS;
  test.skip(!out, "set SCREENPLAY_RHYME_SHOTS to a folder");
  mkdirSync(out!, { recursive: true });
  const script = join(mkdtempSync(join(tmpdir(), "rhymes-shots-")), "Night-Ferry.fountain");
  copyFileSync(fileURLToPath(new URL("../../../docs/guide/sample/Night-Ferry.fountain", import.meta.url)), script);
  const { electronApp, page } = await launch();
  try {
    await size(electronApp, 1440, 900);
    await electronApp.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [path] })) as unknown as typeof dialog.showOpenDialog;
    }, script);
    await runCommand(page, "file.open");
    await expect(page.getByText("Plenty of time.").first()).toBeVisible();
    // The caret after "time" in Dana's "Twelve minutes. Plenty of time."
    await page.evaluate(() => {
      const app = (window as any).__app;
      const paragraph = app.session.script().paragraphs.find((p: any) => p.runs.map((r: any) => r.text).join("").includes("Plenty of time."));
      const offset = paragraph.runs.map((r: any) => r.text).join("").indexOf("time.") + 4;
      app.editor.setSelection({ paragraphId: paragraph.id, offset });
      app.editor.revealParagraph(paragraph.id, { offset, select: true });
    });
    await runCommand(page, "rhymes.find");
    await expect(page.getByRole("searchbox", { name: "Word to rhyme" })).toHaveValue("time");
    await expect(word(page, "rhyme")).toBeVisible();
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
      await page.waitForTimeout(300);
      await page.screenshot({ path: join(out!, `rhymes-${theme}.png`) });
    }
  } finally {
    await close(electronApp, page);
  }
});
