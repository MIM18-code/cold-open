import { expect, test } from "@playwright/test";
import { close, confirmNextPrompt, launch, stubFormatterReadiness } from "./helpers.ts";

type Run = Awaited<ReturnType<typeof launch>>;

async function stubDictation(run: Run): Promise<void> {
  await stubFormatterReadiness(run.electronApp);
  await run.electronApp.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("dictation:model-status");
    ipcMain.handle("dictation:model-status", () => ({
      installed: true, required: false, downloading: false,
      totalBytes: 632_169_729, diskBytes: 632_169_729, license: "cc-by-4.0", licenseUrl: "", provenance: "",
    }));
    ipcMain.removeHandler("dictation:prepare");
    ipcMain.handle("dictation:prepare", () => ({ engine: "parakeet", speechMs: 1 }));
    for (const channel of ["dictation:process", "dictation:format"]) {
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, async (_event, request) => {
        const text = request.text ?? "A dog waits outside.";
        if ((globalThis as any).__holdDictation) await new Promise(resolve => { (globalThis as any).__releaseDictation = resolve; });
        return { takeId: request.takeId, source: request.text ? "text" : "audio", transcript: text,
          elements: [{ type: "action", text, uncertainty: "" }], autoApplyErrors: [], diagnostics: [], warnings: [], commands: [],
          timings: { transcribeMs: 1, formatMs: 1, totalMs: 2 } };
      });
    }
  });
}

async function seed(run: Run): Promise<void> {
  await run.page.evaluate(() => {
    const a = (window as any).__app;
    const id = a.session.script().paragraphs[0].id;
    a.session.edit(() => {
      a.session.doc.setType(id, "action");
      a.session.doc.insertText(id, 0, "Earlier text stays.");
      a.session.doc.insertParagraph(1, { type: "action", runs: [{ text: "The script ends here." }] });
    });
    a.editor.setSelection({ paragraphId: id, offset: 3 });
  });
}

const paragraphs = (run: Run) => run.page.evaluate(() => (window as any).__app.session.script().paragraphs.map((p: any) => p.runs.map((r: any) => r.text).join("")));

test("a second transcript cannot erase a pending take; Insert appends and restores editor focus", async () => {
  const run = await launch();
  try {
    await stubDictation(run);
    await seed(run);
    await run.page.evaluate(() => (window as any).__app.togglePanel("dictation", true));
    const box = run.page.getByLabel("Transcript to format");
    await box.fill("A yellow bird lands on the table.");
    await run.page.getByRole("button", { name: "Format", exact: true }).click();
    await expect(run.page.locator(".dictation-el")).toHaveText("A yellow bird lands on the table.");
    await box.fill("A dog waits outside.");
    await expect(run.page.getByRole("button", { name: "Format", exact: true })).toBeDisabled();
    // The controller also protects a take when invoked by a command or a repeated event.
    await run.page.evaluate(() => (window as any).__dictation.formatText("A dog waits outside."));
    await expect(run.page.locator(".dictation-el")).toHaveText("A yellow bird lands on the table.");
    await run.page.getByRole("button", { name: "Insert 1 element", exact: true }).click();
    expect(await paragraphs(run)).toEqual(["Earlier text stays.", "The script ends here.", "A yellow bird lands on the table."]);
    await expect(run.page.locator(".editor-pm")).toBeFocused();
    await run.page.keyboard.insertText(" More.");
    expect((await paragraphs(run)).at(-1)).toBe("A yellow bird lands on the table. More.");
    await expect(box).toHaveValue("A dog waits outside.");
    await run.page.getByRole("button", { name: "Format", exact: true }).click();
    await run.page.getByRole("button", { name: "Insert 1 element", exact: true }).click();
    expect((await paragraphs(run)).at(-1)).toBe("A dog waits outside.");
  } finally { await close(run.electronApp, run.page); }
});

test("text entered while formatting is in flight survives the result", async () => {
  const run = await launch();
  try {
    await stubDictation(run);
    await run.electronApp.evaluate(() => { (globalThis as any).__holdDictation = true; });
    await run.page.evaluate(() => (window as any).__app.togglePanel("dictation", true));
    const box = run.page.getByLabel("Transcript to format");
    await box.fill("The first take.");
    await run.page.getByRole("button", { name: "Format", exact: true }).click();
    await expect.poll(() => run.electronApp.evaluate(() => !!(globalThis as any).__releaseDictation)).toBe(true);
    await box.fill("The next take.");
    await run.electronApp.evaluate(() => (globalThis as any).__releaseDictation());
    await expect(run.page.locator(".dictation-el")).toHaveText("The first take.");
    await expect(box).toHaveValue("The next take.");
  } finally { await close(run.electronApp, run.page); }
});

test("native takes format into the editor, append repeatedly, and leave each take undoable", async () => {
  const run = await launch(["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"]);
  try {
    await stubDictation(run);
    await seed(run);
    const before = await paragraphs(run);
    const dictation = run.page.getByRole("group", { name: "Dictation", exact: true });
    for (let i = 0; i < 2; i++) {
      await dictation.getByRole("button", { name: "Dictate", exact: true }).click();
      await expect(dictation.getByRole("status")).toContainText("end of script");
      await expect(run.page.locator(".editor-pm")).toBeFocused();
      await run.page.waitForTimeout(1100);
      await dictation.getByRole("button", { name: "Stop", exact: true }).click();
      await expect.poll(() => paragraphs(run)).toEqual([...before, ...Array(i + 1).fill("A dog waits outside.")]);
      await expect(run.page.locator(".dictation")).toHaveCount(0);
      await expect(run.page.locator(".editor-pm")).toBeFocused();
    }
    await run.page.evaluate(() => (window as any).__app.session.undo.undo());
    expect(await paragraphs(run)).toEqual([...before, "A dog waits outside."]);
  } finally { await close(run.electronApp, run.page); }
});

test("highlighted dictation needs review, keeps its original target and refuses a changed source", async () => {
  const run = await launch();
  try {
    await stubDictation(run);
    await seed(run);
    await run.page.evaluate(() => {
      const a = (window as any).__app;
      const id = a.session.script().paragraphs[0].id;
      a.editor.setSelection({ paragraphId: id, offset: 0 }, { paragraphId: id, offset: 19 });
    });
    // Use the same audio-delivery path as Stop, without waiting for the fake microphone in this target test.
    await run.page.evaluate(() => (window as any).__dictation.processAudio(new Uint8Array(), true, true));
    await expect(run.page.getByRole("button", { name: "Replace selected text", exact: true })).toBeVisible();
    expect(await paragraphs(run)).toEqual(["Earlier text stays.", "The script ends here."]);
    await run.page.evaluate(() => {
      const a = (window as any).__app;
      a.editor.setSelection({ paragraphId: a.session.script().paragraphs[1].id, offset: 0 });
    });
    await run.page.getByRole("button", { name: "Replace selected text", exact: true }).click();
    expect(await paragraphs(run)).toEqual(["A dog waits outside.", "The script ends here."]);
    await run.page.evaluate(() => (window as any).__app.session.undo.undo());
    await run.page.evaluate(async () => {
      const a = (window as any).__app;
      const id = a.session.script().paragraphs[0].id;
      a.editor.setSelection({ paragraphId: id, offset: 0 }, { paragraphId: id, offset: 19 });
      await (window as any).__dictation.processAudio(new Uint8Array(), true, true);
      a.session.edit(() => a.session.doc.insertText(id, 0, "New work. "));
    });
    const before = await paragraphs(run);
    await run.page.getByRole("button", { name: "Replace selected text", exact: true }).click();
    expect(await paragraphs(run)).toEqual(before);
    await expect(run.page.locator(".dictation-el")).toHaveText("A dog waits outside.");
  } finally { await close(run.electronApp, run.page); }
});

test("holding Space to talk stops on release and delivers to the editor", async () => {
  const run = await launch(["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"]);
  try {
    await stubDictation(run);
    await seed(run);
    await run.page.evaluate(async () => {
      const a = (window as any).__app;
      await a.setSetting("dictation.mode", "push");
      a.togglePanel("dictation", true);
    });
    const mic = run.page.locator(".dictation-mic");
    await mic.focus();
    await run.page.keyboard.down("Space");
    await expect(mic).toHaveAttribute("aria-pressed", "true");
    await expect(mic).toBeFocused();
    await run.page.waitForTimeout(1100);
    await run.page.keyboard.up("Space");
    await expect.poll(() => paragraphs(run)).toEqual(["Earlier text stays.", "The script ends here.", "A dog waits outside."]);
    await expect(mic).toHaveAttribute("aria-pressed", "false");
    await expect(run.page.locator(".editor-pm")).toBeFocused();
  } finally { await close(run.electronApp, run.page); }
});

test("an uncertain native take stays in review and a document switch cancels an active recording", async () => {
  const run = await launch(["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"]);
  try {
    await stubDictation(run);
    await seed(run);
    await run.electronApp.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler("dictation:process");
      ipcMain.handle("dictation:process", (_event, request) => ({ takeId: request.takeId, source: "audio", transcript: "A dog waits outside.",
        elements: [{ type: "action", text: "A cat waits outside.", uncertainty: "" }], autoApplyErrors: ["Wording changed"],
        diagnostics: [], warnings: [], commands: [], timings: { transcribeMs: 1, formatMs: 1, totalMs: 2 } }));
    });
    await run.page.evaluate(() => (window as any).__dictation.processAudio(new Uint8Array(), true, true));
    expect(await paragraphs(run)).toEqual(["Earlier text stays.", "The script ends here."]);
    await expect(run.page.getByRole("button", { name: "Insert 1 element", exact: true })).toBeVisible();
    await confirmNextPrompt(run.electronApp);
    await run.page.getByRole("button", { name: "Discard", exact: true }).click();
    await run.page.evaluate(() => (window as any).__dictation.toggleRecording());
    await expect.poll(() => run.page.evaluate(() => (window as any).__dictation.store.state.phase)).toBe("recording");
    await run.page.evaluate(() => {
      const a = (window as any).__app;
      a.setSession(a.session.constructor.untitled());
    });
    expect(await run.page.evaluate(() => (window as any).__dictation.store.state.phase)).toBe("idle");
    expect(await paragraphs(run)).toEqual([""]);
    await expect(run.page.locator(".dictation-el")).toHaveCount(0);
  } finally { await close(run.electronApp, run.page); }
});

test("Go to End gives Wispr Flow a caret at the end and Format Draft formats only a highlight", async () => {
  const run = await launch();
  try {
    await stubDictation(run);
    await seed(run);
    await run.page.getByRole("button", { name: "Go to end", exact: true }).click();
    await expect(run.page.locator(".editor-pm")).toBeFocused();
    await run.page.keyboard.insertText(" A dog waits outside.");
    expect(await paragraphs(run)).toEqual(["Earlier text stays.", "The script ends here. A dog waits outside."]);
    await run.page.evaluate(() => {
      const a = (window as any).__app;
      const id = a.session.script().paragraphs.at(-1).id;
      a.editor.setSelection({ paragraphId: id, offset: 22 }, { paragraphId: id, offset: 42 });
    });
    await run.page.keyboard.press("Meta+Shift+Enter");
    await expect.poll(() => paragraphs(run)).toEqual(["Earlier text stays.", "The script ends here. ", "A dog waits outside."]);
    await expect(run.page.locator(".editor-pm")).toBeFocused();
  } finally { await close(run.electronApp, run.page); }
});

test("a silent recording reveals its error, and Stop still works after switching views", async () => {
  const run = await launch(["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"]);
  try {
    await stubDictation(run);
    await seed(run);
    await run.page.evaluate(() => {
      // Feed the real recorder a silent stream without opening a real microphone.
      navigator.mediaDevices.getUserMedia = async () => {
        const context = new AudioContext();
        const oscillator = context.createOscillator();
        const mute = context.createGain();
        mute.gain.value = 0;
        oscillator.connect(mute);
        const destination = context.createMediaStreamDestination();
        mute.connect(destination);
        oscillator.start();
        void context.resume();
        (window as any).__silentContext = context;
        return destination.stream;
      };
    });
    await run.page.getByRole("button", { name: "Dictate", exact: true }).click();
    await expect.poll(() => run.page.evaluate(() => (window as any).__dictation.store.state.seconds)).toBeGreaterThan(0.5);
    await run.page.evaluate(() => (window as any).__app.setView("cards"));
    await run.page.evaluate(() => (window as any).__app.runCommand("dictation.toggle"));
    await expect(run.page.locator(".dictation-error")).toContainText("The recording is silent");
    expect(await paragraphs(run)).toEqual(["Earlier text stays.", "The script ends here."]);
    expect(await run.page.evaluate(() => (window as any).__dictation.store.state.phase)).toBe("idle");
    await run.page.evaluate(() => (window as any).__silentContext.close());
  } finally { await close(run.electronApp, run.page); }
});

test("a direct take with slips formats cleanly without CHECK notes and leaves the caret ready to write", async () => {
  const run = await launch();
  try {
    await stubDictation(run);
    await seed(run);
    await run.electronApp.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler("dictation:process");
      ipcMain.handle("dictation:process", (_event, request) => ({
        takeId: request.takeId, source: "audio", transcript: "Interior, Maya's bedroom. Says, get out.",
        elements: [
          { type: "sceneHeading", text: "INT. MAYA'S BEDROOM", uncertainty: "Time of day not specified." },
          { type: "character", text: "UNKNOWN", uncertainty: "" },
          { type: "dialogue", text: "Get out.", uncertainty: "" },
        ],
        autoApplyErrors: [],
        diagnostics: [
          { code: "uncertain", severity: "warning", elementIndex: 0, message: "Time of day not specified." },
          { code: "unknown_speaker", severity: "error", elementIndex: 1, message: "This line has no speaker. Put the character's name in the cue." },
        ],
        warnings: [], commands: [], timings: { transcribeMs: 1, formatMs: 1, totalMs: 2 },
      }));
    });
    await run.page.evaluate(() => (window as any).__dictation.processAudio(new Uint8Array(), true, true));
    await expect.poll(() => run.page.evaluate(() => (window as any).__app.session.script().paragraphs.map((p: any) => [p.type, p.runs.map((r: any) => r.text).join("")])))
      .toEqual([
        ["action", "Earlier text stays."],
        ["action", "The script ends here."],
        ["sceneHeading", "INT. MAYA'S BEDROOM"],
        ["character", "UNKNOWN"],
        ["dialogue", "Get out."],
      ]);
    await expect(run.page.getByText("Inserted 3 screenplay elements. Undo restores the previous draft.", { exact: true })).toBeVisible();
    await expect(run.page.getByText(/marked CHECK/)).toHaveCount(0);
    await expect(run.page.locator(".editor-pm")).toBeFocused();
    await run.page.keyboard.insertText(" Now.");
    expect(await run.page.evaluate(() => (window as any).__app.session.script().paragraphs.map((p: any) => [p.type, p.runs.map((r: any) => r.text).join("")])))
      .toEqual([
        ["action", "Earlier text stays."],
        ["action", "The script ends here."],
        ["sceneHeading", "INT. MAYA'S BEDROOM"],
        ["character", "UNKNOWN"],
        ["dialogue", "Get out. Now."],
      ]);
    // The message goes with the take, and not with the typing after it.
    const message = run.page.getByText(/^Inserted 3 screenplay elements/);
    await run.page.keyboard.press("Meta+z");
    await expect(message).toBeVisible();
    await run.page.keyboard.press("Meta+z");
    await expect(message).toHaveCount(0, { timeout: 1000 });
  } finally { await close(run.electronApp, run.page); }
});

test("a take that finishes while the writer types elsewhere leaves their words and caret alone, and Show finds it", async () => {
  const run = await launch();
  try {
    await stubDictation(run);
    await seed(run);
    const { page } = run;
    const caretAt = (index: number) => page.evaluate((i) => {
      const a = (window as any).__app, p = a.session.script().paragraphs.at(i);
      a.editor.setSelection({ paragraphId: p.id, offset: p.runs.map((r: any) => r.text).join("").length });
      a.editor.focus();
    }, index);
    const take = async (typed: () => Promise<void>) => {
      await run.electronApp.evaluate(() => { (globalThis as any).__holdDictation = true; (globalThis as any).__releaseDictation = null; });
      const done = page.evaluate(() => (window as any).__dictation.processAudio(new Uint8Array(), true, true));
      await expect.poll(() => run.electronApp.evaluate(() => !!(globalThis as any).__releaseDictation)).toBe(true);
      await typed();
      await run.electronApp.evaluate(() => (globalThis as any).__releaseDictation());
      await done;
    };
    await take(async () => { await caretAt(0); await page.keyboard.type(" She wai"); });
    await expect(page.locator(".editor-pm")).toBeFocused();
    await page.keyboard.type("ts here.");
    expect(await paragraphs(run)).toEqual(["Earlier text stays. She waits here.", "The script ends here.", "A dog waits outside."]);
    const notice = page.locator(".toast", { hasText: "Dictation inserted." });
    await notice.getByRole("button", { name: "Show" }).click();
    await expect(notice).toHaveCount(0);
    await expect(page.locator(".editor-pm")).toBeFocused();
    await page.keyboard.type(" It barks.");
    expect((await paragraphs(run)).at(-1)).toBe("A dog waits outside. It barks.");

    // The writer has just started a line of their own at the end: the take goes above it.
    await take(async () => { await caretAt(-1); await page.keyboard.press("Enter"); });
    await page.keyboard.type("Mine.");
    expect((await paragraphs(run)).slice(-3)).toEqual(["A dog waits outside. It barks.", "A dog waits outside.", "Mine."]);

    // The same before END OF ACT, on an empty line that was there all along.
    const last = (await paragraphs(run)).length;
    await page.evaluate((at) => {
      const { session } = (window as any).__app;
      session.edit(() => { session.doc.insertParagraph(at, { type: "action" }); session.doc.insertParagraph(at + 1, { type: "endOfAct", runs: [{ text: "END OF ACT" }] }); });
    }, last);
    await caretAt(0);
    await take(() => caretAt(-2));
    await page.keyboard.type("Mine too.");
    expect((await paragraphs(run)).slice(-4)).toEqual(["Mine.", "A dog waits outside.", "Mine too.", "END OF ACT"]);

    // Typing in another field keeps the keyboard there.
    await take(async () => {
      await page.evaluate(() => (window as any).__app.togglePanel("assistant", true));
      await page.getByLabel("Ask about the script").fill("Who is");
    });
    await page.keyboard.type(" June?");
    await expect(page.getByLabel("Ask about the script")).toHaveValue("Who is June?");
    await expect(notice).toBeVisible();
  } finally { await close(run.electronApp, run.page); }
});

test("a Format Draft result that needs review waits for the writer, and no key they are typing answers it", async () => {
  const run = await launch();
  try {
    await stubDictation(run);
    await seed(run);
    const { page } = run;
    await run.electronApp.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler("dictation:format");
      ipcMain.handle("dictation:format", async (_event, request) => {
        await new Promise(resolve => { (globalThis as any).__releaseDictation = resolve; });
        return { takeId: request.takeId, source: "text", transcript: request.text, elements: [{ type: "transition", text: "CUT TO:", uncertainty: "" }],
          autoApplyErrors: ["Wording changed"], diagnostics: [], warnings: [], commands: [], timings: { transcribeMs: 0, formatMs: 1, totalMs: 1 } };
      });
    });
    const caret = (index: number, offset: number) => page.evaluate(([i, at]) => {
      const a = (window as any).__app;
      a.editor.setSelection({ paragraphId: a.session.script().paragraphs[i!].id, offset: at });
      a.editor.focus();
    }, [index, offset]);
    const release = async () => {
      await expect.poll(() => run.electronApp.evaluate(() => !!(globalThis as any).__releaseDictation)).toBe(true);
      await run.electronApp.evaluate(() => { (globalThis as any).__releaseDictation(); (globalThis as any).__releaseDictation = null; });
    };
    await caret(0, 3);
    await page.keyboard.press("Meta+Shift+Enter");
    await caret(1, 21);
    await page.keyboard.type(" Or");
    await release();
    const notice = page.locator(".toast", { hasText: "Format Draft is ready to review." });
    await expect(notice).toBeVisible();
    await page.keyboard.type(" does it?");
    await page.keyboard.press("Space");
    expect(await paragraphs(run)).toEqual(["Earlier text stays.", "The script ends here. Or does it? "]);
    await notice.getByRole("button", { name: "Review" }).click();
    const dialog = page.getByRole("dialog", { name: "Review Draft Formatting" });
    await expect(dialog.locator(".draft-format-review")).toBeFocused();
    await page.keyboard.press("Space");
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Apply formatting" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator(".editor-pm")).toBeFocused();
    await page.keyboard.type("Yes.");
    expect(await paragraphs(run)).toEqual(["CUT TO:", "The script ends here. Or does it? Yes."]);
    await expect(page.locator(".toast", { hasText: "Formatted 1 screenplay element." }).getByRole("button", { name: "Show" })).toBeVisible();

    // With the caret still on the passage, the review opens by itself, and Space still answers nothing.
    await caret(1, 4);
    await page.keyboard.press("Meta+Shift+Enter");
    await release();
    await expect(dialog.locator(".draft-format-review")).toBeFocused();
    await page.keyboard.press("Space");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Keep original" }).click();
    expect((await paragraphs(run)).at(-1)).toBe("The script ends here. Or does it? Yes.");
  } finally { await close(run.electronApp, run.page); }
});
