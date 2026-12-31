import { expect, test } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PDFDocument } from "pdf-lib";
import { close, confirmNextPrompt, launch, runCommand } from "./helpers.ts";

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

for (const way of ["Escape", "Cancel", "Close", "outside"] as const) {
  test(`${way} asks before it throws a drawing away`, async () => {
    const { electronApp, page } = await launch();
    try {
      await runCommand(page, "view.storyboard");
      await page.getByRole("button", { name: "New shot" }).click();
      await page.getByRole("button", { name: "Draw", exact: true }).click();
      const drawing = page.getByRole("dialog", { name: "Draw the shot" }), surface = drawing.locator("canvas");
      const dismiss = () => {
        if (way === "Escape") return page.keyboard.press("Escape");
        if (way === "outside") return page.locator(".modal-backdrop").click({ position: { x: 5, y: 5 } });
        return drawing.getByRole("button", { name: way, exact: true }).click();
      };
      await electronApp.evaluate(() => {
        const g = globalThis as any;
        g.asked = [];
        g.e2eMessageBox = (options: any) => { g.asked.push(options.message); return 0; };
      });
      // An empty frame has nothing to lose.
      await expect(surface).toBeVisible();
      await dismiss();
      await expect(drawing).toHaveCount(0);
      expect(await electronApp.evaluate(() => (globalThis as any).asked)).toEqual([]);

      await page.getByRole("button", { name: "Draw", exact: true }).click();
      await expect(surface).toBeVisible();
      const rect = (await surface.boundingBox())!;
      await page.mouse.move(rect.x + 10, rect.y + 30);
      await page.mouse.down();
      await page.mouse.move(rect.x + 90, rect.y + 125, { steps: 5 });
      await page.mouse.up();
      const drawn = await surface.evaluate(el => (el as HTMLCanvasElement).toDataURL());
      await dismiss();
      await expect.poll(() => electronApp.evaluate(() => (globalThis as any).asked)).toEqual(["Discard this drawing?"]);
      await expect(drawing.getByRole("button", { name: "Undo stroke" })).toBeEnabled();
      expect(await surface.evaluate(el => (el as HTMLCanvasElement).toDataURL())).toBe(drawn);
      await confirmNextPrompt(electronApp);
      await dismiss();
      await expect(drawing).toHaveCount(0);
      await expect(page.locator(".shot-frame img")).toHaveCount(0);
    } finally { await close(electronApp, page); }
  });
}

test("Escape asks before it drops a picture removal that was not applied", async () => {
  const { electronApp, page } = await launch();
  try {
    await page.evaluate(() => {
      const { session } = (window as any).__app, canvas = document.createElement("canvas");
      session.edit(() => {
        session.doc.meta.set("workbench.shot.a", true);
        session.doc.meta.set("workbench.shot.a.place", { sceneId: "", position: 1 });
        session.doc.meta.set("workbench.shot.a.image", canvas.toDataURL("image/jpeg"));
      });
      (window as any).__app.setView("storyboard");
    });
    const images = page.locator(".shot-frame img"), drawing = page.getByRole("dialog", { name: "Draw the shot" });
    const open = async () => {
      await page.getByRole("button", { name: "Draw on picture" }).click();
      await expect(drawing.getByRole("button", { name: "Clear" })).toBeEnabled();
    };
    await expect(images).toHaveCount(1);
    // A picture only looked at has nothing to lose.
    await open();
    await page.keyboard.press("Escape");
    await expect(drawing).toHaveCount(0);

    await open();
    await drawing.getByRole("button", { name: "Clear" }).click();
    await electronApp.evaluate(() => {
      const g = globalThis as any;
      g.asked = [];
      g.e2eMessageBox = (options: any) => { g.asked.push(options.message); return 0; };
    });
    await page.keyboard.press("Escape");
    await expect.poll(() => electronApp.evaluate(() => (globalThis as any).asked)).toEqual(["Close without removing the picture?"]);
    await expect(drawing.getByRole("button", { name: "Remove picture" })).toBeEnabled();
    await confirmNextPrompt(electronApp);
    await drawing.getByRole("button", { name: "Cancel" }).click();
    await expect(drawing).toHaveCount(0);
    await expect(images).toHaveCount(1);
  } finally { await close(electronApp, page); }
});

test("closing the window asks before it throws a drawing away", async () => {
  const { electronApp, page } = await launch();
  try {
    await runCommand(page, "view.storyboard");
    await page.getByRole("button", { name: "New shot" }).click();
    await page.getByRole("button", { name: "Draw", exact: true }).click();
    const drawing = page.getByRole("dialog", { name: "Draw the shot" }), surface = drawing.locator("canvas");
    await expect(surface).toBeVisible();
    const rect = (await surface.boundingBox())!;
    await page.mouse.move(rect.x + 10, rect.y + 30);
    await page.mouse.down();
    await page.mouse.move(rect.x + 90, rect.y + 125, { steps: 5 });
    await page.mouse.up();
    await electronApp.evaluate(({ BrowserWindow }) => {
      const g = globalThis as any;
      g.asked = [];
      g.e2eMessageBox = (options: any) => { g.asked.push(options.message); return 0; };
      BrowserWindow.getAllWindows()[0]!.close();
    });
    await expect.poll(() => electronApp.evaluate(() => (globalThis as any).asked)).toEqual(["Discard this drawing?"]);
    await expect(drawing.getByRole("button", { name: "Undo stroke" })).toBeEnabled();
  } finally { await close(electronApp, page); }
});

test("two clicks on an arrow move the same shot twice, and the keyboard stays with it", async () => {
  const { electronApp, page } = await launch();
  try {
    await page.evaluate(() => {
      const { session } = (window as any).__app;
      session.edit(() => {
        for (const position of [1, 2, 3]) {
          const key = "workbench.shot.S" + position;
          session.doc.meta.set(key, true);
          session.doc.meta.set(key + ".note", "note " + position);
          session.doc.meta.set(key + ".place", { sceneId: "", position });
        }
      });
    });
    await runCommand(page, "view.storyboard");
    const order = () => page.locator("[data-shot]").evaluateAll((shots) => shots.map((shot) => (shot as HTMLElement).dataset.shot).join(" "));
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const box = (await button("Move shot 1 later").boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (const expected of ["S2 S1 S3", "S2 S3 S1", "S2 S3 S1"]) {
      await page.mouse.down();
      await page.mouse.up();
      await expect.poll(order).toBe(expected);
    }
    await expect(button("Move shot 3 earlier")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(button("Move shot 2 earlier")).toBeFocused();
    await page.keyboard.press("Enter");
    expect(await order()).toBe("S1 S2 S3");
    await expect(button("Move shot 1 later")).toBeFocused();

    await button("Remove shot 1").focus();
    await page.keyboard.press("Enter");
    await expect(page.locator('[data-shot="S2"]')).toBeFocused();
  } finally { await close(electronApp, page); }
});

test("a picture dropped on a shot is added, and a file it can't use is explained", async () => {
  const { electronApp, page } = await launch();
  try {
    await runCommand(page, "view.storyboard");
    await page.getByRole("button", { name: "New shot" }).click();
    const drop = (name: string, type: string) => page.evaluate(async ([name, type]) => {
      const canvas = document.createElement("canvas"), files = new DataTransfer(), frame = document.querySelector(".shot-frame")!;
      files.items.add(new File([await new Promise<Blob>((done) => canvas.toBlob((blob) => done(blob!)))], name!, { type: type! }));
      for (const kind of ["dragover", "drop"]) frame.dispatchEvent(new DragEvent(kind, { bubbles: true, cancelable: true, dataTransfer: files }));
    }, [name, type]);
    const picture = page.locator(".shot-frame img");
    await drop("IMG_0001.HEIC", "");
    await expect(page.getByText("This is a HEIC photo.")).toBeVisible();
    await drop("notes.txt", "text/plain");
    await expect(page.getByText("Choose a JPEG, PNG or WebP picture up to 20 MB.")).toBeVisible();
    await expect(picture).toHaveCount(0);
    await drop("frame.png", "image/png");
    await expect(picture).toHaveAttribute("src", /^data:image\/jpeg/);
  } finally { await close(electronApp, page); }
});
