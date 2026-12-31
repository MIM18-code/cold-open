// Remakes the captioned videos docs/guide uses, from the built app:
//   npm run build && node scripts/guide-videos.mjs [--out folder] [name…]
// Every caption is edited before recording. Watch each finished video before publishing it.
//
// Two videos need more than the build:
//   breakdown-to-backlot    Backlot's built service (~/backlot/packages/service/dist). A Night Ferry project is made for
//                           the take in ~/cold-open-video-demo and removed afterwards.
//   format-draft-dictation  OPENAI_API_KEY in the environment. The passage below is sent to OpenAI on every take.
// table-read downloads its voice (about 165 MB) on every take, with the app's own button. A source build has no voice
// helper of its own, so it borrows the one inside /Applications/Cold Open.app. It also retakes images/panel-tableRead.png.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { guide, record, sample } from "./guide-video.mjs";

const args = process.argv.slice(2);
const outAt = args.indexOf("--out");
const out = outAt < 0 ? join(guide, "videos") : args.splice(outAt, 2)[1];

/**
 * A Night Ferry production open in the real Backlot service. The service gets a home folder of its own, so it neither
 * reads nor lists anything from the Backlot on this Mac, and the app looks for running projects in the same place.
 */
async function backlotProject() {
  const service = join(homedir(), "backlot/packages/service/dist");
  const root = join(homedir(), "cold-open-video-demo");
  mkdirSync(root, { recursive: true });
  const home = mkdtempSync(join(root, "take-")), folder = join(home, "Night Ferry"), project = join(folder, "project.json");
  const env = { ...process.env, HOME: home, BACKLOT_AUTO_SYNOPSIS: "0" };
  let running;
  const stop = async () => {
    if (running && running.exitCode === null && running.signalCode === null) {
      const ended = once(running, "exit");
      running.kill("SIGTERM");
      await ended;
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    if (!readdirSync(root).length) rmdirSync(root);
  };
  try {
    const make = spawn(process.execPath, ["--input-type=module", "-e",
      `import { createProjectFile } from ${JSON.stringify(pathToFileURL(join(service, "create-project.js")).href)};
       createProjectFile({ path: ${JSON.stringify(project)}, freshFolder: true, title: "Night Ferry", preparedBy: "Alex Morgan" });`],
    { env, stdio: ["ignore", "inherit", "inherit"] });
    if ((await once(make, "exit"))[0] !== 0) throw new Error("Backlot could not make the project");
    const script = join(folder, "Night Ferry.fdx");
    copyFileSync(sample, script);

    running = spawn(process.execPath, [join(service, "cli.js"), project], { env, stdio: ["ignore", "pipe", "inherit"] });
    const failed = once(running, "exit").then(() => { throw new Error("Backlot stopped while starting"); });
    failed.catch(() => {});
    const [line] = await Promise.race([once(createInterface(running.stdout), "line"), failed]);
    const runs = join(home, ".backlot/run"), [file] = readdirSync(runs).filter((name) => name.endsWith(".json"));
    const { token } = JSON.parse(readFileSync(join(runs, file), "utf8"));
    const importScript = async (options) => {
      const response = await fetch(`${JSON.parse(line).url}/breakdown/import`, {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ fdxPath: script, mode: "merge", castMode: "add", revisionLabel: "First draft", ...options }),
      });
      if (!response.ok) throw new Error(`Backlot refused the script: ${await response.text()}`);
      return response.json();
    };
    // The production already has the first draft, so the video sends an update.
    const { planToken } = await importScript({ plan: true });
    await importScript({ planToken });
    return { workRoot: home, home, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** The voice helper is compiled for the released app. A source build looks for it here. */
async function voiceHelper() {
  const place = resolve(import.meta.dirname, "../../../native/voice-helper/.build/release");
  if (existsSync(join(place, "voice-helper"))) return {};
  const released = "/Applications/Cold Open.app/Contents/Resources/voice-helper";
  if (!existsSync(join(released, "voice-helper"))) throw new Error("Build native/voice-helper or install Cold Open first");
  const made = mkdirSync(join(place, ".."), { recursive: true });
  symlinkSync(released, place);
  return { stop: () => { if (lstatSync(place).isSymbolicLink()) unlinkSync(place); if (made) rmdirSync(made); } };
}

const rough = "Interior ferry engine room night. Milo taps the pressure gauge with a wrench. Dana climbs down the ladder. "
  + "Milo says you're late. Dana says I'm early for tomorrow.";

let backlotHome;
const videos = [
  {
    name: "getting-started",
    setup: async ({ saveAs }) => { await saveAs("Night Ferry.screenplay"); },
    steps: [
      { caption: "Type a scene heading and press Return.", act: async ({ type, press }) => { await type("int. ferry - engine room - night"); await press("Enter"); } },
      { caption: "The next line is action.", act: async ({ type, press }) => { await type("Dana kneels at the engine and opens her tool bag."); await press("Enter"); } },
      { caption: "Press Tab for a character name, then Return for dialogue.", act: async ({ type, press }) => { await press("Tab"); await type("dana"); await press("Enter"); await type("Hand me the torque wrench."); await press("Enter"); } },
      { caption: "Type INT. or EXT. to start another scene.", act: async ({ type, press }) => { await type("ext. ferry - upper deck - night"); await press("Enter"); await type("Wind. Rain. Passengers huddle under the overhang."); } },
      { caption: "Click Save script… and choose where to save it.", act: async ({ page, click }) => { await click(page.getByRole("button", { name: "Save script…" })); } },
      { caption: "Click a scene in the list to go to it.", act: async ({ page, click }) => { await click(page.getByRole("listbox", { name: "Scenes" }).getByRole("option").filter({ hasText: "ENGINE ROOM" })); } },
      { caption: "Cards shows the whole script, one card per scene.", hold: 1800, act: async ({ page, click }) => { await click(page.getByRole("navigation", { name: "Writing workspace" }).getByRole("button", { name: "Cards", exact: true })); } },
    ],
  },
  {
    name: "ai-setup",
    setup: async ({ openNightFerry }) => { await openNightFerry(); },
    steps: [
      { caption: "Choose Tools > Set Up AI…", act: async ({ page, command }) => { await command("ai.setup"); await page.getByRole("dialog").getByRole("button", { name: "Set up local AI" }).waitFor(); } },
      { caption: "Sign in with ChatGPT uses the ChatGPT plan you already have.", hold: 1500, act: async ({ page, moveTo }) => { await moveTo(page.getByRole("dialog").getByRole("button", { name: "Sign in with ChatGPT" })); } },
      { caption: "Set up local AI installs Ollama and a free model that runs on your Mac (about 4 GB).", hold: 1800, act: async ({ page, moveTo }) => { await moveTo(page.getByRole("dialog").getByRole("button", { name: "Set up local AI" })); } },
      { caption: "To use Claude, OpenAI or Gemini, add your API key in Settings.", hold: 1500, act: async ({ page, click }) => { await click(page.getByRole("dialog").getByRole("button", { name: "Add an API key in Settings…" })); } },
      { caption: "Pick the provider, then paste your key.", hold: 1500, act: async ({ page, choose, click, wait }) => {
        await choose(page.getByRole("combobox", { name: "Provider", exact: true }), "Anthropic");
        await wait(700);
        await click(page.getByLabel(/^Anthropic.* API key$/));
      } },
      { caption: "Once AI is set up, choose Tools > Ask About the Script and type a question.", hold: 1800, act: async ({ page, press, command, click, type }) => {
        await press("Escape");
        await command("assistant.open");
        await click(page.getByRole("textbox", { name: "Ask about the script" }));
        await type("Which scenes is Milo in?");
      } },
    ],
  },
  {
    name: "breakdown-to-backlot",
    backlot: true,
    prepare: async () => { const outside = await backlotProject(); backlotHome = outside.home; return outside; },
    setup: async ({ app, page, openNightFerry }) => {
      await app.evaluate(({ dialog }, home) => {
        process.env.HOME = home;
        // Mac sheets are outside the page. Backlot's two questions get a yes, and anything else gets the safe answer.
        const yes = { "Connect this script to “Night Ferry” in Backlot?": 1, "Update “Night Ferry” in Backlot with this draft?": 1 };
        dialog.showMessageBox = async (...given) => {
          const { message, cancelId = 0 } = given.at(-1);
          return { response: yes[message] ?? cancelId, checkboxChecked: false };
        };
      }, backlotHome);
      await openNightFerry();
      await page.evaluate(() => window.__app.togglePanel("breakdown", true));
    },
    steps: [
      { caption: "Select a prop in the script.", act: async ({ words, moveTo, page, wait }) => {
        const [box] = await words("thermos"), at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        await moveTo(at);
        await wait(200);
        await page.mouse.dblclick(at.x, at.y, { delay: 50 });
        await wait(500);
        await moveTo({ x: at.x + 60, y: at.y + 60 });
      } },
      { caption: "In Breakdown, click Tag Selected Text…", act: async ({ page, click }) => { await click(page.getByRole("complementary", { name: "right sidebar" }).getByRole("button", { name: "Tag Selected Text…" })); } },
      { caption: "Check the category, then click Apply breakdown tag.", hold: 1500, act: async ({ page, choose, click, press, wait }) => {
        const dialog = page.getByRole("dialog", { name: "Tag Selected Text" });
        await choose(dialog.getByRole("combobox", { name: "Category", exact: true }), "Props");
        await wait(500);
        await click(dialog.getByRole("button", { name: "Apply breakdown tag" }));
        // The selection hides the new underline.
        await wait(500);
        await press("ArrowRight");
      } },
      { caption: "Open your production in Backlot, then choose File > Review Draft in Backlot…", act: async ({ page, command, moveTo }) => {
        await command("backlot.handoff");
        const connect = page.getByRole("dialog").getByRole("button", { name: "Connect to “Night Ferry”" });
        await connect.waitFor();
        await moveTo(connect);
      } },
      { caption: "Click Connect and confirm, then click Preview changes.", act: async ({ page, click, wait }) => {
        const dialog = page.getByRole("dialog");
        await click(dialog.getByRole("button", { name: "Connect to “Night Ferry”" }));
        await dialog.getByRole("button", { name: "Preview changes" }).waitFor();
        await wait(900);
        await click(dialog.getByRole("button", { name: "Preview changes" }));
        await dialog.getByRole("heading", { name: /^Preview from/ }).waitFor();
      } },
      { caption: "Check what will change. Nothing has been sent yet.", hold: 2500, act: async ({ page, click }) => {
        await click(page.getByRole("dialog").getByText(/^Scenes matched to|^Unchanged scenes/).first());
      } },
      { caption: "Click Update Backlot… and confirm to send the draft.", hold: 2500, act: async ({ page, click }) => {
        await click(page.getByRole("dialog").getByRole("button", { name: "Update Backlot…" }));
        await page.getByRole("dialog").getByText(/^Applied to Night Ferry/).waitFor();
      } },
    ],
  },
  {
    name: "movie-magic-export",
    setup: async ({ app, page, files, command, drag, choose, openNightFerry }) => {
      await openNightFerry();
      // The sample has props and a vehicle. The caption names wardrobe, so the script gets some.
      await drag("reading glasses");
      await command("tags.selection");
      const dialog = page.getByRole("dialog", { name: "Tag Selected Text" });
      await choose(dialog.getByRole("combobox", { name: "Category", exact: true }), "Wardrobe");
      await dialog.getByRole("button", { name: "Apply breakdown tag" }).click();
      await page.evaluate(() => window.__app.runCommand("file.save"));
      await page.waitForFunction(() => !window.__app.session.dirty && !document.querySelector(".toast"));
      // Back to the empty script the app starts with: File > New would open a second window.
      await page.evaluate(() => window.__app.setSession(window.__app.session.constructor.untitled()));
      await page.getByRole("button", { name: "Open…", exact: true }).waitFor();
      await app.evaluate(({ dialog }, { script, exported }) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [script] });
        // The save sheet stays up until the caption about it, as it would for a writer choosing a folder.
        dialog.showSaveDialog = () => new Promise((done) => { globalThis.guideVideoSave = () => done({ canceled: false, filePath: exported }); });
      }, { script: join(files, "Night Ferry.screenplay"), exported: join(files, "Night Ferry.sex") });
    },
    steps: [
      { caption: "Open the script you want to schedule.", hold: 1400, act: async ({ page, click }) => {
        await click(page.getByRole("button", { name: "Open…", exact: true }));
        await page.getByText("A TICKET AGENT waves").first().waitFor();
      } },
      { caption: "Open Breakdown to see props, wardrobe and other tags underlined in the script.", hold: 2000, act: async ({ page, showPanel, words, moveTo }) => {
        await showPanel("Breakdown");
        await page.getByRole("complementary", { name: "right sidebar" }).getByText(/^Scene \d+:/).waitFor();
        const [box] = await words("flashlight");
        await moveTo({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
      } },
      { caption: "Choose File > Export Movie Magic Scheduling (.sex)…", act: async ({ command }) => { await command("file.exportSex"); } },
      { caption: "Choose where to save the file.", hold: 1500, act: async ({ app, page, files }) => {
        await app.evaluate(() => globalThis.guideVideoSave());
        await page.getByText("Exported Night Ferry.sex").waitFor();
        const text = readFileSync(join(files, "Night Ferry.sex"), "latin1");
        if (!text.includes("canvas tool bag") || !text.includes("reading glasses") || !text.includes("ISLAND DOCK")) throw new Error("The export is missing scenes or tags");
      } },
      { caption: "Import that file into Movie Magic Scheduling. The scenes and tags come with it.", hold: 1800, act: async ({ page, moveTo, wait }) => {
        const scenes = page.getByRole("listbox", { name: "Scenes" }).getByRole("option");
        await moveTo(scenes.first());
        await wait(300);
        await moveTo(scenes.last());
      } },
      { caption: "Keep your Cold Open file as the master. The export leaves out your notes and drafts.", hold: 1800, act: async ({ page, moveTo }) => {
        await moveTo(page.getByRole("banner").getByText("Night Ferry", { exact: true }));
      } },
    ],
  },
  {
    name: "table-read",
    prepare: voiceHelper,
    setup: async ({ openNightFerry }) => { await openNightFerry(); },
    steps: [
      { caption: "Click Table Read.", act: async ({ page, click }) => {
        await click(page.getByRole("banner").getByRole("button", { name: "Table Read" }));
        await page.getByRole("button", { name: "Download voice" }).waitFor();
      } },
      { caption: "The first time, click Download voice. It runs on your Mac.", hold: 1800,
        act: async ({ page, click }) => { await click(page.getByRole("button", { name: "Download voice" })); },
        offCamera: async ({ app, page, wait }) => {
          await page.getByRole("region", { name: "Table Read" }).getByRole("button", { name: "Play", exact: true }).waitFor({ timeout: 600_000 });
          await wait(600);
          // The guide's picture of the panel, taken here because only this take has a voice. It is the size of the others.
          const pointer = page.locator("html > div[popover]"), resize = (width, height) => app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size), [width, height]);
          const [width, height] = await page.evaluate(() => [innerWidth, innerHeight]);
          await pointer.evaluate((element) => { element.style.visibility = "hidden"; });
          await resize(1440, 900);
          await wait(1500);
          await page.screenshot({ path: join(guide, "images/panel-tableRead.png"), scale: "css" });
          await resize(width, height);
          await pointer.evaluate((element) => { element.style.visibility = ""; });
          await wait(1500);
        } },
      { caption: "Choose what to read: the whole script, one scene or only the dialogue.", hold: 1200, act: async ({ page, choose, wait }) => {
        const mode = page.getByRole("combobox", { name: "Listening mode" });
        await wait(600);
        await choose(mode, "Full script");
        await wait(1100);
        await choose(mode, "Dialogue only");
      } },
      { caption: "Each character gets a voice, and you can pick another.", hold: 1300, act: async ({ page, choose, scrollTo, moveTo, wait }) => {
        const voice = page.getByRole("combobox", { name: "Voice for MILO", exact: true });
        await moveTo(page.getByRole("heading", { name: "Voices" }));
        await scrollTo(voice, 150);
        await wait(700);
        const other = await voice.evaluate((element) => Array.from(element.options).find((option) => option.value && !option.selected && /^[A-Z]/.test(option.label)).label.split(" ·")[0]);
        await choose(voice, other);
      } },
      { caption: "Click Play. The script follows along as Cold Open reads.", hold: 9000, act: async ({ page, click, scrollTo }) => {
        const panel = page.getByRole("region", { name: "Table Read" }), play = panel.getByRole("button", { name: "Play", exact: true });
        await scrollTo(play);
        await click(play);
        await panel.getByRole("button", { name: "Pause", exact: true }).waitFor();
      } },
    ],
  },
  {
    name: "format-draft-dictation",
    setup: async ({ app, page, saveAs }) => {
      if (!process.env.OPENAI_API_KEY) throw new Error("Set OPENAI_API_KEY to record this video");
      // The app gets a placeholder. The real key joins the request on its way out, so it is never typed, shown or saved.
      await app.evaluate(() => {
        const send = globalThis.fetch;
        globalThis.fetch = (url, init = {}) => {
          if (new URL(String(url)).origin !== "https://api.openai.com") return send(url, init);
          const headers = new Headers(init.headers);
          headers.set("authorization", `Bearer ${process.env.OPENAI_API_KEY}`);
          if (process.env.OPENAI_ORG_ID) headers.set("openai-organization", process.env.OPENAI_ORG_ID);
          return send(url, { ...init, headers });
        };
      });
      await page.evaluate(async (first) => {
        const app = window.__app;
        app.session.edit(() => app.session.doc.load({ titlePage: [], paragraphs: first.map(([type, text], i) => ({ id: `p${i}`, type, ...(type === "sceneHeading" ? { sceneId: `s${i}` } : {}), runs: text ? [{ text }] : [] })) }));
        await app.setSetting("ai.provider", "openai");
        await window.desktop.invoke("ai:set-key", "openai", "placeholder");
      }, [["sceneHeading", "EXT. HARBOR PARKING LOT - NIGHT"], ["action", "Dana grabs her tool bag from the truck and runs for the ferry."], ["transition", "CUT TO:"], ["action", ""]]);
      await saveAs("Night Ferry.screenplay");
      await page.evaluate(() => window.__app.runCommand("file.saveAs"));
      await page.waitForFunction(() => window.__app.session.name === "Night Ferry" && !document.querySelector(".toast"));
      await page.evaluate(() => { window.__app.editor.setSelection({ paragraphId: "p3", offset: 0 }); window.__app.editor.focus(); });
    },
    steps: [
      { caption: "Type or paste a scene in plain text.", act: async ({ type }) => { await type(rough, 26); } },
      { caption: "Select it and click Format Draft.", hold: 300, act: async ({ page, drag, click }) => {
        await drag(rough);
        await click(page.getByRole("button", { name: "Format Draft", exact: true }));
      } },
      { caption: "Cold Open turns it into scene headings, action and dialogue.", hold: 4000, act: async ({ page }) => {
        await page.waitForFunction(() => window.__app.session.script().paragraphs.some((line) => line.type === "character" && line.runs[0]?.text === "MILO"), undefined, { timeout: 60_000 });
        const lines = await page.evaluate(() => window.__app.session.script().paragraphs.slice(3).map((line) => `${line.type}: ${line.runs.map((run) => run.text).join("")}`));
        console.log(lines.join("\n"));
      } },
      { caption: "Press Command-Z to go back to your own version.", hold: 2200, act: async ({ press }) => { await press("Meta+z"); },
        // The note about the formatting outlives the undo, so the video skips ahead to when it has gone.
        offCamera: async ({ page }) => { await page.waitForFunction(() => !document.querySelector(".toast")); } },
      { caption: "Click Dictate to talk instead of typing. The text appears at the end of the script.", hold: 2600, act: async ({ page, moveTo }) => {
        await moveTo(page.getByRole("group", { name: "Dictation" }).getByRole("button", { name: /^Dictate/ }));
      } },
    ],
  },
];

const names = args.length ? args : videos.map((video) => video.name);
const queue = names.map((name) => {
  const video = videos.find((candidate) => candidate.name === name);
  if (!video) throw new Error(`No video is called ${name}`);
  return video;
});
// One at a time: a second app on the same Mac makes the first one stutter.
for (const video of queue) {
  await record(video, out)
    .then(({ seconds, frames }) => console.log(`${video.name}: ${seconds.toFixed(1)} seconds, ${frames} frames`))
    .catch((error) => { process.exitCode = 1; console.error(video.name, error); });
}
