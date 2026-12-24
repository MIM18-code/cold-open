import { expect, test } from "@playwright/test";
import { accentFill } from "../src/shared/accent.ts";
import { close, launch } from "./helpers.ts";

test("Mac accent reaches isolated renderers and live changes keep yellow and graphite readable", async () => {
  const { electronApp, page } = await launch();
  try {
    const accent = await electronApp.evaluate(({ systemPreferences }) => systemPreferences.getAccentColor());
    const rgb = (hex: string) => `rgb(${[0, 2, 4].map((offset) => parseInt(hex.slice(offset, offset + 2), 16)).join(", ")})`;
    await page.evaluate(() => (window as any).__app.togglePanel("rewrite", true));
    // Save in the note form is the panel's one primary button.
    await page.locator(".notes-panel").getByRole("button", { name: "New note", exact: true }).click();
    await page.getByLabel("Note text").fill("Accent");
    await expect.poll(() => page.locator(".button.primary:not(:disabled)").first().evaluate((element) =>
      getComputedStyle(element).backgroundColor)).toBe(rgb(accentFill(`#${accent.slice(0, 6)}`).fill.replace("#", "")));
    const support = await page.evaluate(() => ({
      supportsKeyword: CSS.supports("color", "AccentColor"),
      resolvedSource: document.documentElement.style.getPropertyValue("--native-accent"),
      nodeAvailable: typeof (window as any).require !== "undefined",
    }));
    await test.info().attach("system-accent-resolution", {
      body: JSON.stringify({ accent, ...support }), contentType: "application/json",
    });
    expect(support.nodeAvailable).toBe(false);

    for (const theme of ["light", "dark"]) {
      await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
      for (const hex of ["0066ccff", "ffcc00ff", "808080ff"]) {
        // Simulate the Electron event, without changing the machine's System Settings.
        await electronApp.evaluate(({ systemPreferences }, value) => {
          systemPreferences.getAccentColor = () => value;
          systemPreferences.emit("accent-color-changed", {}, value);
        }, hex);
        const neutral = theme === "light"
          ? ["rgba(24, 26, 30, 0.09)", "rgb(23, 25, 28)"]
          : ["rgba(255, 255, 255, 0.1)", "rgb(233, 234, 236)"];
        for (const selector of [".view-tab.on"]) {
          await expect.poll(() => page.locator(selector).evaluate((element) => {
            const style = getComputedStyle(element);
            return [style.backgroundColor, style.color];
          })).toEqual(neutral);
        }
        // Pending saves tint the background, so even the yellow accent keeps ordinary readable text.
        await expect(page.locator('.save-state[data-pending="true"]')).toHaveCSS("color", neutral[1]!);
        // A mid-tone accent is filled slightly darker so white text reads; yellow keeps its colour and takes black.
        const fill = accentFill(`#${hex.slice(0, 6)}`);
        expect(fill.text).toBe(hex === "ffcc00ff" ? "#000000" : "#ffffff");
        for (const selector of [".button.primary:not(:disabled)"]) {
          await expect.poll(() => page.locator(selector).first().evaluate((element) => {
            const style = getComputedStyle(element);
            return [style.backgroundColor, style.color];
          })).toEqual([rgb(fill.fill.replace("#", "")), rgb(fill.text.replace("#", ""))]);
        }
      }
    }
  } finally {
    await close(electronApp, page);
  }
});
