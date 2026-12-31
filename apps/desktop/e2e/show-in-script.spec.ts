// Dialogs that jump to a place in the script land there, also when another view is showing and Write has an older
// scroll position to go back to.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { close, launch, runCommand } from "./helpers.ts";

const SCENES = 60;
const scene = (i: number) => `INT. ROOM ${i} - DAY${i === 5 || i === 50 ? " #7A#" : ""}\n\n${i === 50 ? "A unique brass key." : "Someone waits."}\n\nThey leave.`;

async function openLongScript(): Promise<Awaited<ReturnType<typeof launch>>> {
  const path = join(mkdtempSync(join(tmpdir(), "show-in-script-")), "Long.fountain");
  writeFileSync(path, Array.from({ length: SCENES }, (_, i) => scene(i + 1)).join("\n\n"));
  const run = await launch([path]);
  await expect.poll(() => run.page.evaluate(() => (window as any).__app.session.path)).toBe(path);
  await run.electronApp.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [file] })) as any;
  }, path);
  return run;
}

/** Write at the top of the script, then Cards: the place Write would go back to is far from every target here. */
async function leaveWriteAtTheTop(page: Page): Promise<void> {
  await page.evaluate(() => (window as any).__app.setView("script"));
  await expect.poll(() => page.evaluate(() => !!(window as any).__app.editor)).toBe(true);
  await page.evaluate(() => {
    const { editor, session } = (window as any).__app;
    editor.revealParagraph(session.script().paragraphs[0].id, { select: true });
  });
  await page.evaluate(() => (window as any).__app.setView("cards"));
  await expect.poll(() => page.evaluate(() => (window as any).__app.editor)).toBeNull();
}

async function expectShown(page: Page, text: string): Promise<void> {
  const line = page.locator(".editor-p").filter({ hasText: text });
  await expect(line).toBeInViewport();
  // The old scroll position used to come back one frame later.
  await page.waitForTimeout(150);
  await expect(line).toBeInViewport();
}

test("a search result shows its line from another view", async () => {
  const { electronApp, page } = await openLongScript();
  try {
    await leaveWriteAtTheTop(page);
    await runCommand(page, "search.projects");
    await page.getByRole("button", { name: "Choose scripts…" }).click();
    await page.getByRole("searchbox", { name: "Search across scripts" }).fill("brass key");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await page.locator(".project-search-results button").click();
    await expectShown(page, "A unique brass key.");
    const at = await page.evaluate(() => (window as any).__app.editor.getSelection().head.offset);
    expect(at).toBe("A unique ".length);
  } finally { await close(electronApp, page); }
});

test("a scene number conflict shows its scene from another view", async () => {
  const { electronApp, page } = await openLongScript();
  try {
    await leaveWriteAtTheTop(page);
    await runCommand(page, "revisions.numberConflicts");
    await page.locator(".roadmap-dialog").getByRole("button", { name: "Show scene INT. ROOM 50 - DAY", exact: true }).click();
    await expectShown(page, "INT. ROOM 50 - DAY");
  } finally { await close(electronApp, page); }
});

test("Higher contrast strengthens quiet text and lines in every theme", async () => {
  const { electronApp, page } = await launch();
  try {
    const colors = () => page.evaluate(() => {
      const style = getComputedStyle(document.documentElement);
      return Object.fromEntries(["ink", "ink-2", "ink-3", "line", "line-strong"].map((name) => [name, style.getPropertyValue(`--${name}`).trim()]));
    });
    for (const system of ["light", "dark"] as const) for (const theme of ["system", "light", "dark"]) {
      await page.emulateMedia({ colorScheme: system });
      await page.evaluate((value) => {
        const root = document.documentElement;
        if (value === "system") root.removeAttribute("data-theme"); else root.setAttribute("data-theme", value);
        root.setAttribute("data-high-contrast", "true");
      }, theme);
      const now = await colors();
      expect(now, `${theme} on a ${system} Mac`).toMatchObject({ "ink-3": now.ink, line: now["ink-2"], "line-strong": now["ink-2"] });
    }
  } finally { await close(electronApp, page); }
});

test("the Mac's Increase contrast setting turns on higher contrast", async () => {
  const { electronApp, page } = await launch();
  try {
    const root = page.locator("html");
    await expect(root).toHaveAttribute("data-high-contrast", "false");
    await page.emulateMedia({ contrast: "more" });
    await expect(root).toHaveAttribute("data-high-contrast", "true");
    await page.emulateMedia({ contrast: "no-preference" });
    await expect(root).toHaveAttribute("data-high-contrast", "false");
  } finally { await close(electronApp, page); }
});
