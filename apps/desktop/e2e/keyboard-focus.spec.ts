// Pressing a button never costs the writer their place: the next words go in the script, and a dialog keeps the keyboard.
import { expect, test, type Page } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { close, launch, runCommand } from "./helpers.ts";

const focused = (page: Page) => page.evaluate(() => {
  const at = document.activeElement as HTMLElement;
  return at === document.body ? "nothing" : at.closest(".editor-pm") ? "script" : at.getAttribute("aria-label") || at.textContent!.trim();
});
const words = (page: Page) => page.evaluate(() => (window as any).__app.session.script().paragraphs.map((p: any) => p.runs.map((r: any) => r.text).join("")));

test("typing goes on in the script after any title bar or status bar button", async () => {
  const { electronApp, page } = await launch();
  try {
    await page.locator(".editor-pm").focus();
    await page.keyboard.type("START.");
    await page.evaluate(() => (window as any).__app.toast("Something failed.", "error"));
    await expect(page.locator(".statusbar").getByRole("button", { name: "1 recent error" })).toBeVisible();
    await page.locator(".toast-close").click();
    await page.keyboard.type(" MESSAGE OFF");
    const names = await page.evaluate(() => [...document.querySelectorAll<HTMLButtonElement>(".titlebar button:enabled, .statusbar button:enabled")]
      .filter((el) => el.checkVisibility() && !el.closest(".writing-navigation")).map((el, i) => { el.dataset.press = String(i); return el.getAttribute("aria-label") || el.textContent!.trim(); }));
    for (const name of ["Reports", "Settings"]) expect(names.some((each) => each.startsWith(name)), name).toBe(true);
    let expected = (await words(page)).join("");
    for (const [i, name] of names.entries()) {
      // Save opens a system window.
      if (name.startsWith("Save")) continue;
      await page.locator(`[data-press="${i}"]`).click();
      await page.waitForTimeout(250);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(150);
      await page.keyboard.type(` GO ON ${i}`);
      expected += ` GO ON ${i}`;
      expect((await words(page)).join("").replace(/\s+/g, " "), name).toBe(expected.replace(/\s+/g, " "));
    }
  } finally { await close(electronApp, page); }
});

test("a script opened from the start list takes the typing at once", async () => {
  const first = await launch();
  const file = join(first.userData, "Pier.fountain");
  writeFileSync(file, "INT. PIER - NIGHT\n\nWater.\n");
  await close(first.electronApp, first.page);
  const opened = await launch([file], first.userData);
  await expect.poll(() => words(opened.page)).toContain("Water.");
  await close(opened.electronApp, opened.page);
  const { electronApp, page } = await launch([], first.userData);
  try {
    await page.getByRole("button", { name: "Pier", exact: false }).click();
    await expect.poll(() => words(page)).toContain("Water.");
    await expect.poll(() => focused(page)).toBe("script");
  } finally { await close(electronApp, page); }
});

test("a message's button leaves the caret in the script, takes its newest action, and works from the keyboard", async () => {
  const { electronApp, page } = await launch();
  try {
    const toast = (n: number) => page.evaluate((value) => {
      const w = window as any;
      w.__app.toast("Moved to Cuts.", "success", "cuts", { label: "Show", run: () => { w.__ran = value; } });
    }, n);
    const message = page.locator(".toast", { hasText: "Moved to Cuts." }), ran = () => page.evaluate(() => (window as any).__ran);
    await page.locator(".editor-pm").focus();
    await page.keyboard.type("ONE");
    await toast(1);
    await toast(2);
    await expect(message).toHaveCount(1);
    await page.keyboard.type(" TWO");
    await message.getByRole("button", { name: "Show" }).click();
    await expect(message).toHaveCount(0);
    expect(await ran()).toBe(2);
    await page.keyboard.type(" THREE");

    await toast(3);
    await message.getByRole("button", { name: "Show" }).focus();
    await page.keyboard.press("Enter");
    await expect(message).toHaveCount(0);
    expect(await ran()).toBe(3);
    await expect.poll(() => focused(page)).toBe("script");
    await page.keyboard.type(" FOUR");

    // An open dialog hides it until the dialog closes, however long that takes.
    await toast(4);
    await page.waitForTimeout(1100);
    await runCommand(page, "activity.open");
    await expect(message).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(message).toBeVisible();
    await message.getByRole("button", { name: "Dismiss message" }).click();
    await page.keyboard.type(" FIVE");
    expect(await words(page)).toEqual(["ONE TWO THREE FOUR FIVE"]);
  } finally { await close(electronApp, page); }
});

test("a dialog keeps the keyboard when the button in use is switched off or goes away", async () => {
  const { electronApp, page } = await launch();
  try {
    await page.locator(".editor-pm").focus();
    await page.keyboard.type("NELL WAITS.");
    await page.evaluate(() => { const app = (window as any).__app; app.toast("First failure.", "error"); app.toast("Second failure.", "error"); });
    await runCommand(page, "activity.open");
    await expect.poll(() => focused(page)).toBe("Close");
    await page.getByRole("button", { name: "Clear recent errors" }).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByText("No recent errors.")).toBeVisible();
    await expect.poll(() => focused(page)).toBe("Close");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect.poll(() => focused(page)).toBe("script");

    await runCommand(page, "history.open");
    const dialog = page.getByRole("dialog", { name: "Draft History" });
    await dialog.getByRole("textbox", { name: "Version name" }).fill("First");
    await dialog.getByRole("button", { name: "Save version" }).focus();
    await page.keyboard.press("Enter");
    const row = dialog.getByRole("button", { name: /^First/ });
    await expect(row).toBeFocused();
    // The system asks first, and the button is off until it is done.
    await electronApp.evaluate(() => { (globalThis as { e2eMessageBox?: () => number }).e2eMessageBox = () => 0; });
    await dialog.getByRole("button", { name: "Restore…" }).focus();
    await page.keyboard.press("Enter");
    await expect(page.locator(".toast", { hasText: "Draft restored." })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Restore…" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect.poll(() => focused(page)).toBe("script");
    await page.keyboard.press("Meta+ArrowDown");
    await page.keyboard.type(" SHE LEAVES.");
    expect(await words(page)).toEqual(["NELL WAITS. SHE LEAVES."]);
  } finally { await close(electronApp, page); }
});
