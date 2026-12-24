// File > Save as Template… and My templates in New from Template, in the built app. Synthetic scripts only.
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { close, confirmNextPrompt, launch, runCommand } from "./helpers.ts";

const folder = (userData: string) => join(userData, "Templates");
const lines = (page: Page) => page.evaluate(() => (window as any).__app.session.doc.paragraphs().map((p: any) => [p.type, p.runs.map((r: any) => r.text).join("")]));

/** A script with acts, a title page, a layout change and a SmartType list. */
async function write(page: Page): Promise<void> {
  await page.evaluate(() => {
    const session = (window as any).__app.session;
    session.edit(() => {
      session.doc.load({ titlePage: [{ key: "Title", values: ["The Bakery"] }], template: "oneHourDrama", paragraphs: [
        { id: "act", type: "newAct", runs: [{ text: "ACT ONE" }] },
        { id: "s1", sceneId: "s1", type: "sceneHeading", runs: [{ text: "INT. BAKERY - DAY" }] },
        { id: "a1", type: "action", runs: [{ text: "Nell kneads dough." }] },
        { id: "end", type: "endOfAct", runs: [{ text: "END OF ACT ONE" }] },
      ] });
      session.doc.meta.set("editor.smartType.v1", { names: ["NELL"], locations: [], transitions: [], times: [], extensions: [], excluded: [] });
    });
  });
}

async function saveTemplate(page: Page, name: string, keepText = false): Promise<void> {
  await runCommand(page, "template.save");
  const dialog = page.getByRole("dialog", { name: "Save as Template" });
  await dialog.getByRole("textbox", { name: "Name" }).fill(name);
  if (keepText) await dialog.getByRole("radio", { name: "Keep the text too" }).check();
  await page.keyboard.press("Enter");
}

async function newWindowFrom(electronApp: ElectronApplication, page: Page, name: string): Promise<Page> {
  const opening = electronApp.waitForEvent("window");
  await runCommand(page, "template.new");
  await page.getByRole("button", { name, exact: true }).click();
  const next = await opening;
  await next.waitForSelector(".editor-pm");
  return next;
}

test("a script saves as a template, and New from Template lists it first", async () => {
  const { electronApp, page, userData } = await launch();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await runCommand(page, "template.new");
    await expect(page.getByRole("heading", { name: "My templates" })).toHaveCount(0);
    await page.keyboard.press("Escape");

    await write(page);
    await saveTemplate(page, "a/b");
    await expect(page.getByRole("alert")).toContainText("can’t contain");
    await page.getByRole("textbox", { name: "Name" }).fill("My drama");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Saved the template “My drama”.")).toBeVisible();
    expect(readdirSync(folder(userData))).toEqual(["My drama.screenplay"]);
    // Saving a template leaves the script unsaved and unnamed, as it was.
    expect(await page.evaluate(() => { const s = (window as any).__app.session; return [s.path, s.dirty, s.name]; })).toEqual([null, true, "Untitled"]);

    // The same name asks first. Cancel, the default, keeps the dialog and the old template.
    await saveTemplate(page, "my drama", true);
    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
    await expect(page.getByRole("dialog", { name: "Save as Template" })).toBeVisible();
    await page.getByRole("textbox", { name: "Name" }).fill("With text");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog", { name: "Save as Template" })).toHaveCount(0);

    await runCommand(page, "template.new");
    await expect(page.getByRole("dialog").getByRole("heading", { level: 3 })).toHaveText(["My templates", "Built-in templates"]);
    await expect(page.getByRole("button", { name: "My drama", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");

    const layout = await newWindowFrom(electronApp, page, "My drama");
    await expect.poll(() => lines(layout)).toEqual([["newAct", "ACT ONE"], ["sceneHeading", ""], ["endOfAct", "END OF ACT ONE"]]);
    expect(await layout.evaluate(() => {
      const s = (window as any).__app.session, script = s.script();
      return [script.template, script.titlePage[0].values, s.doc.meta.get("editor.smartType.v1").names, s.path, s.dirty, s.readOnly, s.name];
    })).toEqual(["oneHourDrama", ["The Bakery"], ["NELL"], null, false, false, "Untitled"]);
    // That window is pristine, so a second template replaces its empty script in place.
    await runCommand(layout, "template.new");
    await layout.getByRole("button", { name: "With text", exact: true }).click();
    await expect.poll(() => lines(layout)).toContainEqual(["action", "Nell kneads dough."]);
    expect(electronApp.windows()).toHaveLength(2);
    expect(errors).toEqual([]);
  } finally {
    await close(electronApp, page);
  }
});

test("templates rename and delete from the keyboard, and a damaged one is named without breaking the list", async () => {
  const { electronApp, page, userData } = await launch();
  try {
    await write(page);
    await saveTemplate(page, "First");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await saveTemplate(page, "Second");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    writeFileSync(join(folder(userData), "Broken.screenplay"), "not a screenplay");

    await runCommand(page, "template.new");
    const dialog = page.getByRole("dialog", { name: "New from Template" });
    await expect(dialog.getByRole("button", { name: /^Broken/ })).toBeDisabled();
    await expect(dialog.getByText("This file is damaged.")).toBeVisible();

    await dialog.getByRole("button", { name: "Rename First" }).focus();
    await page.keyboard.press("Enter");
    const field = dialog.getByRole("textbox", { name: "New name for First" });
    await expect(field).toBeFocused();
    // Escape leaves the field and keeps the dialog.
    await page.keyboard.press("Escape");
    await expect(field).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Rename First" })).toBeFocused();
    await page.keyboard.press("Enter");
    await field.fill("second");
    await page.keyboard.press("Enter");
    await expect(dialog.getByRole("alert")).toHaveText("There is already a template named “second”.");
    await field.fill("Pilot");
    await page.keyboard.press("Enter");
    await expect(dialog.getByRole("button", { name: "Rename Pilot" })).toBeFocused();
    await expect(dialog.getByRole("alert")).toHaveCount(0);

    // Delete asks; Cancel is the default.
    await dialog.getByRole("button", { name: "Delete Pilot" }).click();
    await expect(dialog.getByRole("button", { name: "Pilot", exact: true })).toBeVisible();
    expect(existsSync(join(folder(userData), "Pilot.screenplay"))).toBe(true);
    for (const name of ["Pilot", "Broken", "Second"]) {
      await confirmNextPrompt(electronApp);
      await dialog.getByRole("button", { name: `Delete ${name}` }).click();
      await expect(dialog.getByRole("button", { name: `Delete ${name}` })).toHaveCount(0);
    }
    await expect(dialog.getByRole("heading", { name: "My templates" })).toHaveCount(0);
    expect(readdirSync(folder(userData))).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  } finally {
    await close(electronApp, page);
  }
});

test("a new window only takes a template by a checked name, and says when it is gone", async () => {
  const { electronApp, page } = await launch();
  try {
    for (const ref of ["my:../settings", "my:", "other"]) {
      expect(await page.evaluate((r) => (window as any).desktop.invoke("shell:new-window", undefined, "open", r).then(() => "opened", () => "refused"), ref)).toBe("refused");
    }
    const opening = electronApp.waitForEvent("window");
    await page.evaluate(() => (window as any).desktop.invoke("shell:new-window", undefined, "open", "my:Gone"));
    const next = await opening;
    await expect(next.getByText("The template “Gone” is no longer there.")).toBeVisible();
    // What is left is an ordinary empty script that takes typing.
    await expect.poll(() => next.evaluate(() => (window as any).__app.session.readOnly)).toBe(false);
  } finally {
    await close(electronApp, page);
  }
});

test("two scripts from one template are co-written apart", async () => {
  const host = await launch(), guest = await launch();
  try {
    await write(host.page);
    await saveTemplate(host.page, "Shared start", true);
    await expect(host.page.getByRole("dialog")).toHaveCount(0);
    const a = await newWindowFrom(host.electronApp, host.page, "Shared start"), b = await newWindowFrom(host.electronApp, host.page, "Shared start");
    for (const page of [a, b]) await expect.poll(() => lines(page)).toHaveLength(4);
    const ids = (page: Page) => page.evaluate(() => (window as any).__app.session.doc.paragraphs().map((p: any) => p.id) as string[]);
    const [idsA, idsB] = [await ids(a), await ids(b)];
    expect(idsA.filter((id) => idsB.includes(id))).toEqual([]);

    await runCommand(a, "collab.share");
    await a.getByRole("radio", { name: "On this Mac only" }).check();
    const invite = a.locator(".collab-invite-write");
    await expect(invite).toHaveValue(/^screenplay:\/\/join\?/);
    await runCommand(guest.page, "collab.join");
    await guest.page.locator(".collab-join-input").fill(await invite.inputValue());
    await guest.page.locator(".collab-join-submit").click();
    await expect.poll(() => ids(guest.page)).toEqual(idsA);

    const add = (page: Page, text: string) => page.evaluate((t) => {
      const s = (window as any).__app.session;
      s.edit(() => s.doc.insertParagraph(s.doc.paragraphs().length, { type: "action", runs: [{ text: t }] }));
    }, text);
    await Promise.all([add(guest.page, "From the guest."), add(a, "From the host."), add(b, "Only in the other script.")]);
    await expect.poll(async () => (await lines(a)).length).toBe(6);
    await expect.poll(async () => JSON.stringify(await lines(guest.page))).toBe(JSON.stringify(await lines(a)));
    expect(await lines(b)).toEqual([["newAct", "ACT ONE"], ["sceneHeading", "INT. BAKERY - DAY"], ["action", "Nell kneads dough."], ["endOfAct", "END OF ACT ONE"], ["action", "Only in the other script."]]);
    expect(JSON.stringify(await lines(a))).not.toContain("Only in the other script.");
  } finally {
    for (const run of [host, guest]) {
      await run.electronApp.evaluate(({ app }) => void setTimeout(() => app.exit(0), 10)).catch(() => undefined);
      await run.electronApp.close().catch(() => undefined);
    }
  }
});
