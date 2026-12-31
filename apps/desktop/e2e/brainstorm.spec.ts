// Brainstorm, the button left of Write: one click and the caret is in a fresh note. Typing is the default; the
// microphone never starts by itself. Screenshots are taken when SCREENPLAY_SCREENSHOTS names a folder.
import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { close, launch } from "./helpers.ts";

const OUT = process.env.SCREENPLAY_SCREENSHOTS;
const KEY = "ControlOrMeta";

const notes = (page: Page) => page.evaluate(() => {
  const meta = (window as any).__app.session.doc.meta as Map<string, any>;
  return [...meta.entries()].filter(([k]) => k.startsWith("workbench.record.")).map(([, v]) => v)
    .map((r) => ({ text: r.text, kind: r.kind, anchor: r.anchor?.paragraphId }));
});

async function shot(page: Page, name: string): Promise<void> {
  if (!OUT) return;
  mkdirSync(OUT, { recursive: true });
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(OUT, `${name}.png`) });
}

test("Brainstorm sits left of Write, opens ready to type, and keeps each idea as a note", async () => {
  const run = await launch();
  try {
    const { page } = run;
    const nav = page.getByRole("navigation", { name: "Writing workspace" });
    const brainstorm = nav.getByRole("button", { name: "Brainstorm" }), write = nav.getByRole("button", { name: "Write" });
    // The app still opens on the script.
    await expect(write).toHaveAttribute("aria-current", "page");
    await expect(page.locator(".editor-pm")).toBeVisible();
    const [b, w] = [await brainstorm.boundingBox(), await write.boundingBox()];
    expect(b!.x).toBeLessThan(w!.x);

    await brainstorm.click();
    const text = page.getByRole("textbox", { name: "New note" });
    await expect(text).toBeFocused();
    await expect(page.getByRole("region", { name: "Brainstorm" }).getByRole("button", { name: "Dictate" })).toHaveAttribute("aria-pressed", "false");
    await expect(page.getByRole("dialog", { name: "Quick note" })).toHaveCount(0);
    await expect(brainstorm).toHaveAttribute("aria-current", "page");
    await expect(nav.locator('[aria-current="page"]')).toHaveCount(1);
    // The script's Dictate and Go to End act on the page, and so does Focus, so they leave with it.
    const tools = page.getByRole("toolbar", { name: "Writing tools" });
    await expect(tools.getByRole("button", { name: "Dictate" })).toHaveCount(0);
    await expect(tools.getByRole("button", { name: "Go to end" })).toHaveCount(0);
    await expect(tools.getByRole("button", { name: /Format Draft/ })).toHaveCount(0);
    await expect(tools.getByRole("button", { name: "Focus" })).toHaveCount(0);

    await page.keyboard.type("The garbage truck shows up a day early");
    await expect.poll(() => notes(page)).toEqual([{ text: "The garbage truck shows up a day early", kind: "note", anchor: undefined }]);
    await page.keyboard.press(`${KEY}+Enter`);
    await expect(text).toHaveValue("");
    await expect(text).toBeFocused();
    await expect(page.locator(".brainstorm-list .note-item")).toHaveCount(1);
    await page.keyboard.type("Open on the dumpster");
    await shot(page, "brainstorm");

    // Leaving keeps the note being typed and doesn't carry a floating box over to the script.
    await write.click();
    await expect(page.locator(".editor-pm")).toBeVisible();
    await expect(tools.getByRole("button", { name: "Dictate" })).toBeVisible();
    await expect(tools.getByRole("button", { name: "Go to end" })).toBeVisible();
    await expect(page.getByRole("dialog", { name: "Quick note" })).toHaveCount(0);
    expect((await notes(page)).map((n) => n.text).sort()).toEqual(["Open on the dumpster", "The garbage truck shows up a day early"]);

    // A quick note started on the script is kept, and Brainstorm still opens on a fresh one.
    await page.keyboard.press(`${KEY}+Shift+M`);
    await expect(page.getByRole("dialog", { name: "Quick note" })).toBeVisible();
    await page.keyboard.type("Started on the script");
    await brainstorm.click();
    await expect(text).toHaveValue("");
    await expect(text).toBeFocused();
    await expect.poll(async () => (await notes(page)).map((n) => n.text)).toContain("Started on the script");
    await write.click();

    // In a narrow window the planning views share one Plan menu; Brainstorm isn't repeated there.
    await run.electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(900, 700));
    await nav.locator(".plan-trigger").click();
    await expect(page.getByRole("menu", { name: "Planning views" }).getByRole("menuitemradio", { name: /Brainstorm/ })).toHaveCount(0);
    await page.getByRole("menu", { name: "Planning views" }).getByRole("menuitemradio").first().click();
    await expect(tools.getByRole("button", { name: "Dictate" })).toHaveCount(0);
    await expect(tools.getByRole("button", { name: "Go to end" })).toHaveCount(0);
  } finally { await close(run.electronApp, run.page); }
});

test("a resolved note can be shown again, and the keyboard stays in the notes", async () => {
  const run = await launch();
  try {
    const { page } = run;
    await page.evaluate(() => {
      const { session } = (window as any).__app;
      session.edit(() => ["First idea", "Second idea"].forEach((text, i) => {
        const id = "general-note-" + i, now = new Date(Date.now() - i * 60_000).toISOString();
        session.doc.meta.set("workbench.record." + id, { id, revision: "r", kind: "note", title: "", text, created: now, updated: now });
      }));
      (window as any).__app.setView("brainstorm");
    });
    const note = (text: string) => page.locator(".note-item", { hasText: text }), show = page.getByRole("button", { name: "Show resolved" });
    const press = async (text: string, name: string) => { await note(text).getByRole("button", { name }).focus(); await page.keyboard.press("Enter"); };
    await expect(show).toHaveCount(0);
    await press("First idea", "Make beat");
    await expect(note("First idea")).toBeFocused();
    await press("First idea", "Resolve");
    await expect(note("First idea")).toHaveCount(0);
    await expect(note("Second idea")).toBeFocused();
    await press("Second idea", "Resolve");
    await expect(show).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator(".note-item")).toHaveCount(2);
    await press("Second idea", "Reopen");
    await show.click();
    await expect(page.locator(".note-item")).toHaveCount(1);
    await expect(note("Second idea")).toBeVisible();
  } finally { await close(run.electronApp, run.page); }
});

test("a Brainstorm reply keeps its words, and closing the form asks before dropping them", async () => {
  const run = await launch();
  try {
    const { page, electronApp } = run;
    await page.evaluate(() => {
      const { session } = (window as any).__app, now = new Date().toISOString();
      const put = (id: string, fields: object) => session.doc.meta.set("workbench.record." + id, { id, revision: "r", kind: "note", title: "", text: "", created: now, updated: now, ...fields });
      session.edit(() => {
        put("general-note-1", { text: "Open on the radio" });
        // Replies written before the form had only one field kept their words in the title.
        put("general-note-2", { parentId: "general-note-1", title: "Reply: NoteLike the pilot." });
      });
      (window as any).__app.setView("brainstorm");
    });
    const answer = (button: number) => electronApp.evaluate((_, button) => {
      const g = globalThis as any;
      g.asked = [];
      g.e2eMessageBox = (options: any) => { g.asked.push(options.message); return button; };
    }, button);
    const asked = () => electronApp.evaluate(() => (globalThis as any).asked);
    const note = page.locator(".brainstorm .note-item"), replies = note.locator(".note-reply .note-text"), form = page.getByRole("dialog", { name: "Reply" });
    await expect(replies).toHaveText(["Like the pilot."]);
    const reply = async (text: string) => {
      await note.hover();
      await note.getByRole("button", { name: "Reply", exact: true }).click();
      await expect(form.getByRole("textbox", { name: "Reply" })).toBeFocused();
      await page.keyboard.type(text);
    };
    await reply("Yes, the broadcast.");
    await page.keyboard.press(`${KEY}+Enter`);
    await expect(form).toHaveCount(0);
    await expect(replies.filter({ hasText: "Yes, the broadcast." })).toHaveCount(1);

    await reply("Or silence");
    await answer(2);
    await page.keyboard.press("Escape");
    await expect.poll(asked).toEqual(["Save this reply?"]);
    await expect(form.getByRole("textbox", { name: "Reply" })).toHaveValue("Or silence");
    await answer(0);
    await page.keyboard.press("Escape");
    await expect(form).toHaveCount(0);
    await expect(replies.filter({ hasText: "Or silence" })).toHaveCount(1);
    await reply("Never mind");
    await answer(1);
    await page.keyboard.press("Escape");
    await expect(form).toHaveCount(0);
    await expect(replies).toHaveCount(3);
  } finally { await close(run.electronApp, run.page); }
});
