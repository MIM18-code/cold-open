// Draft History: compare a version, open it as a new draft, see which version an export came from, remove one.
import { expect, test, type Page } from "@playwright/test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { close, confirmNextPrompt, launch, runCommand } from "./helpers.ts";

const edit = (page: Page, text: string) => page.evaluate((text) => {
  const { session } = (window as any).__app;
  session.edit(() => session.doc.insertText("a", 0, text));
}, text);
const action = (page: Page) => page.evaluate(() => (window as any).__app.session.doc.paragraph("a").runs.map((r: any) => r.text).join(""));
const saveName = async (page: Page, name: string) => {
  await page.getByRole("textbox", { name: "Version name" }).fill(name);
  await page.getByRole("button", { name: "Save version" }).click();
};

test("a version compares with the current draft, opens as a new draft, and says what was exported from it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-history-")), path = join(dir, "Night Bus.screenplay"), pdf = join(dir, "Night Bus for Ana.pdf");
  const { electronApp, page } = await launch();
  const saveTo = (filePath: string) => electronApp.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as unknown as typeof dialog.showSaveDialog;
  }, filePath);
  try {
    await page.evaluate(() => {
      const { session } = (window as any).__app;
      session.edit(() => session.doc.load({ titlePage: [], paragraphs: [
        { id: "h", sceneId: "one", type: "sceneHeading", runs: [{ text: "INT. DEPOT - NIGHT" }] },
        { id: "a", type: "action", runs: [{ text: "The last bus idles." }] },
        { id: "h2", sceneId: "two", type: "sceneHeading", runs: [{ text: "EXT. ROAD - NIGHT" }] },
        { id: "b", type: "action", runs: [{ text: "Rain." }] },
      ] }));
    });
    await saveTo(path);
    await runCommand(page, "file.save");
    await expect.poll(() => page.evaluate(() => (window as any).__app.session.path)).toBe(path);

    await runCommand(page, "history.open");
    const dialog = page.getByRole("dialog", { name: "Draft History" }), rows = page.locator(".history-row");
    await expect(dialog).toContainText("No versions yet.");
    await saveName(page, "First pass");
    await expect(rows).toHaveCount(1);
    await expect(page.locator(".history-changes")).toContainText("hasn’t changed since this version");
    await dialog.getByRole("button", { name: "Close" }).click();

    // Exporting a changed draft keeps it; exporting it again only adds the file to that version.
    await edit(page, "Midnight. ");
    await saveTo(pdf);
    await runCommand(page, "print.exportPdf");
    await expect(page.getByText("Exported Night Bus for Ana.pdf")).toBeVisible();
    await saveTo(join(dir, "Night Bus marked.pdf"));
    await runCommand(page, "delivery.open");
    await page.getByRole("button", { name: "Export PDF" }).click();
    await expect(page.getByText("Exported Night Bus marked.pdf, 1 page.")).toBeVisible();
    await page.evaluate(() => (window as any).__app.closeModal());
    await saveTo(join(dir, "Night Bus.fdx"));
    await runCommand(page, "file.exportFdx");
    await expect(page.getByText("Exported Night Bus.fdx")).toBeVisible();
    await edit(page, "Later. ");
    await runCommand(page, "history.open");
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText("Exported Night Bus.fdx");
    await expect(page.locator(".history-export")).toHaveText([/^Exported as Night Bus\.fdx, /, /^Exported as Night Bus marked\.pdf, /, /^Exported as Night Bus for Ana\.pdf, /]);

    // The keyboard moves through the versions; the preview leads with the scene that changed.
    await rows.nth(0).focus();
    await page.keyboard.press("ArrowDown");
    await expect(rows.nth(1)).toBeFocused();
    await expect(page.locator(".history-title")).toContainText("First pass");
    await expect(page.locator(".history-changes")).toContainText("1 scene changed, +2 −0 words");
    await expect(page.locator(".history-changes .compare-scene-head")).toHaveCount(1);
    await expect(page.locator(".history-changes ins")).toHaveText("Later. Midnight. ");

    // Escape closes the row's menu and leaves the dialog open.
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menuitem", { name: "Compare with Current" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await expect(page.getByRole("button", { name: /^Actions for First pass/ })).toBeFocused();

    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    const comparison = page.getByRole("dialog", { name: "Compare Drafts" });
    await expect(comparison).toContainText("First pass, ");
    await expect(comparison.getByRole("button", { name: "Side by side" })).toHaveAttribute("aria-pressed", "true");
    await expect(comparison.locator(".compare-row.side")).toHaveCount(1);
    await comparison.getByRole("button", { name: "Close" }).click();

    const before = readFileSync(path);
    await runCommand(page, "history.open");
    await rows.nth(1).click();
    await expect(page.locator(".history-title")).toContainText("First pass");
    const opened = electronApp.waitForEvent("window");
    await page.locator(".history-actions").getByRole("button", { name: "Open as new draft" }).click();
    const fresh = await opened;
    await fresh.waitForSelector(".shell");
    await expect.poll(() => fresh.evaluate(() => (window as any).__app.session.name)).toBe("Night Bus (First pass)");
    expect(await action(fresh)).toBe("The last bus idles.");
    expect(await fresh.evaluate(() => { const s = (window as any).__app.session; return [s.path, s.historyId ?? null, s.dirty]; })).toEqual([null, null, true]);
    expect(await action(page)).toBe("Later. Midnight. The last bus idles.");
    expect(readFileSync(path).equals(before)).toBe(true);
    await expect(dialog).toHaveCount(0);

    // Saved over nothing: its own file, its own history.
    const second = join(dir, "Night Bus second.screenplay");
    await saveTo(second);
    await runCommand(fresh, "file.save");
    await expect.poll(() => fresh.evaluate(() => (window as any).__app.session.path)).toBe(second);
    const [a, b] = await Promise.all([page, fresh].map((p) => p.evaluate(() => (window as any).__app.session.historyId)));
    expect(b).toBeTruthy();
    expect(b).not.toBe(a);
    await fresh.evaluate(() => { (window as any).__app.session.dirty = false; });

    await runCommand(page, "history.open");
    await page.getByRole("button", { name: /^Actions for First pass/ }).click();
    await confirmNextPrompt(electronApp);
    await page.getByRole("menuitem", { name: "Remove…" }).click();
    await expect(rows).toHaveCount(1);
    await expect(rows.nth(0)).toBeFocused();
  } finally { await close(electronApp, page); }
});
