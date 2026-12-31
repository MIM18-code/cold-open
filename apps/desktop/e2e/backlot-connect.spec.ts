import { expect, test } from "@playwright/test";
import { close, launch, runCommand } from "./helpers.ts";

test("the Backlot dialog puts the keyboard on Connect once the open projects are listed, unless the writer moved it", async () => {
  const run = await launch();
  const connect = run.page.getByRole("button", { name: "Connect to “Night Ferry”", exact: true });
  const open = async (wait: number) => {
    await run.electronApp.evaluate(({ ipcMain }, ms) => {
      for (const channel of ["backlot:current", "backlot:running"]) ipcMain.removeHandler(channel);
      ipcMain.handle("backlot:current", () => null);
      ipcMain.handle("backlot:running", async () => {
        if (ms) await new Promise((resolve) => setTimeout(resolve, ms));
        return [{ id: "one", title: "Night Ferry" }];
      });
    }, wait);
    await runCommand(run.page, "backlot.handoff");
  };
  const dismiss = async () => {
    await run.page.keyboard.press("Escape");
    await expect(run.page.getByRole("dialog")).toHaveCount(0);
  };
  try {
    for (const wait of [0, 5, 20, 60, 400]) {
      await open(wait);
      await expect(connect).toBeFocused();
      // The dialog also looks after focus a frame or two later.
      await run.page.waitForTimeout(150);
      await expect(connect).toBeFocused();
      await dismiss();
    }
    await open(600);
    const live = run.page.getByText("Follow edits live", { exact: true });
    await live.click();
    await expect(connect).toBeEnabled();
    await run.page.waitForTimeout(150);
    await expect(connect).not.toBeFocused();
  } finally { await close(run.electronApp, run.page); }
});
