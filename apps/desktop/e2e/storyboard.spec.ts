import { expect, test } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PDFDocument } from "pdf-lib";
import { close, launch, runCommand } from "./helpers.ts";

test("the arrows still reorder shots from a removed scene and unassigned shots", async () => {
  const { electronApp, page } = await launch();
  try {
    await page.evaluate(() => {
      const { session } = (window as any).__app;
      session.edit(() => {
        for (const sceneId of ["a", "b", ""]) for (const position of [1, 2]) {
          const label = (sceneId || "U") + position, key = "workbench.shot." + label;
          session.doc.meta.set(key, true);
          session.doc.meta.set(key + ".note", label);
          session.doc.meta.set(key + ".place", { sceneId, position });
        }
      });
    });
    await runCommand(page, "view.storyboard");
    const shot = (n: number) => page.getByLabel("Description of shot " + n);
    await expect(shot(3)).toHaveValue("a1");
    await page.getByRole("button", { name: "Move shot 3 later" }).click();
    await expect(shot(4)).toHaveValue("a1");
    await expect(page.getByRole("button", { name: "Move shot 4 later" })).toBeDisabled();
    await page.getByRole("button", { name: "Move shot 2 earlier" }).click();
    await expect(shot(1)).toHaveValue("U2");
    await expect(shot(5)).toHaveValue("b1");
  } finally { await close(electronApp, page); }
});

test("draw, add an image from disk, reorder, export and return to the linked scene", async () => {
  const { electronApp, page, userData } = await launch();
  const saved = join(userData, "The Inlet.screenplay");
  try {
    await page.evaluate(() => {
      const { session } = (window as any).__app;
      session.edit(() => session.doc.load({ titlePage: [], paragraphs: [
        { id: "a", sceneId: "a", type: "sceneHeading", runs: [{ text: "EXT. INLET - NIGHT" }] },
        { id: "b", type: "action", runs: [{ text: "A long wake laps the rocks." }] },
      ] }));
    });
    await runCommand(page, "view.storyboard");
    const add = page.getByRole("button", { name: "New shot" });
    await add.click();
    await page.getByRole("button", { name: "Draw", exact: true }).click();
    const surface = page.getByLabel("Draw the shot", { exact: true }).and(page.locator("canvas"));
    await expect(surface).toBeVisible();
    const rect = (await surface.boundingBox())!;
    await page.mouse.move(rect.x + 10, rect.y + 30);
    await page.mouse.down();
    await page.mouse.move(rect.x + 90, rect.y + 125, { steps: 10 });
    await page.mouse.up();
    await page.getByRole("button", { name: "Use drawing" }).click();
    const frame = page.getByRole("article", { name: "Shot 1", exact: true });
    await expect(frame.locator("img")).toHaveAttribute("src", /^data:image\/jpeg/);
    await frame.getByLabel("Description of shot 1").fill("Stay on the surface");
    await add.click();
    const png = await page.evaluate(() => document.createElement("canvas").toDataURL().split(",")[1]!);
    await page.getByLabel("Picture for shot 2").setInputFiles({ name: "wave.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
    await expect(page.locator(".shot-frame img")).toHaveCount(2);
    await page.getByRole("button", { name: "Move shot 2 earlier" }).click();
    await expect(page.getByLabel("Description of shot 2")).toHaveValue("Stay on the surface");
    const path = join(userData, "Shots.pdf");
    await electronApp.evaluate(({ dialog }, path) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath: path })) as unknown as typeof dialog.showSaveDialog;
    }, path);
    await page.getByRole("button", { name: "Export storyboard PDF…" }).click();
    await expect.poll(() => existsSync(path)).toBe(true);
    const pdf = await PDFDocument.load(readFileSync(path));
    expect(pdf.getPageCount()).toBe(1);
    await page.getByRole("button", { name: "Show beside script" }).click();
    await page.getByLabel("Go to scene for shot 2").click();
    await expect.poll(() => page.evaluate(() => (window as any).__app.editor.getSelection().head.paragraphId)).toBe("a");
    await expect(page.locator(".shot-frame img")).toHaveCount(2);

    // A focused caption and imported art must survive Save As and a real app restart.
    await electronApp.evaluate(({ dialog }, path) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath: path })) as unknown as typeof dialog.showSaveDialog;
    }, saved);
    await page.getByLabel("Description of shot 1").fill("Pick up the bow wave.");
    await runCommand(page, "file.saveAs");
    await expect.poll(() => existsSync(saved)).toBe(true);
    await expect.poll(() => page.evaluate(() => (window as any).__app.session.dirty)).toBe(false);
  } finally { await close(electronApp, page); }

  const reopened = await launch([saved], userData);
  try {
    await expect.poll(() => reopened.page.evaluate(() => (window as any).__app.session.name)).toBe("The Inlet");
    await runCommand(reopened.page, "view.storyboard");
    await expect(reopened.page.locator(".shot-frame img")).toHaveCount(2);
    await expect(reopened.page.getByLabel("Description of shot 1")).toHaveValue("Pick up the bow wave.");
    await expect(reopened.page.getByLabel("Description of shot 2")).toHaveValue("Stay on the surface");
    await expect.poll(() => reopened.page.locator(".shot-frame img").evaluateAll(images =>
      images.every(image => (image as HTMLImageElement).naturalWidth > 0))).toBe(true);
  } finally { await close(reopened.electronApp, reopened.page); }
});

test("only the active picker loads all scenes, including beside the script", async () => {
  const { electronApp, page } = await launch();
  try {
    await page.evaluate(() => {
      const { session } = (window as any).__app;
      session.edit(() => {
        session.doc.load({ titlePage: [], paragraphs: Array.from({ length: 98 }, (_, i) => ({
          type: "sceneHeading", sceneId: "s" + i, id: "p" + i, runs: [{ text: "INT. SET " + i + " - DAY" }],
        })) });
        for (let i = 0; i < 400; i++) {
          const field = "workbench.shot." + i;
          session.doc.meta.set(field, true);
          session.doc.meta.set(field + ".place", { sceneId: i === 399 ? "lost" : "s0", position: i });
        }
      });
    });
    await runCommand(page, "view.storyboard");
    const options = page.locator('select[aria-label^="Scene of shot"] option');
    await expect(options).toHaveCount(400);
    const first = page.getByLabel("Scene of shot 1", { exact: true });
    await first.focus();
    await expect(options).toHaveCount(498);
    // A Mac select opens its menu on Down. Type-ahead chooses a scene without a native popup.
    await first.press("2");
    await page.keyboard.press("Tab");
    await expect.poll(() => page.evaluate(() =>
      (window as any).__app.session.doc.meta.get("workbench.shot.0.place").sceneId)).toBe("s1");
    await page.getByRole("button", { name: "Show beside script" }).click();
    const lost = page.getByLabel("Scene of shot 400", { exact: true });
    await expect(lost.locator("option:checked")).toHaveText("Scene removed");
    await lost.focus();
    await expect(lost.locator("option")).toHaveCount(100);
    await lost.selectOption("s97");
    await lost.blur();
    await expect(options).toHaveCount(400);
    await expect(lost.locator("option:checked")).toContainText("SET 97");
  } finally { await close(electronApp, page); }
});

test("the storyboard PDF keeps Polish titles, Japanese headings, camera arrows and the next page", async ({}, info) => {
  const { electronApp, page } = await launch();
  try {
    await page.evaluate(() => {
      const { session } = (window as any).__app;
      session.name = "Łódź & the ferry";
      session.edit(() => {
        session.doc.load({ titlePage: [], paragraphs: [
          { id: "a", sceneId: "a", type: "sceneHeading", runs: [{ text: "EXT. 東京 - NIGHT" }] },
        ] });
        const canvas = document.createElement("canvas");
        canvas.width = 320; canvas.height = 180;
        const ctx = canvas.getContext("2d")!;
        ctx.fillStyle = "#476972"; ctx.fillRect(0, 0, 320, 180);
        ctx.fillStyle = "#fed"; ctx.fillRect(42, 70, 34, 40);
        for (let i = 0; i < 4; i++) {
          const key = "workbench.shot." + i;
          session.doc.meta.set(key, true);
          session.doc.meta.set(key + ".place", { sceneId: "a", position: i });
          session.doc.meta.set(key + ".note", ["Pan left ←", "Pan left", "<wide> & wait", "Finish at the dock."][i]);
          if (!i) session.doc.meta.set(key + ".image", canvas.toDataURL("image/jpeg"));
        }
      });
    });
    await runCommand(page, "view.storyboard");
    const path = info.outputPath("Board.pdf");
    await electronApp.evaluate(({ dialog }, path) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath: path })) as unknown as typeof dialog.showSaveDialog;
    }, path);
    await page.getByRole("button", { name: "Export storyboard PDF…" }).click();
    await expect.poll(() => existsSync(path)).toBe(true);
    const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = getDocument({ data: new Uint8Array(readFileSync(path)), verbosity: 0 });
    try {
      const pdf = await task.promise;
      expect(pdf.numPages).toBe(2);
      const text = async (n: number) => (await (await pdf.getPage(n)).getTextContent()).items
        .map(item => "str" in item ? item.str : "").join("").replace(/\s+/g, "");
      const first = await text(1);
      for (const value of ["Łódź&theferry", "東京", "Panleft←", "<wide>&wait"]) expect(first).toContain(value);
      expect(await text(2)).toContain("Finishatthedock.");
    } finally { await task.destroy(); }
  } finally { await close(electronApp, page); }
});
