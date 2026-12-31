// Records one captioned guide video from the built app. Used by guide-videos.mjs.
// The window stays hidden and uses a throwaway profile, so nothing from this Mac appears in a video. Frames come from
// the app's own page while real mouse and key events drive it; captions sit above the picture and never cover it.
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { _electron as electron } from "@playwright/test";

const run = promisify(execFile);
const desktop = resolve(import.meta.dirname, "..");
export const guide = resolve(desktop, "../../docs/guide");
export const sample = join(guide, "sample/Night-Ferry-tagged.fdx");

const WINDOW = { width: 1200, height: 690 }; // CSS pixels, captured at 2x
const FRAME = { width: 1440, height: 900, bar: 72 }; // the finished video; the caption bar is on top
const FPS = 30;
const FONT = "/System/Library/Fonts/SFNS.ttf";
/** Long enough to read a caption at an easy pace. */
const readingTime = (text) => Math.max(2600, 900 + text.length * 55);

const POINTER = `<svg xmlns="http://www.w3.org/2000/svg" width="22" height="30" viewBox="0 0 22 30"><path d="M2 2v21l5-5 4 9 4-2-4-8h7z" fill="#111" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>`;

/** Electron hides the real pointer from page captures, so the page draws one where the mouse events land. */
function drawPointer(svg) {
  const pointer = document.createElement("div");
  pointer.innerHTML = svg;
  pointer.style.cssText = "position:fixed;left:0;top:0;z-index:2147483647;pointer-events:none;transform:translate(600px,420px)";
  // A manual popover joins the top layer, so the pointer stays above open dialogs.
  pointer.popover = "manual";
  pointer.style.cssText += ";margin:0;border:0;padding:0;background:none;overflow:visible;inset:0 auto auto 0";
  document.documentElement.append(pointer);
  pointer.showPopover();
  addEventListener("mousemove", (event) => { pointer.style.transform = `translate(${event.clientX - 2}px,${event.clientY - 2}px)`; }, true);
  addEventListener("mousedown", (event) => {
    pointer.hidePopover(); pointer.showPopover();
    const ring = document.createElement("div");
    ring.style.cssText = `position:absolute;left:-14px;top:-14px;width:32px;height:32px;border-radius:50%;border:2px solid #2f6fed;box-sizing:border-box`;
    pointer.append(ring);
    ring.animate([{ transform: "scale(.4)", opacity: 1 }, { transform: "scale(1.25)", opacity: 0 }], { duration: 450 }).onfinish = () => ring.remove();
    void event;
  }, true);
}

function timecode(ms) {
  const part = (value, size = 2) => String(Math.floor(value)).padStart(size, "0");
  return `${part(ms / 3600000)}:${part((ms / 60000) % 60)}:${part((ms / 1000) % 60)},${part(ms % 1000, 3)}`;
}

/** Where some words are on the page, as boxes in window pixels. */
function boxesOf(root, words) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT), nodes = [];
  let all = "";
  for (let node; (node = walker.nextNode());) { nodes.push({ node, from: all.length }); all += node.data; }
  const at = all.indexOf(words);
  if (at < 0) return null;
  const point = (offset) => { const hit = nodes.findLast((entry) => entry.from <= offset); return [hit.node, offset - hit.from]; };
  const range = document.createRange();
  range.setStart(...point(at));
  const [last, offset] = point(at + words.length - 1);
  range.setEnd(last, offset + 1);
  return Array.from(range.getClientRects(), ({ x, y, width, height }) => ({ x, y, width, height })).filter((box) => box.width);
}

/**
 * @param {object} video
 * @param {string} video.name     file name without an extension
 * @param {() => Promise<{ workRoot?: string, stop?: () => Promise<void> | void }>} [video.prepare]  starts what the
 *   video needs outside the app; `workRoot` is where the throwaway profile goes, and `stop` always runs afterwards
 * @param {boolean} [video.backlot]  keep the app's real list of running Backlot projects (see prepare)
 * @param {(kit: object) => Promise<void>} [video.setup]  gets the app ready before recording starts
 * @param {Array<{ caption: string, act?: (kit: object) => Promise<void>, hold?: number, offCamera?: (kit: object) => Promise<void> }>} video.steps
 *   `offCamera` runs after the step with its time cut out of the video: a real wait, such as a download
 * @param {string} outDir
 */
export async function record(video, outDir) {
  const outside = await video.prepare?.() ?? {};
  try {
    return await take(video, outDir, outside);
  } finally {
    await outside.stop?.();
  }
}

async function take(video, outDir, outside) {
  const work = mkdtempSync(join(outside.workRoot ?? tmpdir(), "screenplay-e2e-video-"));
  const profile = join(work, "profile"), files = join(work, "Documents"), frames = join(work, "frames");
  for (const dir of [profile, files, frames]) mkdirSync(dir);
  mkdirSync(outDir, { recursive: true });
  const app = await electron.launch({
    args: [desktop, `--user-data-dir=${profile}`, "--force-device-scale-factor=2", ...(video.args ?? [])],
    env: { ...process.env, SCREENPLAY_E2E: "1", ...video.env },
  });
  try {
    const page = await app.firstWindow();
    await page.waitForSelector(".shell");
    await app.evaluate(({ BrowserWindow, ipcMain, nativeTheme }, { size, backlot }) => {
      nativeTheme.themeSource = "light";
      const window = BrowserWindow.getAllWindows()[0];
      window.setContentSize(size.width, size.height);
      // The videos are silent, and so is the Mac that records them.
      window.webContents.setAudioMuted(true);
      // Neither the Backlot projects nor the AI models on this Mac belong in a video.
      if (!backlot) {
        ipcMain.removeHandler("backlot:running");
        ipcMain.handle("backlot:running", () => []);
      }
      ipcMain.removeHandler("ai:local-setup");
      ipcMain.handle("ai:local-setup", () => ({ installed: false, running: false, model: false }));
    }, { size: WINDOW, backlot: !!video.backlot });
    await page.evaluate(() => window.__app.setSetting("collab.name", "Alex Morgan"));

    let at = { x: 600, y: 420 };
    const wait = (ms) => page.waitForTimeout(ms);
    /** Moves the pointer the way a hand does: quick in the middle, slow at both ends. */
    const moveTo = async (target) => {
      const box = "x" in target ? { ...target, width: 0, height: 0 } : await target.boundingBox();
      if (!box) throw new Error("Nothing to point at");
      const end = { x: box.x + box.width / 2, y: box.y + box.height / 2 }, start = at;
      const steps = Math.max(10, Math.round(Math.hypot(end.x - start.x, end.y - start.y) / 22));
      for (let i = 1; i <= steps; i++) {
        const t = i / steps, eased = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
        await page.mouse.move(start.x + (end.x - start.x) * eased, start.y + (end.y - start.y) * eased);
        await wait(12);
      }
      at = end;
    };
    const click = async (target, options) => { await moveTo(target); await wait(180); await page.mouse.click(at.x, at.y, { delay: 60, ...options }); await wait(250); };
    const type = async (text, delay = 62) => { for (const key of text) { await page.keyboard.type(key); await wait(delay + (key === " " ? 45 : 0)); } };
    const press = async (key) => { await wait(260); await page.keyboard.press(key); await wait(320); };
    const openSample = async () => {
      await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }); }, sample);
      await page.evaluate(() => window.__app.runCommand("file.open"));
      await page.getByText("A TICKET AGENT waves").first().waitFor();
    };
    /** The Mac's save sheet is not part of the page, so it answers by itself. */
    const saveAs = (name) => app.evaluate(({ dialog }, path) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: path }); }, join(files, name));
    const command = (id) => page.evaluate((name) => { void window.__app.runCommand(name); }, id);
    /** Night Ferry as a saved Cold Open file, the way a writer keeps it. */
    const openNightFerry = async () => {
      await openSample();
      await saveAs("Night Ferry.screenplay");
      await page.evaluate(() => window.__app.runCommand("file.saveAs"));
      await page.waitForFunction(() => window.__app.session.name === "Night Ferry" && !window.__app.session.dirty);
      await page.waitForFunction(() => !document.querySelector(".toast"));
    };
    const words = async (text) => {
      const boxes = await page.getByRole("textbox", { name: "Script" }).evaluate(boxesOf, text);
      if (!boxes?.length) throw new Error(`"${text}" is not on the page`);
      return boxes;
    };
    /** Drags across some words on the page, from the first letter to the last. */
    const drag = async (text) => {
      const boxes = await words(text), first = boxes[0], last = boxes.at(-1);
      await moveTo({ x: first.x + 1, y: first.y + first.height / 2 });
      await wait(200);
      await page.mouse.down();
      await moveTo({ x: last.x + last.width - 1, y: last.y + last.height / 2 });
      await page.mouse.up();
      await wait(250);
    };
    /** Picks from a pop-up menu by typing, as the Mac draws the open menu outside the page. */
    const choose = async (select, label) => {
      await moveTo(select);
      await wait(350);
      await select.focus();
      await page.keyboard.type(label);
      const chosen = await select.evaluate((element) => element.selectedOptions[0]?.label);
      if (!chosen?.startsWith(label)) throw new Error(`The menu shows ${chosen}, not ${label}`);
      await wait(250);
    };
    /** Scrolls the panel under the pointer until something is in view. */
    const scrollTo = async (target, margin = 90) => {
      for (let i = 0; i < 80; i++) {
        const box = await target.boundingBox();
        if (!box) throw new Error("Nothing to scroll to");
        const over = box.y + box.height > WINDOW.height - margin ? 1 : box.y < margin + 40 ? -1 : 0;
        if (!over) return;
        await page.mouse.wheel(0, over * 40);
        await wait(28);
      }
      throw new Error("Could not scroll to it");
    };
    /** Opens a panel in the right sidebar from its button and the menu in its header. */
    const showPanel = async (name) => {
      const side = page.getByRole("complementary", { name: "right sidebar" });
      if (!await side.count()) await click(page.getByRole("button", { name: "Toggle right sidebar" }));
      await wait(250);
      await click(side.getByRole("button", { name: /, choose a panel$/ }));
      await wait(450);
      await click(page.getByRole("menu", { name: "Panels" }).getByText(name, { exact: true }));
    };
    const kit = { app, page, files, wait, moveTo, click, type, press, command, words, drag, choose, scrollTo, showPanel, openSample, openNightFerry, saveAs, sample };

    await video.setup?.(kit);
    await page.evaluate(drawPointer, POINTER);
    await wait(400);

    const session = await page.context().newCDPSession(page);
    const shots = [];
    const writes = [];
    session.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
      const path = join(frames, `${String(shots.length).padStart(5, "0")}.jpg`);
      shots.push({ path, at: metadata.timestamp * 1000 });
      writes.push(Promise.resolve().then(() => writeFileSync(path, Buffer.from(data, "base64"))));
      void session.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
    });
    await session.send("Page.startScreencast", { format: "jpeg", quality: 92, maxWidth: WINDOW.width * 2, maxHeight: WINDOW.height * 2 });
    await wait(300);
    const marks = [], cuts = [];
    for (const step of video.steps) {
      const began = Date.now();
      marks.push({ at: began, caption: step.caption });
      await wait(550);
      await step.act?.(kit);
      await wait(Math.max(step.hold ?? 900, readingTime(step.caption) - (Date.now() - began)));
      if (step.offCamera) {
        const from = Date.now();
        await step.offCamera(kit);
        cuts.push({ from, to: Date.now() });
      }
    }
    const ended = Date.now();
    await session.send("Page.stopScreencast");
    await Promise.all(writes);
    if (shots.length < 10) throw new Error(`Only ${shots.length} frames were captured`);

    // Video time: from the first caption, without what happened off camera.
    const first = marks[0].at;
    const clock = (at) => at - first - cuts.reduce((sum, cut) => sum + Math.max(0, Math.min(at, cut.to) - cut.from), 0);
    const seconds = clock(ended) / 1000;
    // The frame on screen when the first caption starts opens the video. Of the frames in a cut, only the last one stays.
    const from = Math.max(0, shots.findLastIndex((shot) => shot.at <= first));
    const kept = shots.slice(from).filter((shot, i, all) =>
      !cuts.some((cut) => shot.at > cut.from && shot.at <= cut.to && all[i + 1] && all[i + 1].at <= cut.to));
    const list = kept.map((shot, i) => {
      const start = i === 0 ? 0 : clock(shot.at), end = clock(kept[i + 1]?.at ?? ended);
      return `file '${shot.path}'\nduration ${(Math.max(1, end - start) / 1000).toFixed(4)}`;
    });
    list.push(`file '${shots.at(-1).path}'`);
    writeFileSync(join(work, "frames.txt"), list.join("\n"));

    const captions = marks.map((mark, i) => {
      const text = join(work, `caption-${i}.txt`);
      writeFileSync(text, mark.caption);
      const start = clock(mark.at) / 1000, end = marks[i + 1] ? clock(marks[i + 1].at) / 1000 : seconds + 1;
      return `drawtext=fontfile=${FONT}:textfile=${text}:fontsize=27:fontcolor=0x1d1d1f:x=(w-text_w)/2:y=(${FRAME.bar}-text_h)/2:enable='gte(t,${start.toFixed(3)})*lt(t,${end.toFixed(3)})'`;
    });
    const height = FRAME.height - FRAME.bar;
    const filter = [`fps=${FPS}`, `scale=${FRAME.width}:${height}:flags=lanczos`, `pad=${FRAME.width}:${FRAME.height}:0:${FRAME.bar}:color=white`, ...captions, "format=yuv420p"].join(",");
    const out = join(outDir, `${video.name}.mp4`);
    await run("ffmpeg", ["-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", join(work, "frames.txt"), "-vf", filter,
      "-t", seconds.toFixed(3), "-an", "-c:v", "libx264", "-preset", "slow", "-crf", "22", "-movflags", "+faststart", out]);
    writeFileSync(join(outDir, `${video.name}.srt`), marks.map((mark, i) =>
      `${i + 1}\n${timecode(clock(mark.at))} --> ${timecode(clock(marks[i + 1]?.at ?? ended))}\n${mark.caption}\n`).join("\n"));
    return { out, seconds, frames: shots.length };
  } finally {
    const child = app.process();
    const closed = child.exitCode === null && child.signalCode === null
      ? new Promise((done) => child.once("exit", done)) : Promise.resolve();
    await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
    await closed;
    rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
}
