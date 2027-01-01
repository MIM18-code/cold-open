// Retakes the pictures docs/guide uses, from the built app: npm run build && node scripts/guide-pictures.mjs [name…]
// images/panel-tableRead.png comes from guide-videos.mjs, which has a voice. Uses the guide's sample script and a throwaway profile. The lists of open Backlot projects and local AI are
// stubbed, so nothing from this Mac appears in a picture.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron as electron } from "@playwright/test";

const desktop = resolve(import.meta.dirname, ".."), guide = resolve(desktop, "../../docs/guide");
const sample = join(guide, "sample/Night-Ferry-tagged.fdx");
const wanted = process.argv.slice(2);

const command = (id) => (page) => page.evaluate((id) => window.__app.runCommand(id), id);
const panel = (id) => (page) => page.evaluate((id) => window.__app.togglePanel(id, true), id);
const view = (id) => (page) => page.evaluate((id) => window.__app.setView(id), id);
const settings = (id) => (page) => page.evaluate((id) => window.__app.openModal("workspace.settings", { section: id }), id);

/** File name, how to reach it, and whether it starts from the sample or the first-run screen. */
const pictures = [
  ["00-first-run", async () => {}, "new"],
  ["01-script", async () => {}],
  ["panel-characters", (page) => page.getByRole("button", { name: "Characters", exact: true }).or(page.getByRole("tab", { name: "Characters", exact: true })).first().click()],
  ["view-cards", view("cards")],
  ["view-storyMap", view("storyMap")],
  ["cmd-revisions.newSet", command("revisions.newSet")],
  ["cmd-delivery.open", async (page) => { await command("delivery.open")(page); await page.waitForTimeout(1500); }],
  ["settings-appearance", settings("appearance")],
  ["settings-ai", settings("ai")],
  ["ai-setup", (page) => page.evaluate(() => window.__app.openModal("ai.setup"))],
  ["panel-dictation", panel("dictation")],
  ["panel-proofread", async (page) => {
    // The sample has no mistakes, so the picture plants three in its first scene.
    await page.evaluate(() => {
      const { session } = window.__app, slips = [["A TICKET AGENT waves", "waves", "wave"], ["Rain on the windshield", "windshield", "windsheild"], ["Twelve minutes", "Plenty", "Your late. Plenty"]];
      session.edit(() => { for (const [start, was, now] of slips) {
        const { id, runs } = session.doc.paragraphs().find(({ runs }) => runs.map((run) => run.text).join("").startsWith(start)), at = runs.map((run) => run.text).join("").indexOf(was);
        session.doc.deleteText(id, at, was.length);
        session.doc.insertText(id, at, now);
      } });
    });
    await command("proofread.check")(page);
    await page.waitForTimeout(3000);
  }],
  ["panel-breakdown", panel("breakdown")],
  ["panel-backlot.productionChanges", panel("backlot.productionChanges")],
  ["panel-collab", panel("collab")],
];

async function take([name, reach, start]) {
  const profile = mkdtempSync(join(tmpdir(), "screenplay-e2e-guide-"));
  const app = await electron.launch({
    args: [desktop, `--user-data-dir=${profile}`, "--force-device-scale-factor=1"],
    env: { ...process.env, SCREENPLAY_E2E: "1" },
  });
  try {
    const page = await app.firstWindow();
    await page.waitForSelector(".shell");
    await app.evaluate(({ BrowserWindow, dialog, ipcMain, nativeTheme }, sample) => {
      nativeTheme.themeSource = "light";
      BrowserWindow.getAllWindows()[0].setContentSize(1440, 900);
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [sample] });
      ipcMain.removeHandler("backlot:running");
      ipcMain.handle("backlot:running", () => []);
      ipcMain.removeHandler("ai:local-setup");
      ipcMain.handle("ai:local-setup", () => ({ installed: false, running: false, model: false }));
    }, sample);
    await page.evaluate(() => window.__app.setSetting("collab.name", "Alex Morgan"));
    if (start !== "new") {
      await page.evaluate(() => window.__app.runCommand("file.open"));
      await page.getByText("A TICKET AGENT waves").first().waitFor();
    }
    await reach(page);
    await page.waitForTimeout(1200);
    await page.evaluate(() => document.activeElement?.blur());
    await page.screenshot({ path: join(guide, "images", `${name}.png`), scale: "css" });
    await page.evaluate(() => { window.__app.session.dirty = false; });
    console.log(name);
  } finally {
    // Wait for Chromium to finish writing Session Storage before removing this profile.
    const child = app.process();
    const closed = child.exitCode === null && child.signalCode === null
      ? new Promise(resolve => child.once("exit", resolve)) : Promise.resolve();
    await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
    await closed;
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}

const queue = pictures.filter(([name]) => !wanted.length || wanted.includes(name));
let failed = false;
await Promise.all(Array.from({ length: 3 }, async () => {
  for (let next; (next = queue.shift());) await take(next).catch((error) => { failed = true; console.error(next[0], error.message); });
}));
if (failed) process.exitCode = 1;
