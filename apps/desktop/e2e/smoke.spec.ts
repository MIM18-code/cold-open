import { expect, test } from "@playwright/test";

import { close, launch } from "./helpers.ts";

test("the app opens a window with the shell", async () => {
  const { electronApp, page } = await launch();
  await expect(page.locator(".titlebar-name")).toHaveText(/Untitled/);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.waitForTimeout(500);
  expect(errors).toEqual([]);
  await electronApp.close();
});

test("a 900 by 700 window keeps every writing panel discoverable", async () => {
  const { electronApp, page } = await launch();
  try {
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(900, 700));
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(900);
    await page.waitForSelector(".editor-pm");
    await page.evaluate(() => {
      const app = (window as any).__app;
      app.togglePanel(app.panels.find((p: any) => p.side === "left").id, true);
      app.togglePanel(app.panels.find((p: any) => p.side === "right").id, true);
    });
    await expect(page.locator(".sidepanel")).toHaveCount(2);
    await expect(page.locator(".sidepanel-left")).toBeHidden();
    // The header shows the open panel's full name; its menu lists every panel by name.
    const header = page.locator(".sidepanel-right .panel-picker-title");
    const menu = page.getByRole("menu", { name: "Panels" });
    await header.click();
    const items = menu.getByRole("menuitemradio");
    const registered = await page.evaluate(() => (window as any).__app.panels
      .filter((panel: any) => panel.side === "right").map((panel: any) => panel.title).sort());
    expect((await items.allTextContents()).sort()).toEqual(registered);
    // It opens on the panel in use, and the arrow keys, Home, End and Escape work as in a Mac menu.
    await expect(menu.locator('[aria-checked="true"]')).toBeFocused();
    await page.keyboard.press("Home");
    await expect(items.first()).toBeFocused();
    await page.keyboard.press("End");
    await expect(items.last()).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(items.first()).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(header).toBeFocused();
    // Every panel opens from the menu and shows its whole name, and the menu stays inside the window.
    for (const title of registered as string[]) {
      await header.click();
      const box = (await menu.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(900);
      expect(box.y + box.height).toBeLessThanOrEqual(700);
      await menu.getByRole("menuitemradio", { name: title, exact: true }).click();
      await expect(header).toHaveText(title);
    }
    // Ask takes the keyboard, as its command does, so a question can be typed at once.
    await header.click();
    await menu.getByRole("menuitemradio", { name: "Ask", exact: true }).click();
    await expect(page.locator(".sidepanel-right textarea")).toBeFocused();
    const clippedLabels = await page.locator(".titlebar button, .panel-picker button, .panel-picker-title span").evaluateAll((buttons) =>
      buttons.filter((button) => button.scrollWidth > button.clientWidth + 1).map((button) => button.textContent?.trim()));
    expect(clippedLabels, "header actions and the panel name must show their complete labels").toEqual([]);
    await page.getByRole("button", { name: /^Close / }).first().click();
    await expect(page.locator(".sidepanel-right")).toHaveCount(0);
  } finally {
    await close(electronApp, page);
  }
});


test("Fit width protects readability and restores the scene sidebar without changing preferences", async () => {
  const { electronApp, page } = await launch();
  try {
    const resize = async (width: number) => {
      await electronApp.evaluate(({ BrowserWindow }, value) => {
        BrowserWindow.getAllWindows()[0]!.setContentSize(value, 700);
      }, width);
      await expect.poll(() => page.evaluate(() => innerWidth)).toBe(width);
    };
    await resize(900);
    await page.waitForSelector(".editor-pm");
    await page.evaluate(() => {
      const app = (window as any).__app;
      app.togglePanel("navigator", true);
      app.togglePanel("proofread", true);
    });
    const scenes = page.locator(".sidepanel-left");
    const toggle = page.getByRole("button", { name: "Toggle left sidebar" });
    const scale = () => page.locator(".editor-view").evaluate((element) =>
      Number(getComputedStyle(element).getPropertyValue("--editor-zoom")));
    const preferredPanel = () => page.evaluate(() => (window as any).__app.ui.leftPanel);
    await expect(scenes).toBeHidden();
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(await preferredPanel()).toBe("navigator");
    await expect.poll(scale).toBeGreaterThanOrEqual(0.82);

    await expect.poll(() => page.locator(".editor-scroll").evaluate((element) =>
      element.scrollWidth - element.clientWidth)).toBe(0);
    expect(await page.locator(".editor-p").first().evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(13);
    const margins = await page.locator(".editor-scroll").evaluate((element) => {
      const page = element.querySelector(".editor-frame")!.getBoundingClientRect();
      const viewport = element.getBoundingClientRect();
      return [page.left - viewport.left, viewport.left + element.clientWidth - page.right];
    });
    expect(Math.abs(margins[0]! - margins[1]!)).toBeLessThanOrEqual(1);
    await resize(1280);
    await expect(scenes).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await resize(900);
    await expect(scenes).toBeHidden();
    await toggle.click();
    await expect(scenes).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await expect.poll(scale).toBeGreaterThanOrEqual(0.82);
    await expect.poll(() => page.locator(".editor-scroll").evaluate((element) =>
      element.scrollWidth - element.clientWidth)).toBeGreaterThan(0);

    await expect.poll(() => page.locator(".editor-scroll").evaluate((element) =>
      (element as HTMLElement).offsetHeight - element.clientHeight)).toBeGreaterThan(0);
    await page.locator(".editor-scroll").evaluate((element) => { element.scrollLeft = element.scrollWidth; });
    expect(await page.locator(".editor-scroll").evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);

    // Closing the assistant resets the temporary override; reopening protects the page again.
    await page.evaluate(() => (window as any).__app.togglePanel("proofread", false));
    await expect(page.locator(".sidepanel-right")).toHaveCount(0);
    await expect(scenes).toBeVisible();
    await page.evaluate(() => (window as any).__app.togglePanel("proofread", true));
    await expect(scenes).toBeHidden();
    await page.evaluate(() => (window as any).__app.togglePanel("proofread", false));
    await expect(page.locator(".sidepanel-right")).toHaveCount(0);
    await expect(scenes).toBeVisible();
    expect(await preferredPanel()).toBe("navigator");

    // An intentional close is a real preference, not a temporary collapse to restore later.
    await toggle.click();
    await resize(1280);
    await expect(scenes).toHaveCount(0);
    expect(await preferredPanel()).toBeNull();
  } finally {
    await close(electronApp, page);
  }
});

test("the smallest window keeps every writing tool on screen", async () => {
  const { electronApp, page } = await launch();
  try {
    await page.waitForSelector(".writingbar");
    const minimum = await electronApp.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      const [width, height] = window.getMinimumSize();
      window.setContentSize(width!, height!);
      return width!;
    });
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThanOrEqual(minimum);
    const offscreen = () => page.evaluate(() => {
      const bar = document.querySelector(".writingbar")!.getBoundingClientRect();
      return Array.from(document.querySelectorAll(".writingbar button, .writingbar select"))
        .filter((control) => { const box = control.getBoundingClientRect(); return box.width > 0 && (box.right > bar.right + 0.5 || box.left < bar.left - 0.5 || box.bottom > bar.bottom + 0.5); })
        .map((control) => control.getAttribute("aria-label") ?? control.textContent?.trim());
    });
    expect(await offscreen()).toEqual([]);
    // Comfortable control spacing has taller controls and its own rows.
    await page.evaluate(() => (window as any).__app.setSetting("appearance.density", "comfortable"));
    await expect(page.locator("html")).toHaveAttribute("data-density", "comfortable");
    expect(await offscreen()).toEqual([]);
  } finally {
    await close(electronApp, page);
  }
});
