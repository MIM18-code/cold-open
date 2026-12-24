// Index cards: the synopsis or the opening action on each card, and AI summaries written as synopses. The AI is a
// stub in the main process; requests can be answered at once or held until the test releases them.
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { close, launch, runCommand } from "./helpers.ts";

/** Replace the AI channels with a stub. Answers say which scene they summarize: "Summary: <heading> in brief." */
async function stubAi(electronApp: ElectronApplication): Promise<void> {
  await electronApp.evaluate(({ ipcMain }) => {
    const state = { provider: "ollama", ready: true, hold: false, answer: "", active: 0, maxActive: 0, requests: [] as any[], cancelled: [] as string[], held: [] as (() => void)[] };
    (globalThis as any).__cards = state;
    for (const channel of ["ai:status", "ai:start", "ai:cancel"]) ipcMain.removeHandler(channel);
    ipcMain.handle("ai:status", () => ({ encryption: true, providers: [{ provider: state.provider, ready: state.ready }],
      active: { provider: state.provider, model: "", contextChars: 36000 }, chatgpt: { available: false, signedIn: false, pending: false } }));
    ipcMain.handle("ai:start", (event, request) => {
      state.requests.push(request);
      state.active++;
      state.maxActive = Math.max(state.maxActive, state.active);
      const heading = String(request.messages[0].content).split("\n")[0];
      const answer = () => {
        if (state.cancelled.includes(request.id)) return;
        state.active--;
        if (!event.sender.isDestroyed()) event.sender.send("ai:event", { id: request.id, type: "done", text: state.answer || `Summary: ${heading} in brief.` });
      };
      if (state.hold) state.held.push(answer);
      else setTimeout(answer, 150);
      return { id: request.id, provider: "ollama", model: "fixture" };
    });
    ipcMain.handle("ai:cancel", (_event, id) => {
      if (!state.cancelled.includes(id)) { state.cancelled.push(id); state.active--; }
    });
  });
}

/** What the stub has seen: requests, cancelled request IDs and the most requests open at once. */
const seen = (electronApp: ElectronApplication) => electronApp.evaluate(() => {
  const { requests, cancelled, maxActive } = (globalThis as any).__cards;
  return { requests: requests as any[], cancelled: cancelled as string[], maxActive: maxActive as number };
});

async function setAi(electronApp: ElectronApplication, change: Record<string, unknown>): Promise<void> {
  await electronApp.evaluate(({ BrowserWindow }, next) => {
    Object.assign((globalThis as any).__cards, next);
    for (const window of BrowserWindow.getAllWindows()) window.webContents.send("ai:status-changed");
  }, change);
}

async function release(electronApp: ElectronApplication): Promise<void> {
  await electronApp.evaluate(() => {
    const state = (globalThis as any).__cards;
    for (const answer of state.held.splice(0)) answer();
  });
}

const HEADINGS = ["EXT. HARBOR - NIGHT", "INT. ENGINE ROOM - NIGHT", "EXT. DECK - NIGHT", "INT. CABIN - NIGHT", "EXT. PIER - DAWN", "INT. BRIDGE - DAWN"];

async function loadScript(page: Page): Promise<void> {
  await page.evaluate((headings) => {
    const app = (window as any).__app;
    const paragraphs = [
      { id: "s1", sceneId: "s1", type: "sceneHeading", runs: [{ text: headings[0] }] },
      { id: "y1", type: "synopsis", runs: [{ text: "Dana runs for the last ferry." }] },
      { id: "a1", type: "action", runs: [{ text: "Rain on the windshield." }] },
      { id: "s2", sceneId: "s2", type: "sceneHeading", runs: [{ text: headings[1] }] },
      { id: "c2", type: "character", runs: [{ text: "MILO" }] },
      { id: "d2", type: "dialogue", runs: [{ text: "You're late." }] },
      { id: "a2", type: "action", runs: [{ text: "Pipes sweat. " }, { text: "PRIVATE NOTE", note: true }, { text: "Milo taps a gauge." }] },
      { id: "t2", type: "transition", runs: [{ text: "CUT TO:" }] },
      { id: "s3", sceneId: "s3", type: "sceneHeading", runs: [{ text: headings[2] }] },
      { id: "a3", type: "action", runs: [{ text: "Wind. A girl in a yellow raincoat presses her face to the railing." }] },
      { id: "s4", sceneId: "s4", type: "sceneHeading", runs: [{ text: headings[3] }] },
      { id: "s5", sceneId: "s5", type: "sceneHeading", runs: [{ text: headings[4] }] },
      { id: "a5", type: "action", runs: [{ text: "Gulls over the pier." }] },
      { id: "s6", sceneId: "s6", type: "sceneHeading", runs: [{ text: headings[5] }] },
      { id: "a6", type: "action", runs: [{ text: "Vega takes the wheel." }] },
    ];
    app.session.edit(() => app.session.doc.load({ titlePage: [], paragraphs }));
    app.session.undo.clear();
  }, HEADINGS);
}

/** "type:text" for each paragraph, as the document holds them. */
const rows = (page: Page) => page.evaluate(() => (window as any).__app.session.script().paragraphs
  .map((p: any) => `${p.type}:${p.runs.map((r: any) => r.text).join("")}`) as string[]);
const synopsisAfter = async (page: Page, heading: string) => {
  const list = await rows(page);
  const next = list[list.indexOf(`sceneHeading:${heading}`) + 1] ?? "";
  return next.startsWith("synopsis:") ? next.slice("synopsis:".length) : "";
};
const card = (page: Page, id: string) => page.locator(`.cards-card[data-scene-id="${id}"]`);

test("cards show the synopsis or the opening action, and AI summaries fill synopses without replacing them", async () => {
  // A long walk through every summary path; on a busy machine it needs more than the default minute.
  test.setTimeout(120_000);
  const { electronApp, page } = await launch();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await stubAi(electronApp);
    await loadScript(page);
    await page.evaluate(() => (window as any).__app.setView("cards"));
    await expect(page.locator(".cards-card")).toHaveCount(6);

    // A synopsis shows in the field; without one, the opening action shows in grey, never dialogue, cues, transitions or notes.
    await expect(card(page, "s1").locator("textarea")).toHaveValue("Dana runs for the last ferry.");
    await expect(card(page, "s1").locator(".cards-preview")).toHaveCount(0);
    await expect(card(page, "s2").locator(".cards-preview")).toHaveText("Pipes sweat. Milo taps a gauge.");
    await expect(card(page, "s4").locator(".cards-preview")).toHaveCount(0);
    // The preview is drawn over the field, and typing hides it.
    // A click on the grey text lands in the synopsis field underneath.
    await card(page, "s3").locator(".cards-preview").click({ force: true });
    await expect(card(page, "s3").locator("textarea")).toBeFocused();
    await expect(card(page, "s3").locator(".cards-preview")).toBeHidden();
    await page.keyboard.press("Escape");

    // Summarize: only on cards without a synopsis and with text to summarize.
    await expect(page.getByRole("button", { name: "Summarize scene 1" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Summarize scene 4" })).toHaveCount(0);
    await page.getByRole("button", { name: "Summarize scene 2" }).click();
    await expect.poll(() => synopsisAfter(page, HEADINGS[1]!)).toBe(`${HEADINGS[1]} in brief.`);
    await expect(card(page, "s2").locator(".cards-preview")).toHaveCount(0);
    const [request] = (await seen(electronApp)).requests;
    expect(request.system).toMatch(/one or two plain sentences/);
    expect(request.messages[0].content).toBe(`${HEADINGS[1]}\n\nMILO\nYou're late.\n\nPipes sweat. Milo taps a gauge.\n\nCUT TO:`);
    // One Undo removes it.
    await page.evaluate(() => (window as any).__app.session.undo.undo());
    await expect.poll(() => synopsisAfter(page, HEADINGS[1]!)).toBe("");

    // A card with a synopsis offers Rewrite only behind its menu.
    await page.getByRole("button", { name: "Summary options for scene 1" }).click();
    await page.getByRole("menuitem", { name: "Rewrite synopsis" }).click();
    await expect.poll(() => synopsisAfter(page, HEADINGS[0]!)).toBe(`${HEADINGS[0]} in brief.`);
    await page.evaluate(() => (window as any).__app.session.undo.undo());
    await expect.poll(() => synopsisAfter(page, HEADINGS[0]!)).toBe("Dana runs for the last ferry.");

    // A synopsis typed while its summary is on the way is kept.
    await setAi(electronApp, { hold: true });
    await page.getByRole("button", { name: "Summarize scene 5" }).click();
    await expect(card(page, "s5").getByRole("status")).toHaveText(/Summarizing/);
    await card(page, "s5").locator("textarea").fill("Dawn. The ferry is home.");
    await card(page, "s5").locator("textarea").blur();
    await expect.poll(() => synopsisAfter(page, HEADINGS[4]!)).toBe("Dawn. The ferry is home.");
    await release(electronApp);
    await expect(page.locator(".toast-message", { hasText: /got a synopsis while the summary was being written, so that synopsis was kept/ })).toBeVisible();
    expect(await synopsisAfter(page, HEADINGS[4]!)).toBe("Dawn. The ferry is home.");

    // Summarize all, cancelled: nothing is written.
    const before = (await seen(electronApp)).requests.length;
    await page.getByRole("button", { name: "Summarize all cards" }).click();
    await expect(page.locator(".cards-batch")).toContainText("Summarized 0 of 3");
    await expect.poll(async () => (await seen(electronApp)).requests.length).toBe(before + 2);
    await page.locator(".cards-batch").getByRole("button", { name: "Cancel" }).click();
    await expect(page.locator(".cards-batch")).toHaveCount(0);
    expect((await seen(electronApp)).cancelled).toHaveLength(2);
    await release(electronApp);
    await page.waitForTimeout(300);
    expect(await synopsisAfter(page, HEADINGS[1]!)).toBe("");

    // Summarize all fills only the cards without a synopsis, two requests at a time, one Undo step per scene.
    await setAi(electronApp, { hold: false, maxActive: 0, active: 0 });
    await page.getByRole("button", { name: "Summarize all cards" }).click();
    await expect(page.locator(".toast-message", { hasText: "Summarized 3 cards." })).toBeVisible({ timeout: 15_000 });
    expect((await seen(electronApp)).maxActive).toBe(2);
    for (const index of [1, 2, 5]) expect(await synopsisAfter(page, HEADINGS[index]!)).toBe(`${HEADINGS[index]} in brief.`);
    expect(await synopsisAfter(page, HEADINGS[0]!)).toBe("Dana runs for the last ferry.");
    expect(await synopsisAfter(page, HEADINGS[4]!)).toBe("Dawn. The ferry is home.");
    expect(await synopsisAfter(page, HEADINGS[3]!)).toBe("");
    await page.evaluate(() => (window as any).__app.session.undo.undo());
    await expect.poll(async () => (await rows(page)).filter((r) => r.endsWith(" in brief.")).length).toBe(2);
    await expect(page.getByRole("button", { name: "Summarize all cards" })).toBeEnabled();

    // A numbered draft with locked scene numbers and locked pages, in Revision Mode, still takes a summary. A synopsis
    // never prints, so numbers, locks and pages stay as they were; Revision Mode marks it as it marks a typed synopsis.
    await runCommand(page, "structure.numberScenes");
    await runCommand(page, "revisions.lockScenes");
    await runCommand(page, "revisions.lockPages");
    await runCommand(page, "revisions.mode");
    const production = () => page.evaluate(() => {
      const app = (window as any).__app;
      return {
        numbers: app.session.script().paragraphs.filter((p: any) => p.type === "sceneHeading").map((p: any) => p.sceneNumber),
        numbersLocked: app.session.doc.meta.get("sceneNumbersLocked"),
        locks: JSON.stringify(app.session.doc.meta.get("pageLocks")),
        pages: [...document.querySelectorAll(".cards-card .structure-length")].map((e) => e.textContent),
      };
    });
    const locked = await production();
    expect(locked.numbers).toEqual(["1", "2", "3", "4", "5", "6"]);
    expect(locked.numbersLocked).toBe(true);
    expect(JSON.parse(locked.locks).pages.length).toBeGreaterThan(0);
    // The batch finishes in any order, so Undo took back one of these three; summarize that one again.
    let empty = 0;
    for (const index of [1, 2, 5]) if (!(await synopsisAfter(page, HEADINGS[index]!))) empty = index + 1;
    await page.getByRole("button", { name: `Summarize scene ${empty}` }).click();
    await expect.poll(async () => (await rows(page)).filter((r) => r.endsWith(" in brief.")).length).toBe(3);
    await page.waitForTimeout(300);
    expect(await production()).toEqual(locked);
    const marked = () => page.evaluate(() => (window as any).__app.session.script().paragraphs
      .filter((p: any) => p.type === "synopsis" && p.runs.some((r: any) => r.fdx?.RevisionID && r.fdx.RevisionID !== "0"))
      .map((p: any) => p.runs.map((r: any) => r.text).join("")) as string[]);
    expect(await marked()).toHaveLength(1);
    expect((await marked())[0]).toMatch(/ in brief\.$/);
    // A synopsis typed on a card is marked the same way.
    await card(page, "s4").locator("textarea").fill("Typed by hand.");
    await card(page, "s4").locator("textarea").blur();
    await expect.poll(async () => (await marked()).includes("Typed by hand.")).toBe(true);
    // One Undo takes back the typed synopsis, the next the summary with its marks.
    await page.evaluate(() => (window as any).__app.session.undo.undo());
    await page.evaluate(() => (window as any).__app.session.undo.undo());
    await expect.poll(async () => (await rows(page)).filter((r) => r.endsWith(" in brief.")).length).toBe(2);
    expect(await marked()).toEqual([]);
    await runCommand(page, "revisions.mode");

    // Read-only: no AI controls.
    await page.evaluate(() => (window as any).__app.session.setReadOnly(true));
    await expect(page.locator(".cards-ai")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Summarize all cards" })).toHaveCount(0);
    await page.evaluate(() => (window as any).__app.session.setReadOnly(false));
    await expect(page.getByRole("button", { name: "Summarize all cards" })).toHaveCount(1);

    // No AI provider set up: no AI controls either.
    await setAi(electronApp, { ready: false });
    await expect(page.getByRole("button", { name: "Summarize all cards" })).toHaveCount(0);
    await expect(page.locator(".cards-ai")).toHaveCount(0);
    await expect(card(page, "s2").locator(".cards-preview")).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    await close(electronApp, page);
  }
});

test("summaries share two request slots, keep a synopsis typed while a card waits, and drop a summary whose scene changed", async () => {
  const { electronApp, page } = await launch();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await stubAi(electronApp);
    await loadScript(page);
    await page.evaluate(() => (window as any).__app.setView("cards"));
    await expect(page.locator(".cards-card")).toHaveCount(6);
    await setAi(electronApp, { hold: true });
    const requests = async () => (await seen(electronApp)).requests;

    // Two clicks before the card redraws send one request.
    await page.evaluate(() => {
      const button = document.querySelector<HTMLButtonElement>('[aria-label="Summarize scene 2"]')!;
      button.click();
      button.click();
    });
    await expect.poll(async () => (await requests()).length).toBe(1);
    await expect(card(page, "s2").getByRole("status")).toHaveText(/Summarizing/);

    // Summarize all shares the limit of two with the card's request: one more goes out, the others wait.
    await page.getByRole("button", { name: "Summarize all cards" }).click();
    await expect(page.locator(".cards-batch")).toContainText("Summarized 0 of 3");
    await expect.poll(async () => (await requests()).length).toBe(2);
    await page.waitForTimeout(300);
    expect(await requests()).toHaveLength(2);
    await expect(card(page, "s5").getByRole("status")).toHaveText(/Waiting/);
    await expect(card(page, "s6").getByRole("status")).toHaveText(/Waiting/);

    // A synopsis typed on a waiting card is kept, and its scene is never sent.
    await card(page, "s5").locator("textarea").fill("Typed while waiting.");
    await card(page, "s5").locator("textarea").blur();
    await expect.poll(() => synopsisAfter(page, HEADINGS[4]!)).toBe("Typed while waiting.");

    // The provider stops being ready mid-request: progress and Cancel stay.
    await setAi(electronApp, { ready: false });
    await expect(page.locator(".cards-batch")).toContainText("Summarized 0 of 3");
    await expect(page.getByRole("button", { name: "Cancel summary of scene 2" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Summarize all cards" })).toHaveCount(0);
    await setAi(electronApp, { ready: true });

    await release(electronApp);
    await expect.poll(async () => (await requests()).length).toBe(3);
    await release(electronApp);
    await expect(page.locator(".toast-message", { hasText: "Summarized 2 cards. Left 1 card unchanged because the scene or synopsis changed." })).toBeVisible();
    for (const index of [1, 2, 5]) expect(await synopsisAfter(page, HEADINGS[index]!)).toBe(`${HEADINGS[index]} in brief.`);
    expect(await synopsisAfter(page, HEADINGS[4]!)).toBe("Typed while waiting.");
    expect((await requests()).some((r) => String(r.messages[0].content).startsWith(HEADINGS[4]!))).toBe(false);
    expect((await seen(electronApp)).maxActive).toBe(2);

    // A scene split while its summary is on the way: the summary describes text that moved, so it is dropped.
    await page.getByRole("button", { name: "Summary options for scene 6" }).click();
    await page.getByRole("menuitem", { name: "Rewrite synopsis" }).click();
    await expect.poll(async () => (await requests()).length).toBe(4);
    await page.evaluate(() => {
      const { session } = (window as any).__app;
      session.edit(() => session.doc.insertParagraph(session.doc.indexOf("a6"), { type: "sceneHeading", runs: [{ text: "INT. WHEELHOUSE - DAWN" }] }));
    });
    await release(electronApp);
    await expect(page.locator(".toast-message", { hasText: "The scene changed while its summary was being written, so the summary was dropped." })).toBeVisible();
    expect(await synopsisAfter(page, HEADINGS[5]!)).toBe(`${HEADINGS[5]} in brief.`);
    expect(await synopsisAfter(page, "INT. WHEELHOUSE - DAWN")).toBe("");
    expect(errors).toEqual([]);
  } finally {
    await close(electronApp, page);
  }
});

test("scene text leaves this Mac only after one question, also for Ollama on another computer", async () => {
  const { electronApp, page } = await launch();
  try {
    await stubAi(electronApp);
    await electronApp.evaluate(() => {
      (globalThis as any).asked = [];
      (globalThis as any).e2eMessageBox = (options: { message: string }) => ((globalThis as any).asked.push(options.message), 0);
    });
    const asked = () => electronApp.evaluate(() => (globalThis as any).asked as string[]);
    await loadScript(page);
    await page.evaluate(() => (window as any).__app.setView("cards"));
    await setAi(electronApp, { provider: "anthropic" });
    await expect(page.getByRole("button", { name: "Summarize scene 2" })).toBeVisible();
    // Two cards asked at once share one question.
    await page.evaluate(() => {
      for (const n of [2, 3]) document.querySelector<HTMLButtonElement>(`[aria-label="Summarize scene ${n}"]`)!.click();
    });
    await expect.poll(async () => (await seen(electronApp)).requests.length).toBe(2);
    expect(await asked()).toEqual(["Summarize scenes with Claude?"]);

    // Ollama at another address is not this Mac.
    await page.evaluate(() => (window as any).__app.setSetting("ai.ollama.endpoint", "http://192.168.1.20:11434"));
    await setAi(electronApp, { provider: "ollama" });
    await page.getByRole("button", { name: "Summarize scene 5" }).click();
    await expect.poll(async () => (await seen(electronApp)).requests.length).toBe(3);
    expect(await asked()).toEqual(["Summarize scenes with Claude?", "Summarize scenes with Ollama at 192.168.1.20?"]);

    // Ollama on this Mac sends without asking.
    await page.evaluate(() => (window as any).__app.setSetting("ai.ollama.endpoint", "http://localhost:11434"));
    await page.getByRole("button", { name: "Summarize scene 6" }).click();
    await expect.poll(async () => (await seen(electronApp)).requests.length).toBe(4);
    expect(await asked()).toHaveLength(2);
  } finally {
    // Answering 0 everywhere would also choose Save when the window closes.
    await electronApp.evaluate(() => { delete (globalThis as any).e2eMessageBox; }).catch(() => undefined);
    await close(electronApp, page);
  }
});

test("cards waiting their turn ask again when the Ollama address changes, and say no stops Summarize all", async () => {
  const { electronApp, page } = await launch();
  try {
    await stubAi(electronApp);
    await electronApp.evaluate(() => {
      (globalThis as any).asked = [];
      (globalThis as any).e2eMessageBox = (options: { message: string }) => ((globalThis as any).asked.push(options.message), 1);
    });
    const asked = () => electronApp.evaluate(() => (globalThis as any).asked as string[]);
    const requests = async () => (await seen(electronApp)).requests;
    await page.evaluate(() => (window as any).__app.setSetting("ai.ollama.endpoint", "http://localhost:11434"));
    await loadScript(page);
    await page.evaluate(() => (window as any).__app.setView("cards"));
    await setAi(electronApp, { hold: true });

    // Ollama on this Mac: two scenes go out at once, each naming the address, and two wait.
    await page.getByRole("button", { name: "Summarize all cards" }).click();
    await expect.poll(async () => (await requests()).length).toBe(2);
    expect((await requests()).map((r) => r.ollamaEndpoint)).toEqual(["http://localhost:11434", "http://localhost:11434"]);
    expect(await asked()).toEqual([]);

    // The address moves to another computer while two cards wait. Their turn asks first, once, and No stops the batch.
    await page.evaluate(() => (window as any).__app.setSetting("ai.ollama.endpoint", "http://192.168.1.20:11434"));
    await release(electronApp);
    await expect.poll(asked).toEqual(["Summarize scenes with Ollama at 192.168.1.20?"]);
    await expect(page.locator(".cards-batch")).toHaveCount(0);
    await page.waitForTimeout(300);
    expect(await requests()).toHaveLength(2);
    expect(await asked()).toHaveLength(1);
  } finally {
    await electronApp.evaluate(() => { delete (globalThis as any).e2eMessageBox; }).catch(() => undefined);
    await close(electronApp, page);
  }
});

test("closing the window with a summary on the way cancels it and closes at once", async () => {
  const { electronApp, page } = await launch();
  let closed = false;
  try {
    await stubAi(electronApp);
    await loadScript(page);
    await page.evaluate(() => (window as any).__app.setView("cards"));
    await setAi(electronApp, { hold: true });
    await page.getByRole("button", { name: "Summarize scene 2" }).click();
    await expect.poll(async () => (await seen(electronApp)).requests.length).toBe(1);
    const { id } = (await seen(electronApp)).requests[0];
    await page.evaluate(() => ((window as any).__app.session.dirty = false));
    // The answer comes in while the window closes: the close's backup cleanup lets it through and waits a moment.
    // Written then, it would count as an edit made during the close and keep the window open.
    await electronApp.evaluate(({ BrowserWindow, ipcMain }) => {
      ipcMain.removeHandler("files:remove-autosave");
      ipcMain.handle("files:remove-autosave", async () => {
        for (const answer of (globalThis as any).__cards.held.splice(0)) answer();
        await new Promise((resolve) => setTimeout(resolve, 1000));
      });
      const window = BrowserWindow.getAllWindows()[0]!;
      (globalThis as any).windowClosed = false;
      window.once("closed", () => ((globalThis as any).windowClosed = true));
      window.close();
    });
    await expect.poll(() => electronApp.evaluate(() => (globalThis as any).windowClosed as boolean), { timeout: 15_000 }).toBe(true);
    closed = true;
    expect((await seen(electronApp)).cancelled).toContain(id);
  } finally {
    if (closed) await electronApp.close();
    else await close(electronApp, page);
  }
});

/** Screenshots for checking the cards by eye: SCREENPLAY_SCREENSHOTS=/tmp/shots npx playwright test e2e/cards-summaries.spec.ts */
test("screenshots of the cards with previews and a summary", async () => {
  const out = process.env.SCREENPLAY_SCREENSHOTS;
  test.skip(!out, "set SCREENPLAY_SCREENSHOTS to a folder");
  mkdirSync(out!, { recursive: true });
  const folder = mkdtempSync(join(tmpdir(), "cards-shots-"));
  const path = join(folder, "Night-Ferry.fountain");
  copyFileSync(fileURLToPath(new URL("../../../docs/guide/sample/Night-Ferry.fountain", import.meta.url)), path);
  const { electronApp, page } = await launch();
  try {
    await stubAi(electronApp);
    await setAi(electronApp, { answer: "Dana reaches the engine room late; Milo needs her on the coughing port engine, and their hands meet on the torque wrench." });
    await electronApp.evaluate(({ BrowserWindow, dialog }, file) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [file] })) as unknown as typeof dialog.showOpenDialog;
      BrowserWindow.getAllWindows()[0]!.setContentSize(1440, 900);
    }, path);
    await runCommand(page, "file.open");
    await expect.poll(() => page.evaluate(() => (window as any).__app.session.name)).toMatch(/Night-Ferry/);
    await page.evaluate(() => { const app = (window as any).__app; app.setSetting("cards.size", "medium"); app.setView("cards"); });
    await expect(page.locator(".cards-card").first()).toBeVisible();
    const shot = async (name: string) => {
      for (const theme of ["light", "dark"]) {
        await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
        await page.mouse.move(1, 1);
        await page.waitForTimeout(300);
        await page.screenshot({ path: join(out!, `${theme}-${name}.png`) });
      }
    };
    await shot("cards-preview");
    const first = page.locator(".cards-card").nth(1);
    await first.getByRole("button", { name: /^Summarize scene/ }).click();
    await expect(first.locator(".cards-preview")).toHaveCount(0);
    await shot("cards-summary");
    // Hover a card without a synopsis to show its Summarize button.
    await page.evaluate(() => (document.documentElement.dataset.theme = "light"));
    await page.waitForTimeout(400);
    await page.locator(".cards-card").nth(2).hover();
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(out!, "light-cards-hover.png") });
  } finally {
    await close(electronApp, page);
  }
});
