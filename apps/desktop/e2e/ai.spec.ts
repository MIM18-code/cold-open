// Proofreading and the assistant, driven through the app object with the editor absent. A small local HTTP
// server stands in for Ollama, so no model and no network are involved.
import { type ElectronApplication, expect, test, type Page } from "@playwright/test";
import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { close, launch, runCommand, openSettings } from "./helpers.ts";

/** The tests edit the script, and a dirty document makes closing ask about saving in a window nobody sees. */
async function closeApp(app: ElectronApplication, page: Page): Promise<void> {
  await page.evaluate(() => { (window as any).__app.session.dirty = false; });
  await app.close();
}

interface Row { id: string; type: string; text: string }

const KITCHEN: Row[] = [
  { id: "h1", type: "sceneHeading", text: "INT. KITCHEN - DAY" },
  { id: "a1", type: "action", text: "MAYA pours coffee." },
  { id: "c1", type: "character", text: "MAYA" }, { id: "d1", type: "dialogue", text: "Morning." },
  { id: "c2", type: "character", text: "MAYA" }, { id: "d2", type: "dialogue", text: "Anyone?" },
  { id: "c3", type: "character", text: "MAYA" }, { id: "d3", type: "dialogue", text: "Fine." },
  { id: "c4", type: "character", text: "MYA" }, { id: "d4", type: "dialogue", text: "Hello." },
  { id: "a2", type: "action", text: "She sits." },
  { id: "d5", type: "dialogue", text: "Where did everyone go?" },
  { id: "h2", type: "sceneHeading", text: "EXT. YARD - NIGHT" },
  { id: "a3", type: "action", text: "Rain falls on the car." },
];

async function loadScript(page: Page, rows: Row[]): Promise<void> {
  await page.evaluate((list) => {
    const app = (window as any).__app;
    app.session.edit(() => app.session.doc.load({ titlePage: [], paragraphs: list.map((r) => ({ id: r.id, type: r.type, runs: r.text ? [{ text: r.text }] : [] })) }));
  }, rows);
  // With the editor on this branch the caret decides "this scene"; start in the first paragraph, as without an editor.
  const first = rows[0]?.id;
  if (first && (await page.evaluate(() => !!(window as any).__app.editor))) {
    await expect.poll(() => page.evaluate((id) => {
      const editor = (window as any).__app.editor;
      editor.setSelection({ paragraphId: id, offset: 0 });
      return editor.currentParagraphId();
    }, first)).toBe(first);
  }
}

const textOf = (page: Page, id: string) =>
  page.evaluate((paragraphId) => {
    const p = (window as any).__app.session.script().paragraphs.find((x: any) => x.id === paragraphId);
    return p ? p.runs.map((r: any) => r.text).join("") : null;
  }, id);

interface Mock {
  url: string;
  chats: any[];
  /** Set to change what /api/chat sends back. A string is streamed in pieces; a function controls the response itself. */
  reply: string | ((res: http.ServerResponse) => void);
  close(): Promise<void>;
}

async function mockOllama(): Promise<Mock> {
  const mock: Mock = { url: "", chats: [], reply: "OK", close: async () => undefined };
  const server = http.createServer((req, res) => {
    if (req.url === "/api/tags") {
      res.end(JSON.stringify({ models: [{ name: "gemma4:e4b", size: 9.6e9 }, { name: "qwen3.5:4b", size: 3.3e9 }] }));
      return;
    }
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      mock.chats.push(JSON.parse(body));
      if (typeof mock.reply === "function") return mock.reply(res);
      const text = mock.reply;
      const pieces = text.match(/[\s\S]{1,24}/g) ?? [];
      for (const piece of pieces) res.write(JSON.stringify({ message: { content: piece }, done: false }) + "\n");
      res.end(JSON.stringify({ message: { content: "" }, done: true }) + "\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  mock.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  mock.close = () => new Promise((resolve) => (server.closeAllConnections(), server.close(() => resolve())));
  return mock;
}

async function useMock(page: Page, mock: Mock): Promise<void> {
  await page.evaluate((url) => (window as any).__app.setSetting("ai.ollama.endpoint", url), mock.url);
}

const openPanel = (page: Page, id: string) => page.evaluate((panel) => (window as any).__app.togglePanel(panel, true), id);

test("asking with no AI opens setup on every click, keeps the question and sends it once when AI is ready", async () => {
  const mock = await mockOllama();
  const unavailable = await mockOllama();
  await unavailable.close();
  const { electronApp, page } = await launch();
  try {
    await useMock(page, unavailable);
    await page.evaluate(() => (window as any).__app.setSetting("ai.assistant.wholeScript", false));
    await loadScript(page, KITCHEN);
    await openPanel(page, "assistant");
    await page.getByLabel("Ask about the script").fill("What happens in the kitchen?");
    await page.getByRole("button", { name: "Ask", exact: true }).click();
    const sheet = page.getByRole("dialog", { name: "Set Up AI", exact: true });
    await expect(sheet).toBeVisible();
    await expect(page.locator(".assistant-error")).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText("Ollama is not running at that address");
    // Closing the sheet leaves the question where it was, and the next click offers setup again.
    await sheet.getByRole("button", { name: "Not now" }).click();
    await expect(page.getByLabel("Ask about the script")).toHaveValue("What happens in the kitchen?");
    await page.getByRole("button", { name: "Ask", exact: true }).click();
    await expect(sheet).toBeVisible();

    mock.reply = "Maya pours coffee.";
    await useMock(page, mock);
    await expect(sheet).toContainText("AI on this Mac is ready.", { timeout: 10_000 });
    await expect(page.locator(".assistant-log")).toContainText("Maya pours coffee.");
    expect(mock.chats).toHaveLength(1);
    expect(mock.chats[0].messages.filter((m: any) => m.role === "user")).toHaveLength(1);
    await expect(page.getByLabel("Ask about the script")).toHaveValue("");
    await sheet.getByRole("button", { name: "Done", exact: true }).click();

    await useMock(page, unavailable);
    await page.getByLabel("Ask about the script").fill("What about the yard?");
    await page.getByRole("button", { name: "Ask", exact: true }).click();
    await expect(sheet).toBeVisible();
    await expect(page.getByLabel("Ask about the script")).toHaveValue("What about the yard?");
    await expect(page.locator(".assistant-log")).toContainText("Maya pours coffee.");
  } finally { await close(electronApp, page); await mock.close(); }
});

test("asking for AI after signing out of the selected ChatGPT provider offers sign-in or local setup", async () => {
  const { electronApp, page } = await launch();
  try {
    await page.evaluate(async () => {
      await (window as any).__app.setSetting("ai.provider", "chatgpt");
      await (window as any).__app.setSetting("ai.ollama.endpoint", "http://127.0.0.1:1");
    });
    await loadScript(page, KITCHEN);
    await openPanel(page, "assistant");
    await page.getByLabel("Ask about the script").fill("What happens in the kitchen?");
    await page.getByRole("button", { name: "Ask", exact: true }).click();
    const sheet = page.getByRole("dialog", { name: "Set Up AI", exact: true });
    await expect(sheet.getByRole("button", { name: /Sign in with ChatGPT/ })).toBeVisible();
    await expect(sheet.getByRole("button", { name: "Set up local AI", exact: true })).toBeVisible();
    await sheet.getByRole("button", { name: "Not now" }).click();
    expect(await page.evaluate(() => (window as any).__app.setting("ai.provider"))).toBe("chatgpt");
  } finally { await close(electronApp, page); }
});

test("a signed-in ChatGPT never replaces the local model without a click", async () => {
  const unavailable = await mockOllama();
  await unavailable.close();
  const { electronApp, page } = await launch();
  try {
    await useMock(page, unavailable);
    // Report ChatGPT as signed in, as on a Mac where the writer chose the local model anyway.
    await electronApp.evaluate(({ ipcMain }) => {
      const original = (ipcMain as any)._invokeHandlers.get("ai:status");
      ipcMain.removeHandler("ai:status");
      ipcMain.handle("ai:status", async (event, ...args) => {
        const status = await original(event, ...args);
        return { ...status, chatgpt: { ...status.chatgpt, signedIn: true }, providers: status.providers.map((p: any) => p.provider === "chatgpt" ? { ...p, ready: true } : p) };
      });
    });
    await runCommand(page, "ai.setup");
    const sheet = page.getByRole("dialog", { name: "Set Up AI", exact: true });
    await expect(sheet.getByRole("button", { name: "Use ChatGPT", exact: true })).toBeVisible();
    await page.screenshot({ path: "test-results/ai-setup-not-running.png" });
    await page.waitForTimeout(2500);
    expect(await page.evaluate(() => (window as any).__app.setting("ai.provider", "ollama"))).toBe("ollama");
    await sheet.getByRole("button", { name: "Use ChatGPT", exact: true }).click();
    await expect(sheet).toContainText("ChatGPT is ready.");
    await expect.poll(() => page.evaluate(() => (window as any).__app.setting("ai.provider", "ollama"))).toBe("chatgpt");
  } finally { await close(electronApp, page); }
});

test("opening setup while on ChatGPT keeps ChatGPT even when AI on this Mac is ready", async () => {
  // Sol: a ready local model was selected the moment the sheet opened, replacing the writer's cloud choice.
  const mock = await mockOllama();
  const { electronApp, page } = await launch();
  try {
    await useMock(page, mock);
    await page.evaluate(() => (window as any).__app.setSetting("ai.provider", "chatgpt"));
    await runCommand(page, "ai.setup");
    const sheet = page.getByRole("dialog", { name: "Set Up AI", exact: true });
    await expect(sheet.getByRole("button", { name: "Use AI on this Mac", exact: true })).toBeVisible({ timeout: 10_000 });
    await page.waitForTimeout(2500);
    expect(await page.evaluate(() => (window as any).__app.setting("ai.provider", "ollama"))).toBe("chatgpt");
    await sheet.getByRole("button", { name: "Use AI on this Mac", exact: true }).click();
    await expect(sheet).toContainText("AI on this Mac is ready.");
    await expect.poll(() => page.evaluate(() => (window as any).__app.setting("ai.provider", "ollama"))).toBe("ollama");
  } finally { await close(electronApp, page); await mock.close(); }
});

test("pause-mode completion stays silent until AI is ready", async () => {
  const mock = await mockOllama();
  const unavailable = await mockOllama();
  await unavailable.close();
  const { electronApp, page } = await launch();
  try {
    await useMock(page, unavailable);
    await loadScript(page, [KITCHEN[0]!, { id: "typing", type: "action", text: "Rain on the glass. Then a kn" }]);
    await page.evaluate(async () => {
      const app = (window as any).__app;
      await app.setSetting("ai.complete", "pause");
    });
    await page.locator(".ProseMirror").first().click();
    await page.evaluate(() => (window as any).__app.editor.setSelection({ paragraphId: "typing", offset: "Rain on the glass. Then a kn".length }));
    await page.keyboard.type("o");
    await page.waitForTimeout(4000);
    await expect(page.getByRole("dialog", { name: "Set Up AI", exact: true })).toHaveCount(0);
    await expect(page.locator(".editor-ghost")).toHaveCount(0);

    mock.reply = JSON.stringify({ sentence: "Rain on the glass. Then a knock at the door." });
    await useMock(page, mock);
    await page.keyboard.type("c");
    await expect(page.locator(".editor-ghost")).toHaveText("k at the door.", { timeout: 8000 });
    await expect(page.getByRole("dialog", { name: "Set Up AI", exact: true })).toHaveCount(0);
    expect(mock.chats).toHaveLength(1);
  } finally { await close(electronApp, page); await mock.close(); }
});

test("proofreading lists findings, accept fixes them, ignore persists in the document", async () => {
  const { electronApp, page } = await launch();
  await loadScript(page, KITCHEN);
  await openPanel(page, "proofread");

  const items = page.locator(".proofread-item");
  await expect(items).toHaveCount(2);
  await expect(page.locator(".proofread-list h3")).toHaveText([/Character names/, /Script structure/]);
  const cueItem = items.filter({ hasText: "This cue reads MYA" });
  const orphan = items.filter({ hasText: "no character cue" });
  await expect(cueItem).toHaveCount(1);
  await expect(orphan).toHaveCount(1);
  await expect(page.locator(".statusbar")).toContainText("2 to proofread");

  // Accept rewrites the cue without an editor, as one undoable edit.
  await cueItem.getByRole("button", { name: /Accept/ }).click();
  await expect(items).toHaveCount(1);
  expect(await textOf(page, "c4")).toBe("MAYA");
  await page.evaluate(() => (window as any).__app.session.undo.undo());
  expect(await textOf(page, "c4")).toBe("MYA");
  await expect(items).toHaveCount(2);
  await page.evaluate(() => (window as any).__app.session.undo.redo());
  await expect(items).toHaveCount(1);

  // Ignore hides the finding, stores its ID in the document and survives edits and a save round trip.
  await orphan.getByRole("button", { name: "Ignore" }).click();
  await expect(items).toHaveCount(0);
  const restore = page.getByRole("button", { name: "Restore ignored (1)" });
  await expect(restore).toBeVisible();
  const ignored = await page.evaluate(() => (window as any).__app.session.doc.meta.get("proofread.ignored"));
  expect(ignored).toHaveLength(1);
  await page.evaluate(() => {
    const app = (window as any).__app;
    app.session.edit(() => app.session.doc.insertText("a3", 0, "Heavy "));
  });
  await page.waitForTimeout(800);
  await expect(items).toHaveCount(0);
  const reloaded = await page.evaluate(() => {
    const doc = (window as any).__app.session.doc;
    return doc.constructor.fromUpdate(doc.encodeState()).meta.get("proofread.ignored");
  });
  expect(reloaded).toEqual(ignored);
  await restore.click();
  await expect(items).toHaveCount(1);
  await closeApp(electronApp, page);
});

test("each kind of check can be switched off in Settings", async () => {
  const { electronApp, page } = await launch();
  await loadScript(page, [
    { id: "h", type: "sceneHeading", text: "INT. ROOM - DAY" },
    { id: "a", type: "action", text: "She went to the the door.  Then left." },
  ]);
  await openPanel(page, "proofread");
  await expect(page.locator(".proofread-item")).toHaveCount(2);

  await openSettings(page, "ai");
  await expect(page.getByLabel("Provider")).toHaveValue("ollama");
  await page.getByRole("navigation", { name: "Settings pages" }).getByRole("button", { name: "Spelling & SmartType" }).click();
  await page.getByLabel("Repeated words").uncheck();
  await expect(page.locator(".proofread-item")).toHaveCount(1);
  await expect(page.locator(".proofread-item")).toContainText("Two spaces");
  await page.getByLabel("Spacing").uncheck();
  await expect(page.locator(".proofread-item")).toHaveCount(0);
  await page.getByLabel("Spacing").check();
  await expect(page.locator(".proofread-item")).toHaveCount(1);
  await closeApp(electronApp, page);
});

test("spelling uses the macOS checker, skips names, and Learn remembers a word in the document", async () => {
  const { electronApp, page } = await launch();
  // The Mac's dictionary is shared by every app and profile, so the word stops here.
  await electronApp.evaluate(({ ipcMain }) => {
    (globalThis as any).learned = [];
    ipcMain.removeHandler("spelling:add-word");
    ipcMain.handle("spelling:add-word", (_event, word) => void (globalThis as any).learned.push(word));
  });
  const works = await page.evaluate(() => (window as any).desktop.spelling.isMisspelled("recieve"));
  test.skip(!works, "The spell checker has no dictionary in this environment.");
  await loadScript(page, [
    { id: "h", type: "sceneHeading", text: "INT. ROOM - DAY" },
    { id: "a", type: "action", text: "Zorblax will recieve the letter, teh end." },
    { id: "c", type: "character", text: "ZORBLAX" }, { id: "d", type: "dialogue", text: "Thanks." },
  ]);
  await openPanel(page, "proofread");
  const items = page.locator(".proofread-item");
  await expect(items).toHaveCount(2);
  await expect(items.first()).toContainText('"recieve" may be misspelled');
  await expect(items.nth(1)).toContainText('"teh" may be misspelled');
  await items.first().getByRole("button", { name: /Accept: receive/ }).click();
  await items.first().getByRole("button", { name: /Accept: the/ }).click();
  expect(await textOf(page, "a")).toBe("Zorblax will receive the letter, the end.");
  await page.evaluate(() => {
    const app = (window as any).__app;
    app.session.edit(() => app.session.doc.insertText("a", 0, "definately "));
  });
  await expect(items).toHaveCount(1);
  await items.getByRole("button", { name: "Learn" }).click();
  await expect(items).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__app.session.doc.meta.get("proofread.learned"))).toEqual(["definately"]);
  expect(await electronApp.evaluate(() => (globalThis as any).learned)).toEqual(["definately"]);
  await closeApp(electronApp, page);
});

test("Check with AI on this Mac suggests the words the model corrected and never applies them by itself", async () => {
  const mock = await mockOllama();
  const { electronApp, page } = await launch();
  await useMock(page, mock);
  await loadScript(page, KITCHEN.map((row) => row.id === "a1" ? { ...row, text: "Half the lights in the hallway flickers." } : row));
  // The second line is a synonym, not a mistake, and is dropped.
  mock.reply = "1 [action] Half the lights in the hallway flicker.\n2 [action] She rests.\n3 [dialogue] Where did everyone go?";
  await openPanel(page, "proofread");
  await page.locator(".proofread-item").first().waitFor();
  const before = await textOf(page, "a1");

  await page.getByRole("button", { name: "Check with AI" }).click();
  await expect(page.locator(".proofread-ai-status")).toContainText("1 from AI");
  const chat = mock.chats.at(-1);
  expect(chat.model).toBe("qwen3.5:4b");
  expect(chat.stream).toBe(true);
  expect(chat.think).toBe(false);
  expect(chat.format).toBeUndefined();
  expect(chat.messages[0].content).toContain("same numbered lines");
  expect(chat.messages[1].content).toBe("1 [action] Half the lights in the hallway flickers.\n2 [action] She sits.\n3 [dialogue] Where did everyone go?");

  const aiGroup = page.locator(".proofread-list section", { has: page.getByRole("heading", { name: /AI check/ }) });
  await expect(aiGroup.locator(".proofread-item")).toHaveCount(1);
  expect(await textOf(page, "a1")).toBe(before);
  await aiGroup.getByRole("button", { name: /Accept/ }).click();
  expect(await textOf(page, "a1")).toBe("Half the lights in the hallway flicker.");
  await expect(aiGroup.locator(".proofread-item")).toHaveCount(0);
  await closeApp(electronApp, page);
  await mock.close();
});

test("Proofread shows the scope and waits for a successful check before reporting no suggestions", async () => {
  const mock = await mockOllama();
  const { electronApp, page } = await launch();
  try {
    await useMock(page, mock);
    await loadScript(page, [
      { id: "h1", type: "sceneHeading", text: "INT. KITCHEN - DAY" }, { id: "a1", type: "action", text: "Maya pours coffee." },
      { id: "h2", type: "sceneHeading", text: "EXT. YARD - NIGHT" }, { id: "a2", type: "action", text: "Rain falls on the car." },
    ]);
    await openPanel(page, "proofread");
    const clean = page.locator(".proofread-list .empty-note");
    await expect(clean).toHaveText("No suggestions to review.");
    const scope = page.getByLabel("What to check");
    await expect(scope).toHaveValue("scene");

    // Hold the model's answer so the check stays running.
    let release: (() => void) | undefined;
    mock.reply = (res) => { release = () => res.end(JSON.stringify({ message: { content: "not json at all" }, done: true }) + "\n"); };
    // As the Commands palette runs it; the command's promise waits for the held answer, so don't wait on it here.
    await page.evaluate(() => { void (window as any).__app.runCommand("proofread.checkScript"); });
    await expect(page.locator(".proofread-ai-status")).toContainText("Checking");
    await expect(page.locator(".proofread")).not.toContainText("No suggestions");
    await expect(scope).toHaveValue("script");
    await expect(clean).toHaveCount(0);

    // An unreadable answer is an error, not a clean script.
    await expect.poll(() => !!release).toBe(true);
    release!();
    await expect(page.locator(".proofread-error")).toContainText("could not be read");
    await expect(page.locator(".proofread")).not.toContainText("No suggestions");
    await expect(clean).toHaveCount(0);
    await expect(scope).toHaveValue("script");

    mock.reply = "1 Maya pours coffee.\n2 Rain falls on the car.";
    await page.getByRole("button", { name: "Check with AI" }).click();
    await expect(page.locator(".proofread-ai-status")).toContainText("No AI suggestions");
    await expect(clean).toHaveText("No suggestions to review.");
    expect(mock.chats.at(-1).messages[1].content).toContain("Rain falls on the car.");
  } finally { await closeApp(electronApp, page); await mock.close(); }
});

test("the assistant answers from the script and Backlot data, streams, applies suggestions and stops on request", async () => {
  const mock = await mockOllama();
  const folder = mkdtempSync(join(tmpdir(), "screenplay-backlot-"));
  const project = join(folder, "project.json");
  writeFileSync(project, JSON.stringify({
    meta: { title: "Test Film" },
    script: {
      characters: [{ id: "c1", name: "MAYA" }], sets: [],
      scenes: [
        { id: "s1", number: "1", heading: "INT. KITCHEN - DAY", characterIds: ["c1"], elements: [] },
        { id: "s2", number: "2", heading: "EXT. YARD - NIGHT", characterIds: ["c1"], elements: [{ id: "e", category: "Stunts", text: "car flip" }] },
      ],
    },
    schedule: { items: [{ kind: "strip", id: "i1", sceneId: "s2" }, { kind: "dayBreak", id: "d1", label: "Yard" }, { kind: "strip", id: "i2", sceneId: "s1" }] },
  }));
  const { electronApp, page } = await launch();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await useMock(page, mock);
  // The project is chosen in the main process's dialog; a page cannot name one through settings.
  const refused = await page.evaluate((path) => (window as any).__app.setSetting("grants.backlotProject", path).then(() => "set", (e: Error) => e.message), project);
  expect(refused).toContain("managed by the app");
  const stored = () => page.evaluate(async () => ((await (window as any).desktop.invoke("settings:get")) as Record<string, unknown>)["grants.backlotProject"]);
  expect(await stored()).toBeUndefined();
  await electronApp.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [path] })) as unknown as typeof dialog.showOpenDialog;
  }, project);
  await page.evaluate(() => (window as any).desktop.invoke("ai:pick-backlot"));
  expect(await stored()).toBe(project);
  // The single request with the trimmed script: what the assistant does with agent mode off, and its fallback.
  await page.evaluate(() => (window as any).__app.setSetting("ai.assistant.wholeScript", false));
  await loadScript(page, KITCHEN);
  await openPanel(page, "assistant");

  // Nothing is sent until the writer asks.
  await page.waitForTimeout(500);
  expect(mock.chats).toHaveLength(0);

  mock.reply = [
    "Scene 2 (EXT. YARD - NIGHT) needs the stunt coordinator: car flip.",
    "```suggestion",
    '{"scene":"2","find":"Rain falls on the car.","replace":"Rain hammers the car.","why":"Matches the stunt."}',
    "```",
  ].join("\n");
  await page.getByLabel("Ask about the script").fill("Which scenes need the stunt coordinator?");
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  await expect(page.locator(".assistant-reply .assistant-text")).toContainText("Scene 2 (EXT. YARD - NIGHT) needs the stunt coordinator");
  const request = mock.chats[0];
  expect(request.messages[0].role).toBe("system");
  expect(request.messages[0].content).toContain("No flattery");
  expect(request.messages[0].content).toContain("INT. KITCHEN - DAY");
  expect(request.messages[0].content).toContain("Rain falls on the car.");
  expect(request.messages[0].content).toContain('Backlot project "Test Film"');
  expect(request.messages[0].content).toContain("stunts: car flip");
  expect(request.messages[0].content).toContain("scheduled day 1 Yard");
  expect(request.messages.at(-1)).toEqual({ role: "user", content: "Which scenes need the stunt coordinator?" });
  await expect(page.locator(".assistant-note")).toContainText("qwen3.5:4b");

  // A change is a suggestion with an Apply button; nothing changed until it is pressed.
  expect(await textOf(page, "a3")).toBe("Rain falls on the car.");
  await page.getByRole("button", { name: "Apply" }).click();
  expect(await textOf(page, "a3")).toBe("Rain hammers the car.");
  await expect(page.getByRole("button", { name: "Applied" })).toBeDisabled();

  // Quick actions send a fixed question.
  mock.reply = "Two sentences about the scene.";
  await page.getByRole("button", { name: "Summarize this scene" }).click();
  await expect(page.locator(".assistant-reply").last()).toContainText("Two sentences about the scene.");
  expect(mock.chats.at(-1).messages.at(-1).content).toMatch(/^Summarize Scene 1 \(INT\. KITCHEN - DAY\) in two or three sentences/);
  expect(mock.chats.at(-1).messages).toHaveLength(4);

  // Stop ends a running answer.
  mock.reply = (res) => res.write(JSON.stringify({ message: { content: "Starting to answer" }, done: false }) + "\n");
  await page.getByLabel("Ask about the script").fill("A long one");
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  await expect(page.locator(".assistant-reply").last()).toContainText("Starting to answer");
  await page.getByRole("button", { name: "Stop" }).click();
  await expect(page.locator(".assistant-reply").last().locator(".assistant-note")).toContainText("Stopped");
  await expect(page.getByRole("button", { name: "Ask", exact: true })).toBeVisible();

  // A provider problem is shown as an error, not hidden.
  mock.reply = (res) => res.end(JSON.stringify({ error: "the model ran out of memory" }) + "\n");
  await page.getByLabel("Ask about the script").fill("Hello?");
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  await expect(page.locator(".assistant-error").last()).toContainText("ran out of memory");

  // A provider with no key opens setup and keeps the question.
  await page.evaluate(() => (window as any).__app.setSetting("ai.provider", "anthropic"));
  await page.getByLabel("Ask about the script").fill("Still there?");
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  await page.getByRole("dialog", { name: "Set Up AI", exact: true }).getByRole("button", { name: "Not now" }).click();
  await expect(page.getByLabel("Ask about the script")).toHaveValue("Still there?");
  expect(errors).toEqual([]);
  await closeApp(electronApp, page);
  await mock.close();
});

test("Ask About the Script puts the question in its box, and reading back through a long answer is not interrupted", async () => {
  const mock = await mockOllama();
  const { electronApp, page } = await launch();
  try {
    await useMock(page, mock);
    await page.evaluate(() => (window as any).__app.setSetting("ai.assistant.wholeScript", false));
    await loadScript(page, KITCHEN);
    await page.evaluate(() => (window as any).__app.editor.focus());
    await runCommand(page, "assistant.open");
    const question = page.getByLabel("Ask about the script");
    await expect(question).toBeFocused();
    await page.keyboard.type("Who is June?");
    await expect(question).toHaveValue("Who is June?");
    expect(await textOf(page, "h1")).toBe("INT. KITCHEN - DAY");

    let answer!: http.ServerResponse;
    const send = (text: string, done = false) => answer.write(JSON.stringify({ message: { content: text }, done }) + "\n");
    mock.reply = (res) => { answer = res; send("Start. " + "June is a neighbor. ".repeat(200)); };
    await page.keyboard.press("Enter");
    const log = page.locator(".assistant-log"), top = () => log.evaluate((el) => el.scrollTop);
    await expect.poll(top).toBeGreaterThan(200);
    await log.evaluate((el) => { el.scrollTop = 0; });
    await page.waitForTimeout(100);
    send("She has a dog. ".repeat(40));
    await expect(log).toContainText("She has a dog.");
    expect(await top()).toBe(0);
    // Back at the end, it follows again.
    await log.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await page.waitForTimeout(100);
    send("The dog is old. ".repeat(40));
    await expect(log).toContainText("The dog is old.");
    expect(await log.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(40);

    // The local model dies halfway: that is not a reason to set up AI again.
    answer.destroy();
    await expect(page.locator(".assistant-error")).toContainText("AI on this Mac stopped answering.");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    mock.reply = "June lives next door.";
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.locator(".assistant-reply .assistant-text")).toHaveText("June lives next door.");
    await expect(page.locator(".assistant-user")).toHaveCount(1);

    // Stop leaves the keyboard in the question box, and closing the panel gives it back to the script.
    mock.reply = (res) => { res.write(JSON.stringify({ message: { content: "Slow" }, done: false }) + "\n"); };
    await page.getByRole("button", { name: "Summarize this scene" }).click();
    await expect(question).toBeFocused();
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await expect(question).toBeFocused();
    await runCommand(page, "assistant.open");
    await expect(page.locator(".assistant")).toHaveCount(0);
    await expect(page.locator(".editor-pm")).toBeFocused();
  } finally {
    await closeApp(electronApp, page);
    await mock.close();
  }
});

test("API keys are write-only: the renderer learns only whether one is set", async () => {
  const { electronApp, page } = await launch();
  const result = await page.evaluate(async () => {
    const desktop = (window as any).desktop;
    const before = await desktop.invoke("ai:status");
    await desktop.invoke("ai:set-key", "anthropic", "sk-ant-e2e-secret-key");
    const after = await desktop.invoke("ai:status");
    const settings = await desktop.invoke("settings:get");
    const rejected = await desktop.invoke("ai:set-key", "ollama", "x").then(() => "accepted", (e: Error) => e.message);
    await desktop.invoke("ai:clear-key", "anthropic");
    const cleared = await desktop.invoke("ai:status");
    return { before, after, settings, rejected, cleared };
  });
  const keySet = (status: any) => status.providers.find((p: any) => p.provider === "anthropic").keySet;
  expect([keySet(result.before), keySet(result.after), keySet(result.cleared)]).toEqual([false, true, false]);
  expect(JSON.stringify(result)).not.toContain("sk-ant-e2e-secret-key");
  expect(result.rejected).toMatch(/does not use a key/);
  await closeApp(electronApp, page);
});

test("with the script editor: marks are drawn, Accept is undone by the editor's undo, a swapped document starts clean", async () => {
  const { electronApp, page } = await launch();
  const hasEditor = await page.evaluate(() => (window as any).__app.features.some((f: any) => f.id === "editor"));
  test.skip(!hasEditor, "The editor feature is not on this branch.");
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.waitForSelector(".editor-pm");
  await openPanel(page, "proofread");
  await page.evaluate(() => (window as any).__app.editor.focus());
  await page.keyboard.type("int. kitchen - day");
  await page.keyboard.press("Enter");
  await page.keyboard.type("MAYA pours the the coffee.");
  await page.keyboard.press("Enter");
  await expect(page.locator(".proofread-item")).toHaveCount(1);
  await expect(page.locator(".proofread-mark")).toHaveText(["the the"]);

  await page.locator(".proofread-item").getByRole("button", { name: /Accept/ }).click();
  await expect(page.locator(".proofread-item")).toHaveCount(0);
  await expect(page.locator(".proofread-mark")).toHaveCount(0);
  await page.evaluate(() => (window as any).__app.editor.focus());
  await page.keyboard.press("Meta+z");
  await expect(page.locator(".proofread-item")).toHaveCount(1);

  // Opening another document replaces the findings and the ignored list with that document's own.
  await page.evaluate(() => {
    const app = (window as any).__app;
    const doc = new app.session.doc.constructor();
    doc.load({ titlePage: [], paragraphs: [{ id: "z1", type: "sceneHeading", runs: [{ text: "INT. B - DAY" }] }, { id: "z2", type: "action", runs: [{ text: "Fine." }] }] });
    app.setSession(new app.session.constructor(doc));
  });
  await expect(page.locator(".proofread-item")).toHaveCount(0);
  await expect(page.locator(".proofread-mark")).toHaveCount(0);
  expect(errors).toEqual([]);
  await closeApp(electronApp, page);
});

test("a whole-speech cut: proposed through tools, applied, undone in one step; answers render Markdown; continuity needs a capable model", async () => {
  const mock = await mockOllama();
  const { electronApp, page } = await launch();
  await useMock(page, mock);
  await loadScript(page, KITCHEN);
  await openPanel(page, "assistant");
  // The local model may not check continuity across the script.
  await expect(page.getByRole("button", { name: /Find continuity issues/ })).toBeDisabled();
  await expect(page.locator(".assistant-needs")).toHaveText("Needs ChatGPT or an API key");

  const turn = (message: Record<string, unknown>) => (res: http.ServerResponse) => res.end(JSON.stringify({ message: { role: "assistant", content: "", ...message }, done: true }));
  mock.reply = (res) => {
    const tools = mock.chats.at(-1).messages.filter((m: { role: string }) => m.role === "tool").length;
    const next = tools === 0 ? turn({ tool_calls: [{ function: { name: "read_scene", arguments: { scene: "1" } } }] })
      : tools === 1 ? turn({ tool_calls: [{ function: { name: "propose_edit", arguments: { scene: "1", find: "Anyone?", replace: "", why: "Says nothing new." } } }] })
      : turn({ content: "**Proposed** a cut:\n\n- MAYA's *Anyone?*" });
    next(res);
  };
  await page.getByLabel("Ask about the script").fill("Trim scene 1.");
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  await expect(page.locator(".assistant-suggestion-label")).toHaveText("Cut speech, scene 1");
  await expect(page.locator(".assistant-text strong")).toHaveText("Proposed");
  await expect(page.locator(".assistant-text li em")).toHaveText("Anyone?");
  await expect(page.locator(".assistant-note").last()).toContainText("Read 1 of 2 scenes");
  expect(mock.chats[0].tools.map((tool: { function: { name: string } }) => tool.function.name)).toContain("propose_edit");
  expect(mock.chats[0].think).toBe(true);

  const ids = () => page.evaluate(() => (window as any).__app.session.script().paragraphs.map((p: { id: string }) => p.id));
  expect(await ids()).toContain("c2");
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.getByRole("button", { name: "Applied" })).toBeDisabled();
  await expect(page.locator(".editor-pm")).toBeFocused();
  expect(await ids()).not.toContain("c2");
  expect(await ids()).not.toContain("d2");
  await page.evaluate(() => (window as any).__app.session.undo.undo());
  expect(await ids()).toEqual(expect.arrayContaining(["c2", "d2"]));
  expect(await textOf(page, "d2")).toBe("Anyone?");
  await closeApp(electronApp, page);
  await mock.close();
});

test("an applied rewrite is taken back by the Edit menu's Undo, word for word", async () => {
  // Terra beta 5 applied a card, chose Undo, and could not tell whether the speech came back exactly.
  const mock = await mockOllama();
  const { electronApp, page } = await launch();
  await useMock(page, mock);
  await loadScript(page, KITCHEN);
  await openPanel(page, "assistant");
  const turn = (message: Record<string, unknown>) => (res: http.ServerResponse) => res.end(JSON.stringify({ message: { role: "assistant", content: "", ...message }, done: true }));
  mock.reply = (res) => {
    const tools = mock.chats.at(-1).messages.filter((m: { role: string }) => m.role === "tool").length;
    const next = tools === 0 ? turn({ tool_calls: [{ function: { name: "character", arguments: { name: "MAYA" } } }, { function: { name: "read_scene", arguments: { scene: "1" } } }] })
      : tools === 2 ? turn({ tool_calls: [{ function: { name: "propose_edit", arguments: { scene: "1", find: "Where did everyone go?", replace: "Where is everyone?", why: "Shorter." } } }] })
      : turn({ content: "Proposed a shorter line." });
    next(res);
  };
  await page.getByLabel("Ask about the script").fill("Tighten MAYA's last line.");
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  await expect(page.locator(".assistant-note").last()).toContainText("Used 1 character lookup; read 1 of 2 scenes");
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.getByRole("button", { name: "Applied" })).toBeDisabled();
  expect(await textOf(page, "d5")).toBe("Where is everyone?");
  await runCommand(page, "editor.undo");
  expect(await textOf(page, "d5")).toBe("Where did everyone go?");
  await runCommand(page, "editor.redo");
  expect(await textOf(page, "d5")).toBe("Where is everyone?");
  await closeApp(electronApp, page);
  await mock.close();
});

test("an answer's table keeps names whole at the panel's default width", async () => {
  // Terra beta 6: "CHARLIE" broke across two lines in the first column.
  const mock = await mockOllama();
  const { electronApp, page } = await launch();
  await useMock(page, mock);
  await page.evaluate(() => (window as any).__app.setSetting("ai.assistant.wholeScript", false));
  await loadScript(page, KITCHEN);
  await openPanel(page, "assistant");
  const row = (name: string) => `| ${name} | Scene 10 (EXT. WASTELAND - DAY - OVERCAST) | First speaks after the truck leaves and the others scatter across the ridge. |`;
  mock.reply = (res) => res.end(JSON.stringify({ message: { role: "assistant", content: ["| Character | First appearance | Notes |", "|---|---|---|", row("CHARLIE"), row("MAYA SANTOS")].join("\n") }, done: true }));
  await page.getByLabel("Ask about the script").fill("Where do the leads first appear?");
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  const cell = page.locator(".assistant-table td").first();
  await expect(cell).toHaveText("CHARLIE");
  const lines = await cell.evaluate((td) => { const range = document.createRange(); range.selectNodeContents(td); return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size; });
  expect(lines).toBe(1);
  await expect(page.locator(".assistant-note").last()).toContainText("whole script sent");

  // A table too wide for the panel scrolls inside it instead of stretching the answer past the panel's edge.
  const wide = `| ${Array.from({ length: 6 }, (_, i) => `COLUMN_${i}_WITH_A_LONG_UNBROKEN_NAME`).join(" | ")} |\n|${"---|".repeat(6)}\n| ${Array(6).fill("x").join(" | ")} |`;
  mock.reply = (res) => res.end(JSON.stringify({ message: { role: "assistant", content: wide }, done: true }));
  await page.getByLabel("Ask about the script").fill("Make a wide table.");
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  await expect(page.locator(".assistant-table")).toHaveCount(2);
  const fit = await page.locator(".assistant-table").last().evaluate((wrap) => {
    const box = document.querySelector("[aria-label=\"Ask about the script\"]")!.getBoundingClientRect();
    return { scrolls: wrap.scrollWidth > wrap.clientWidth, inside: wrap.getBoundingClientRect().right <= box.right + 16 };
  });
  expect(fit).toEqual({ scrolls: true, inside: true });
  await closeApp(electronApp, page);
  await mock.close();
});

test("Settings AI Automatic label uses the runner's cached pick on list failure and refreshes when replacing an API key", async () => {
  const { electronApp, page } = await launch();
  try {
    await electronApp.evaluate(({ ipcMain }) => {
      let currentKey = "key-account-a";
      let failModels = true;
      ipcMain.removeHandler("ai:status");
      ipcMain.handle("ai:status", () => ({
        encryption: true,
        providers: [
          { provider: "ollama", ready: false },
          { provider: "anthropic", ready: false, keySet: false, note: "Add an API key." },
          { provider: "google", ready: false, keySet: false, note: "Add an API key." },
          {
            provider: "openai",
            ready: !!currentKey,
            keySet: !!currentKey,
            ...(currentKey === "key-account-a" ? { automatic: { fast: "gpt-6.1-luna", smart: "gpt-6.4-sol" } } : {}),
          },
          { provider: "chatgpt", ready: false },
        ],
        chatgpt: { available: false, signedIn: false, pending: false },
        active: { provider: "openai", model: "", contextChars: 300_000 },
      }));
      ipcMain.removeHandler("ai:models");
      ipcMain.handle("ai:models", () => {
        if (failModels) throw new Error("offline");
        return {
          models: ["gpt-6.5-sol", "gpt-6.2-luna"],
          automatic: { fast: "gpt-6.2-luna", smart: "gpt-6.5-sol" },
        };
      });
      ipcMain.removeHandler("ai:set-key");
      ipcMain.handle("ai:set-key", (_event, _provider, key: string) => {
        currentKey = key;
        failModels = false;
      });
    });
    await page.evaluate(() => (window as any).__app.setSetting("ai.provider", "openai"));
    await openSettings(page, "ai");
    // Even though ai:models failed, Settings shows the runner's cached pick from ai:status.
    await expect(page.locator(".ai-settings")).toContainText("Blank means automatic: gpt-6.1-luna for proofreading, gpt-6.4-sol for questions.");
    // Replacing the API key re-fetches ai:models and updates the Automatic label without reopening Settings.
    await page.getByLabel("OpenAI (API key) API key").fill("key-account-b");
    await page.locator(".ai-settings").getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.locator(".ai-settings")).toContainText("Blank means automatic: gpt-6.2-luna for proofreading, gpt-6.5-sol for questions.");
    // When another window falls back from gpt-6.5-sol to the built-in model (even if ai:models fails), open Settings updates immediately.
    await electronApp.evaluate(({ BrowserWindow, ipcMain }) => {
      ipcMain.removeHandler("ai:status");
      ipcMain.handle("ai:status", () => ({
        encryption: true,
        providers: [
          { provider: "ollama", ready: false },
          { provider: "anthropic", ready: false, keySet: false, note: "Add an API key." },
          { provider: "google", ready: false, keySet: false, note: "Add an API key." },
          { provider: "openai", ready: true, keySet: true, automatic: { fast: "gpt-6.2-luna", smart: "gpt-6.2-sol" } },
          { provider: "chatgpt", ready: false },
        ],
        chatgpt: { available: false, signedIn: false, pending: false },
        active: { provider: "openai", model: "", contextChars: 300_000 },
      }));
      ipcMain.removeHandler("ai:models");
      ipcMain.handle("ai:models", () => { throw new Error("offline"); });
      for (const win of BrowserWindow.getAllWindows()) win.webContents.send("ai:status-changed");
    });
    await expect(page.locator(".ai-settings")).toContainText("Blank means automatic: gpt-6.2-luna for proofreading, gpt-6.2-sol for questions.");
    // When another window replaces the API key, open Settings refetches ai:models so both datalist suggestions and the Automatic label update.
    await electronApp.evaluate(({ BrowserWindow, ipcMain }) => {
      ipcMain.removeHandler("ai:status");
      ipcMain.handle("ai:status", () => ({
        encryption: true,
        providers: [
          { provider: "ollama", ready: false },
          { provider: "anthropic", ready: false, keySet: false, note: "Add an API key." },
          { provider: "google", ready: false, keySet: false, note: "Add an API key." },
          { provider: "openai", ready: true, keySet: true },
          { provider: "chatgpt", ready: false },
        ],
        chatgpt: { available: false, signedIn: false, pending: false },
        active: { provider: "openai", model: "", contextChars: 300_000 },
      }));
      ipcMain.removeHandler("ai:models");
      ipcMain.handle("ai:models", () => ({
        models: ["gpt-6.6-sol", "gpt-6.3-luna"],
        automatic: { fast: "gpt-6.3-luna", smart: "gpt-6.6-sol" },
      }));
      for (const win of BrowserWindow.getAllWindows()) win.webContents.send("ai:status-changed");
    });
    await expect(page.locator(".ai-settings")).toContainText("Blank means automatic: gpt-6.3-luna for proofreading, gpt-6.6-sol for questions.");
    await expect.poll(() => page.locator("#ai-models option").evaluateAll((els) => els.map((el) => (el as HTMLOptionElement).value))).toEqual(["gpt-6.6-sol", "gpt-6.3-luna"]);
  } finally {
    await closeApp(electronApp, page);
  }
});

test("an API key added from the setup sheet runs the check that was waiting", async () => {
  const unavailable = await mockOllama();
  await unavailable.close();
  const { electronApp, page } = await launch();
  try {
    await useMock(page, unavailable);
    await loadScript(page, KITCHEN);
    await electronApp.evaluate(({ ipcMain }) => {
      const original = (ipcMain as any)._invokeHandlers.get("ai:status"), state = (globalThis as any).key = { set: false, asked: 0 };
      const on = (channel: string, handler: any) => { ipcMain.removeHandler(channel); ipcMain.handle(channel, handler); };
      on("ai:status", async (event: any, ...args: any[]) => {
        const status = await original(event, ...args);
        return { ...status, providers: status.providers.map((p: any) => p.provider === "anthropic" ? { ...p, ready: state.set, keySet: state.set } : p) };
      });
      on("ai:set-key", () => { state.set = true; });
      on("ai:start", (event: any, request: any) => { state.asked++; setTimeout(() => event.sender.send("ai:event", { id: request.id, type: "done", text: '{"findings":[]}' }), 50); return { id: request.id, provider: "anthropic", model: "test" }; });
    });
    await openPanel(page, "proofread");
    await page.getByRole("button", { name: "Check with AI" }).click();
    await page.getByRole("button", { name: "Add an API key in Settings…" }).click();
    await page.getByLabel("Provider", { exact: true }).selectOption("anthropic");
    await page.getByLabel(/API key$/).fill("test-value");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    expect(await electronApp.evaluate(() => (globalThis as any).key.asked)).toBe(0);
    await page.keyboard.press("Escape");
    await expect(page.locator(".proofread-ai-status")).toContainText("No AI suggestions");
    await expect(page.locator(".proofread-ai-active")).toContainText("Claude: spelling, grammar and continuity");
  } finally { await closeApp(electronApp, page); }
});
