import { expect, test } from "@playwright/test";
import { moveScene, ScreenplayDoc } from "@screenplay/engine";
import { writeFileSync } from "node:fs";
import { encodeNative } from "../src/renderer/core/fileformat.ts";
import { close, launch, runCommand } from "./helpers.ts";

test("a saved move conflict shows both versions, opens the right copy for editing and lets Undo restore the notice", async () => {
  const a = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
    { id: "h1", type: "sceneHeading", sceneId: "h1", runs: [{ text: "INT. HALL - DAY" }] },
    { id: "h2", type: "sceneHeading", sceneId: "h2", runs: [{ text: "EXT. PIER - DAY" }] },
    { id: "a", type: "action", runs: [{ text: "The boat drifts." }] },
    { id: "h3", type: "sceneHeading", sceneId: "h3", runs: [{ text: "INT. OFFICE - NIGHT" }] },
  ] });
  const b = ScreenplayDoc.fromUpdate(a.encodeState());
  moveScene(a, "h2", "h1");
  moveScene(b, "h2", null);
  a.insertText("a", 15, " north");
  b.format("a", 4, 4, { italic: true });
  a.applyUpdate(b.encodeState(), "net");
  const file = test.info().outputPath("Pier.screenplay");
  writeFileSync(file, encodeNative(a));
  a.ydoc.destroy();
  b.ydoc.destroy();
  const { electronApp, page } = await launch([file]);
  try {
    const compare = page.getByRole("button", { name: /Two copies of a scene/ });
    await compare.click();
    const modal = page.getByRole("dialog", { name: "Scene Move Conflicts" });
    await expect(modal).toContainText("The boat drifts north.");
    await expect(modal.locator("em")).toHaveText("boat");
    await modal.getByRole("button", { name: "Show second copy" }).click();
    const heading = await page.locator(".editor-t-sceneHeading").last().getAttribute("data-id");
    expect(heading).toBeTruthy();
    await expect.poll(() => page.evaluate(() => window.__app.editor?.currentParagraphId())).toBe(heading);
    await expect(page.locator(".editor-pm")).toBeFocused();
    await page.evaluate(() => window.__app.setView("cards"));
    await expect(page.locator(".editor-pm")).toHaveCount(0);
    await compare.click();
    await modal.getByRole("button", { name: "Show first copy" }).click();
    await expect.poll(() => page.evaluate(() => window.__app.editor?.currentParagraphId())).toBe("h2");
    await expect(page.locator(".editor-pm")).toBeFocused();
    await compare.click();
    await modal.getByRole("button", { name: "Keep both" }).click();
    await expect(modal).toContainText("No moves to review");
    await page.keyboard.press("Escape");
    await expect(compare).toHaveCount(0);
    await runCommand(page, "editor.undo");
    await expect(compare).toBeVisible();
    await expect(page.locator(".editor-t-sceneHeading", { hasText: "PIER" })).toHaveCount(2);
  } finally { await close(electronApp, page); }
});
