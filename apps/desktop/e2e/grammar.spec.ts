// Spelling and grammar with no AI set up, through the Mac's own checkers.
import { expect, test } from "@playwright/test";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { launch, runCommand } from "./helpers.ts";

const HELPER = join(import.meta.dirname, "../../../native/grammar-helper/build/grammar-helper");
const ROWS = [
  ["h", "sceneHeading", "INT. ALLEY - NIGHT"], ["a", "action", "Two detectives stands over the body. June has went quiet."],
  ["c", "character", "JUNE"], ["d", "dialogue", "Their not going to like this. We was robbed."], ["b", "action", "The detectives car idles at the curb."],
];

test("grammar is marked as you write, and a right-click fixes it", async () => {
  test.skip(!existsSync(HELPER), "Build native/grammar-helper first.");
  const { electronApp, page } = await launch();
  await electronApp.evaluate(({ ipcMain }) => {
    (globalThis as any).menus = [];
    ipcMain.removeHandler("proofread:menu");
    ipcMain.handle("proofread:menu", (_event, items) => { (globalThis as any).menus.push(items.map((item: any) => item?.label ?? "-")); return "fix:0"; });
  });
  await page.evaluate((rows) => {
    const app = (window as any).__app;
    app.session.edit(() => app.session.doc.load({ titlePage: [], paragraphs: rows.map(([id, type, text]) => ({ id, type, runs: [{ text }] })) }));
  }, ROWS);
  const marks = page.locator(".editor-pm .proofread-grammar");
  await expect(marks).toHaveText(["stands", "went", "Their", "detectives"]);
  await runCommand(page, "proofread.check");
  await expect(page.locator(".proofread-item").first()).toContainText("stands");
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });

  await marks.first().click({ button: "right" });
  await expect(marks).toHaveText(["went", "Their", "detectives"]);
  expect(await electronApp.evaluate(() => (globalThis as any).menus)).toEqual([["stand", "-", "Ignore", "-", "Show in Proofread"]]);
  const text = () => page.evaluate(() => (window as any).__app.session.script().paragraphs[1].runs[0].text);
  expect(await text()).toBe("Two detectives stand over the body. June has went quiet.");

  // A sentence is judged when it is finished.
  await page.evaluate(() => { const { editor } = (window as any).__app; editor.setSelection({ paragraphId: "b", offset: 37 }); editor.focus(); });
  await page.keyboard.type(" She walk", { delay: 20 });
  await page.waitForTimeout(900);
  await expect(marks).toHaveText(["went", "Their", "detectives"]);
  await page.keyboard.type(" in.", { delay: 20 });
  await expect(marks).toHaveText(["went", "Their", "detectives", "walk"]);

  if (process.env.LONG) {
    const timing = await page.evaluate(async () => {
      const app = (window as any).__app, paragraphs = [];
      for (let i = 0; i < 3000; i++) paragraphs.push({ id: "l" + i, type: i % 12 === 0 ? "sceneHeading" : i % 3 === 0 ? "character" : i % 3 === 1 ? "dialogue" : "action", runs: [{ text: i % 12 === 0 ? `INT. ROOM ${i} - DAY` : i % 3 === 0 ? "JUNE" : `Line ${i}. She crosses to the window and looks out at the rain. ${i % 40 === 2 ? "Two detectives stands by the door." : "Nobody moves."}` }] });
      app.session.edit(() => app.session.doc.load({ titlePage: [], paragraphs }));
      const started = performance.now(); let first = 0, last = 0, worst = 0, count = 0, at = started;
      while (performance.now() - started < 40_000) {
        await new Promise((resolve) => setTimeout(resolve, 0)); const now = performance.now(); worst = Math.max(worst, now - at); at = now;
        const n = document.querySelectorAll(".editor-pm .proofread-grammar").length;
        if (n && !first) first = now - started; if (n !== count) { count = n; last = now - started; }
        if (count && now - started - last > 6000) break;
      }
      return { first: Math.round(first), last: Math.round(last), worst: Math.round(worst), count };
    });
    console.log("3000 lines:", JSON.stringify(timing));
  }
  await page.evaluate(() => { (window as any).__app.session.dirty = false; });
  await electronApp.close();
});
