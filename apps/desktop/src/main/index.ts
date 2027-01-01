// The main process: one window per document, an application menu built from the commands the focused
// window registers, and the services in src/main/services.
import "./page-debugger.ts"; // First on purpose (entry.ts imports it first too): it quits a packaged app started with a page debugger switch.
import "./trusted-program-setup.ts"; // Before the services: a signed app runs only signed programs outside its bundle.
import { serveRenderer } from "./app-protocol.ts"; // Registers app:// before the app is ready.
import {
  app, BrowserWindow, dialog, Menu, nativeTheme, shell, screen,
  type MenuItemConstructorOptions, type WebContents, type WebFrameMain,
} from "electron";
import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import { parseInvite } from "@screenplay/relay/protocol";
import { SYNC, type JoinHandoff } from "../shared/channels/sync.ts";
import { ownTemplateName } from "../shared/channels/templates.ts";
import { isTemplateId } from "@screenplay/engine";

import { EDITOR_IMPORTS, editorFormat } from "../shared/import-formats.ts";
import { matchesKey } from "../shared/accelerator.ts";
import { CHANNELS, GUIDE_URL, MENUS, type MenuCommand, type QuitStep } from "../shared/api.ts";
import { createContext } from "./context.ts";
import { attachContextMenu } from "./context-menu.ts";
import { isScreenplayFile, reopenable, SCREENPLAY_EXTENSIONS } from "./recent-files.ts";
import { attachDocumentTab, loadNativeTabState, performTabAction, TabGroups } from "./native-tabs.ts";
import { registerSystemAccent } from "./system-accent.ts";
import { registerServices } from "./services/index.ts";
import { allowDocumentOpen, canOpenDocument, recoveryDone, recoveryInUse, resetRecoveryOffer } from "./services/files.ts";
import { openTakesFile } from "./services/phone.ts";
import { checkForUpdatesWithoutWindow } from "./services/updates.ts";
import { isTakesFileName } from "./phone/takes.ts";
import { isWebUrl, menuCommands, openFailedMessage, orderMenuSections, pickErrorRecipient, SUBMENUS } from "./page-input.ts";
import { APP_PAGE, isAppPage } from "./renderer-url.ts";
import { realLocation } from "./safe-fs.ts";
import { checkRewriteDestination, destinationOf, registerSceneRewrites } from "./scene-rewrite.ts";
import { ShortcutRecording } from "./shortcut-recording.ts";
import { legacyUserDataPath } from "./user-data.ts";
import { windowBackground } from "./window-theme.ts";
import { WINDOW_MEMORY_KEY, WorkspaceMemory, windowMemories, visibleBounds, type WindowMemory } from "./workspace/memory.ts";

app.setName("Cold Open");
useLegacyUserData();
// One running copy per profile. A second launch (`open -n`, or a double-click while the app is starting) hands its
// files to the first and exits, so two processes never renew the same ChatGPT sign-in or write the same settings.
// A separate --user-data-dir, as the tests use, gets its own lock and still runs side by side.
if (!app.requestSingleInstanceLock()) process.exit(0);
// End-to-end tests run hidden: no Dock icon, and no native dialog may attach to (and show) a hidden window.
const e2e = !!process.env.SCREENPLAY_E2E;
// The dev server's address, for `npm run dev` only. A packaged app ignores it, or any program that launches the signed
// app could load its own page with the service bridge and the microphone grant.
const devUrl = app.isPackaged ? undefined : process.env.SCREENPLAY_DEV_URL;
const rendererRoot = join(import.meta.dirname, "../renderer");
const commands = new Map<number, MenuCommand[]>();
const closable = new Set<number>();
// A close request is out to these windows; another close (a second Cmd+Q) must not ask again.
const closing = new Set<number>();
// Windows whose renderer has subscribed to messages, and paths waiting for one that has not yet.
const ready = new Set<number>();
const queuedOpen = new Map<number, string[]>();
const queuedErrors = new Map<number, string[]>();
// Windows created for an initial ?open= file that has not loaded yet (mapped to its file name), and who opened them.
const openingWindows = new Map<number, string>();
const openerOf = new Map<number, number>();
const recording = new ShortcutRecording();
let showingOpenError = 0;
// Quit asks each window in turn (unsaved changes) and closes none until all have agreed, so Cancel leaves every window
// open. The number tells a page's answer to this quit from its answer to one that was called off.
let quitRequested = false, quitClosing = false, quitNumber = 0;
// Windows asked for the quit that have not answered, and what waits for each one's answer.
const askedToQuit = new Set<number>();
const quitAnswers = new Map<number, { step: QuitStep; answer(allowed: boolean): void }>();
// Windows that stopped answering, which the writer chose to quit without.
const stuck = new Set<number>();
// Windows whose script changed after the writer agreed to quit. Its recovery copy has that and stays.
const keepsRecovery = new Set<number>();
/** What was asked for while the windows close. It happens if the quit is called off. Otherwise the app starts again with the files. */
const afterQuit: { path?: string; open(): void }[] = [];
function unlessQuitting(open: () => void, path?: string): void {
  if (quitClosing) afterQuit.push({ open, ...(path ? { path } : {}) });
  else open();
}
const joins = new WeakMap<WebContents, JoinHandoff>();
let launchInvite: JoinHandoff | undefined;
let pendingOpen: string[] = process.argv.slice(app.isPackaged ? 1 : 2).filter(isDocumentPath).map((path) => resolve(path));
let pendingTakes: string[] = process.argv.slice(app.isPackaged ? 1 : 2).filter(isTakesPath).map((path) => resolve(path));

function isDocumentPath(path: string): boolean {
  return !path.startsWith("-") && (/\.(screenplay|fdx|fountain|spmd|txt|pdf)$/i.test(path) || !!editorFormat(path));
}

/** A batch of takes shared by AirDrop, not a screenplay to open in a window. */
function isTakesPath(path: string): boolean {
  return isTakesFileName(path) && !basename(path).startsWith("-");
}

/** Import an AirDropped takes file into the inbox of the script a window already has open. */
function openTakes(path: string): void {
  void openTakesFile(path).catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    if (e2e) {
      console.error(`Could not add takes from ${path}: ${message}`);
      return;
    }
    void dialog.showMessageBox({ type: "warning", message: "These takes were not added.", detail: message, buttons: ["OK"] });
  });
}

/** Only the main frame of one of our windows, showing our own page, may call services. */
function isTrusted(sender: WebContents, frame: WebFrameMain | null): boolean {
  if (!frame || frame !== sender.mainFrame || !BrowserWindow.fromWebContents(sender)) return false;
  let url: URL;
  try {
    url = new URL(frame.url);
  } catch {
    return false;
  }
  if (devUrl) return url.origin === new URL(devUrl).origin;
  return isAppPage(url.href);
}

const ctx = createContext(isTrusted);
const previousWindows = windowMemories(ctx.settings.get(WINDOW_MEMORY_KEY));
const windowPaths = new Map<number, string>();
// Files a window is opening, or saving its script to for the first time, until it has them (windowPaths) or gives up.
const claims = new Map<number, Set<string>>();
const workspaceMemory = new WorkspaceMemory((rows) => {
  if (JSON.stringify(ctx.settings.get(WINDOW_MEMORY_KEY)) !== JSON.stringify(rows)) ctx.settings.set(WINDOW_MEMORY_KEY, rows);
}, (error) => console.error("The open windows could not be saved.", error));
function rememberWindow(window: BrowserWindow): void {
  if (window.isDestroyed()) return;
  const id = window.webContents.id, path = windowPaths.get(id);
  const location = path ? realLocation(path) : null;
  workspaceMemory.update(id, path && ctx.isAllowedPath(path) && isScreenplayFile(path) ? { path, ...(location ? { location } : {}), bounds: window.getNormalBounds() } : null);
}

// Tell each window whether macOS draws its tab bar over the top of the page, so the page can leave room for it.
// AppKit first draws a new tab bar 32px down, then moves it into the traffic-light row at its next title-bar
// layout. Setting the traffic-light position again makes that happen at once, so the page only has to allow for
// the second position. It doesn't resize the window, so it also works on a zoomed or hidden one.
const TRAFFIC_LIGHTS = { x: 14, y: 14 };
const nativeTabState = process.platform === "darwin"
  ? loadNativeTabState(app.isPackaged ? join(process.resourcesPath, "window-tabs/window_tabs.node") : join(import.meta.dirname, "../../../../native/window-tabs/build/window_tabs.node"))
  : undefined;
const tabBarSent = new Map<number, boolean>();
/** Tell a window whether its tab bar shows. With `onlyIfChanged`, a window already told the same thing isn't told again. */
function updateTabBar(id: number, onlyIfChanged = false): void {
  const window = BrowserWindow.fromId(id);
  if (!window || window.isDestroyed()) return;
  const visible = nativeTabState?.(window)?.barVisible ?? tabGroups.visible(id);
  if (onlyIfChanged && tabBarSent.get(id) === visible) return;
  tabBarSent.set(id, visible);
  window.webContents.send(CHANNELS.nativeTabBar, visible);
  if (visible && process.platform === "darwin") window.setWindowButtonPosition(TRAFFIC_LIGHTS);
}
const tabGroups = new TabGroups((ids) => { for (const id of ids) updateTabBar(id); });
// A tab dragged between windows by hand sends no event, so while there are windows to drag between, look twice a
// second. Each look is one AppKit call per window, and a window hears only when its answer changes.
if (nativeTabState) setInterval(() => {
  const windows = BrowserWindow.getAllWindows();
  if (windows.length > 1) for (const window of windows) if (window.isVisible()) updateTabBar(window.id, true);
}, 500).unref();

function tabAction(window: BrowserWindow | null | undefined, action: unknown): void {
  performTabAction(process.platform, window, action);
  if (process.platform !== "darwin" || !window || window.isDestroyed()) return;
  if (action === "toggle") tabGroups.toggle(window.id);
  else if (action === "detach") tabGroups.detach(window.id);
  else if (action === "merge") tabGroups.merge(BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && w.tabbingIdentifier).map((w) => w.id));
}

/** "draft" opens a copy from Draft History as a new, unsaved script. */
type WindowMode = "open" | "recover" | "draft" | "rewrite";

function createWindow(path?: string, mode: WindowMode = "open", tabParent?: BrowserWindow, restoredBounds?: WindowMemory["bounds"], template?: string, openerId?: number): BrowserWindow {
  const focused = BrowserWindow.getFocusedWindow();
  const window = new BrowserWindow({
    width: mode === "rewrite" ? 924 : 1280,
    height: 860,
    minWidth: 760,
    minHeight: 480,
    show: false,
    titleBarStyle: "hiddenInset",
    ...(process.platform === "darwin" && mode !== "rewrite" ? { tabbingIdentifier: "screenplay-documents" } : {}),
    trafficLightPosition: TRAFFIC_LIGHTS,
    backgroundColor: windowBackground(ctx.settings.get("appearance.theme"), nativeTheme.shouldUseDarkColors),
    ...(focused ? { x: focused.getBounds().x + 28, y: focused.getBounds().y + 28 } : {}),
    ...(restoredBounds ? visibleBounds(restoredBounds, screen.getDisplayMatching(restoredBounds).workArea) : {}),
    webPreferences: {
      preload: join(import.meta.dirname, "../preload/index.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: true,
    },
  });
  const id = window.webContents.id, windowId = window.id;
  tabGroups.add(windowId);
  if (mode === "open" && path) openingWindows.set(id, basename(path));
  if (openerId !== undefined) openerOf.set(id, openerId);
  if (mode === "open" && path) claims.set(id, new Set([path]));
  if (mode === "open" && path && ctx.isAllowedPath(path)) windowPaths.set(id, path);
  rememberWindow(window);
  let positionTimer: ReturnType<typeof setTimeout> | undefined;
  const rememberPosition = () => { clearTimeout(positionTimer); positionTimer = setTimeout(() => rememberWindow(window), 300); };
  window.on("move", rememberPosition); window.on("resize", rememberPosition);
  window.on("closed", () => { clearTimeout(positionTimer); windowPaths.delete(id); claims.delete(id); workspaceMemory.close(id); tabGroups.remove(windowId); tabBarSent.delete(windowId);
    // Closing a tab can hide the bar on the windows left, including a last one the poll no longer looks at.
    if (nativeTabState) setTimeout(() => { for (const other of BrowserWindow.getAllWindows()) updateTabBar(other.id, true); }, 0);
  });
  // A tab attached before its window was shown, or a tab bar AppKit restored, gets its layout when the window appears.
  window.on("show", () => { if (nativeTabState || tabGroups.visible(windowId)) updateTabBar(windowId); });
  const load = (script: Record<string, string>) => {
    const query = new URLSearchParams({ ...(mode === "rewrite" ? { rewrite: "1" } : {}), ...script });
    void window.loadURL((devUrl || APP_PAGE) + (query.size ? `?${query}` : ""));
  };
  load({ ...(path ? { [mode]: path } : {}), ...(template ? { template } : {}) });
  // End-to-end tests run hidden so they don't take over the screen.
  window.once("ready-to-show", () => {
    // Attaching hidden NSWindows may make them visible. Tests verify the adapter separately.
    if (!e2e) {
      if (attachDocumentTab(process.platform, tabParent, window)) tabGroups.attach(tabParent!.id, windowId);
      window.show();
    }
  });
  attachContextMenu(window);
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (isWebUrl(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (url !== window.webContents.getURL()) event.preventDefault();
  });
  // A reloaded page never answers a close request sent to the page it replaced, so forget that request too.
  // Whatever it was opening, it no longer is.
  window.webContents.on("did-start-loading", () => { if (ready.has(id)) claims.delete(id); ready.delete(id); closing.delete(id); recording.stop(id); cannotAnswerQuit(id); });
  // The page being replaced can still say it is ready after that, and the new one would be refused its own script.
  window.webContents.on("did-navigate", () => { if (ready.delete(id)) claims.delete(id); });
  // One key press runs one command. A menu command's key could otherwise reach both the page (the editor runs
  // its own shortcuts, and Chromium turns Cmd+B in editable text into its own bold) and the menu. Electron emits
  // before-input-event ahead of the page's keydown and the menu's key equivalents, and preventDefault here stops
  // both, so the command is sent from here once. Keys that never pass through here (CDP input in tests) reach
  // the page, which runs the command and cancels the key, so the menu does not run it either.
  window.webContents.on("before-input-event", (event, input) => {
    if (recording.active(id) || input.type !== "keyDown" || (!input.meta && !input.control)) return;
    const press = { key: input.key, code: input.code, meta: input.meta, control: input.control, alt: input.alt, shift: input.shift, composing: input.isComposing };
    // A greyed Undo still takes its key, or Chromium would run its own, which can rewrite the script.
    const command = commands.get(id)?.find((c) => c.accelerator && (c.enabled !== false || c.group === "undo") && matchesKey(press, c.accelerator, process.platform === "darwin"));
    if (!command) return;
    event.preventDefault();
    ctx.send(window, CHANNELS.runCommand, command.id);
  });
  window.webContents.on("render-process-gone", (_event, details) => {
    console.error(`Renderer for window ${id} exited: ${details.reason} (${details.exitCode})`);
    // A gone renderer cannot answer a close request or receive messages.
    ready.delete(id); closing.delete(id); recording.stop(id); cannotAnswerQuit(id);
    recoveryInUse.delete(id);
    // A window still opening its first file tries that again when it reloads.
    if (!openingWindows.has(id)) claims.delete(id);
    if (details.reason !== "clean-exit" && !quitClosing && !window.isDestroyed()) {
      void dialog.showMessageBox(window, {
        type: "error",
        message: "This window stopped working.",
        detail: "Your last recovery copy is kept. Click Reload to reopen this window and choose whether to recover unsaved work.",
        buttons: ["Reload"],
      }).then(() => {
        if (window.isDestroyed()) return;
        resetRecoveryOffer();
        // The page's address says how the window started, which may not be the script it holds now. Only a window
        // still opening its first file goes back to it.
        const current = windowPaths.get(id);
        if (openingWindows.has(id)) window.reload();
        else load(current ? { open: current } : {});
      });
    }
  });
  window.webContents.on("did-fail-load", (_event, code, description, url) => console.error(`Window ${id} failed to load ${url}: ${description} (${code})`));
  window.on("close", (event) => {
    if (closable.has(id)) return;
    event.preventDefault();
    // reviewQuit closes the windows once every one has agreed.
    if (quitRequested) return;
    // Not loaded yet: nothing to save, so close straight away.
    if (!ready.has(id)) {
      closable.add(id);
      setImmediate(() => { if (!window.isDestroyed()) window.close(); });
      return;
    }
    if (closing.has(id)) return;
    closing.add(id);
    ctx.send(window, CHANNELS.closeRequested, 0, "close" satisfies QuitStep);
  });
  window.on("blur", () => recording.stop(id));
  window.on("closed", () => {
    recording.stop(id);
    commands.delete(id);
    closable.delete(id);
    closing.delete(id);
    ready.delete(id);
    queuedOpen.delete(id);
    queuedErrors.delete(id);
    openingWindows.delete(id);
    openerOf.delete(id);
    recoveryInUse.delete(id);
    rebuildMenu();
    askedToQuit.delete(id);
    stuck.delete(id);
    keepsRecovery.delete(id);
    quitAnswers.get(id)?.answer(true);
  });
  window.on("focus", rebuildMenu);
  return window;
}

function bringForward(window: BrowserWindow): void {
  if (window.isMinimized()) window.restore();
  // Showing also selects the window's tab. Tests keep every window hidden.
  if (!e2e) window.show();
  window.focus();
}

/** The window that has this file open, or is opening it. A file that window `asking` is opening may be handed to another. */
function documentWindow(path: string, asking?: number): BrowserWindow | undefined {
  const held = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && !closable.has(w.webContents.id)).flatMap((window) => {
    const id = window.webContents.id, open = windowPaths.get(id);
    return [...(open ? [open] : []), ...(id === asking ? [] : claims.get(id) ?? [])].map((at) => ({ window, at }));
  });
  const exact = held.find(({ at }) => at === path);
  if (exact || !held.length) return exact?.window;
  const file = destinationOf(path);
  return held.find(({ at }) => destinationOf(at) === file)?.window;
}

/** A script opens once. Asking for it again brings its window forward. */
function showDocument(path: string, asking?: number): BrowserWindow | undefined {
  const window = documentWindow(path, asking);
  // One that is still loading shows itself, in its tab, when its page is drawn.
  if (window && (ready.has(window.webContents.id) || window.isVisible())) bringForward(window);
  return window;
}

/** How long a window's page may be busy before the quit counts it as stuck. */
const PATIENCE = 4000;
const wait = (ms: number) => new Promise<false>((resolve) => { setTimeout(resolve, ms, false); });

/** Send one window a step of the quit. True when it agrees, has nothing to ask, or is gone. */
function sendQuit(window: BrowserWindow, step: QuitStep): Promise<boolean> {
  if (window.isDestroyed()) return Promise.resolve(true);
  const id = window.webContents.id;
  if (closable.has(id) || !ready.has(id) || stuck.has(id)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const answered = new AbortController();
    quitAnswers.set(id, { step, answer: (allowed) => { quitAnswers.delete(id); answered.abort(); resolve(allowed); } });
    void watchForStuck(window, step, answered.signal);
    if (step !== "ask") return ctx.send(window, CHANNELS.closeRequested, quitNumber, step);
    // Its own close button may have asked already. That answer closes the window or calls the quit off.
    if (closing.has(id)) return;
    closing.add(id);
    askedToQuit.add(id);
    ctx.send(window, CHANNELS.closeRequested, quitNumber, step);
  });
}

/** A page stuck in its own code never answers, and one whose recovery copy can't be written doesn't either. Offer to quit without it. */
async function watchForStuck(window: BrowserWindow, step: QuitStep, answered: AbortSignal): Promise<void> {
  const id = window.webContents.id;
  for (;;) {
    await wait(PATIENCE);
    if (answered.aborted) return;
    // A page that is only waiting for the writer, or for a save, still answers this at once.
    const responds = await Promise.race([window.webContents.mainFrame.executeJavaScript("true").catch(() => true), wait(PATIENCE)]);
    if (answered.aborted) return;
    if (responds && (step === "ask" || step === "hold")) continue;
    const options: Electron.MessageBoxOptions = {
      type: "warning", message: `“${window.getTitle()}” isn't responding.`,
      detail: "If you quit now, its latest changes may be lost.",
      buttons: ["Quit Anyway", "Cancel"], defaultId: 1, cancelId: 1, signal: answered,
    };
    const scripted = (globalThis as { e2eMessageBox?: (options: Electron.MessageBoxOptions) => number }).e2eMessageBox;
    bringForward(window);
    const response = e2e ? scripted?.(options) ?? 1 : (await dialog.showMessageBox(window, options)).response;
    // It answered after all, which takes the question away.
    if (answered.aborted) return;
    if (response !== 0) return cancelQuit();
    stuck.add(id);
    quitAnswers.get(id)?.answer(true);
    return;
  }
}

/** In the last step of a quit, whether something came in to a window that had already answered. */
let moreCameIn = false;

async function reviewQuit(): Promise<void> {
  const current = quitNumber, on = () => quitRequested && quitNumber === current;
  const rank = (w: BrowserWindow) => w.isDestroyed() ? 0 : Number(w.isDocumentEdited()) * 2 + Number(w.isFocused());
  // While one window's question was up, the writer could type in another that had already agreed. So once all have
  // agreed, every window stops taking typing and says whether it changed. If one did, go round again: a window that
  // agreed and has not changed says so at once.
  for (;;) {
    for (const window of BrowserWindow.getAllWindows().sort((a, b) => rank(b) - rank(a))) {
      const allowed = await sendQuit(window, "ask");
      if (!on()) return;
      if (!allowed) return cancelQuit();
    }
    const windows = BrowserWindow.getAllWindows();
    const held = await Promise.all(windows.map((window) => sendQuit(window, "hold")));
    if (!on()) return;
    // A window made meanwhile has not been asked.
    if (held.every(Boolean) && BrowserWindow.getAllWindows().every((w) => windows.includes(w))) break;
    releaseQuit();
  }
  // From here no window opens (see unlessQuitting).
  quitClosing = true;
  // A co-writer's change, or a dictation or AI result, can still come in. That window writes a recovery copy, which takes
  // time, so then all of them are asked again: they close together, once none had anything new.
  for (let settled = false, since = Date.now(); !settled;) {
    const step = Date.now() - since < PATIENCE ? "close" : "finish";
    moreCameIn = false;
    settled = (await Promise.all(BrowserWindow.getAllWindows().map((window) => sendQuit(window, step)))).every(Boolean) && !moreCameIn;
    if (!on()) return;
  }
  for (const window of BrowserWindow.getAllWindows()) {
    const id = window.webContents.id;
    // A page that is loading, crashed or stuck can't answer. Its recovery copy stays.
    if (!ready.has(id) || stuck.has(id)) window.destroy();
    else {
      if (!keepsRecovery.has(id)) for (const name of recoveryInUse.get(id) ?? []) recoveryDone.add(name);
      closable.add(id);
      window.close();
    }
  }
}

function releaseQuit(): void {
  for (const window of BrowserWindow.getAllWindows()) ctx.send(window, CHANNELS.quitReleased);
}

function cancelQuit(): void {
  quitRequested = quitClosing = false;
  stuck.clear();
  workspaceMemory.cancelQuit();
  for (const { answer } of [...quitAnswers.values()]) answer(false);
  releaseQuit();
  for (const { open } of afterQuit.splice(0)) open();
}

/** A page that reloads or crashes with the question up never answers it. One that had agreed has nothing left to answer, and closes with the rest. */
function cannotAnswerQuit(id: number): void {
  askedToQuit.delete(id);
  const waiting = quitAnswers.get(id);
  if (waiting?.step === "ask") cancelQuit();
  else waiting?.answer(true);
}

function openInBestWindow(path: string): BrowserWindow {
  const open = showDocument(path);
  if (open) return open;
  const target = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  if (!target) return createWindow(path);
  // The renderer decides whether to load into this window (untitled and unchanged) or ask for a new one.
  const id = target.webContents.id;
  if (ready.has(id)) ctx.send(target, CHANNELS.openPath, path);
  else queuedOpen.set(id, [...(queuedOpen.get(id) ?? []), path]);
  return target;
}

const newBlankWindow = () => unlessQuitting(() => createWindow());

async function openWithoutWindow(): Promise<void> {
  const result = await dialog.showOpenDialog({
    title: "Open",
    properties: ["openFile"],
    filters: [{ name: "Screenplays", extensions: [...SCREENPLAY_EXTENSIONS, "pdf", ...EDITOR_IMPORTS] }],
  });
  for (const path of result.filePaths) unlessQuitting(() => {
    allowDocumentOpen(ctx, path);
    if (!showDocument(path)) createWindow(path);
  }, path);
}

function rebuildMenu(): void {
  const focused = BrowserWindow.getFocusedWindow();
  const list = (focused && commands.get(focused.webContents.id)) || [];
  const run = (command: MenuCommand) => () => {
    const window = BrowserWindow.getFocusedWindow();
    if (window) ctx.send(window, CHANNELS.runCommand, command.id);
  };
  const toItem = (command: MenuCommand): MenuItemConstructorOptions => ({
    label: command.label,
    click: run(command),
    enabled: command.enabled ?? true,
    ...(command.accelerator ? { accelerator: command.accelerator } : {}),
    ...(command.checked !== undefined ? { type: "checkbox" as const, checked: command.checked } : {}),
  });
  const joinSections = (sections: MenuItemConstructorOptions[][]): MenuItemConstructorOptions[] => {
    const items: MenuItemConstructorOptions[] = [];
    for (const section of sections) {
      if (!section.length) continue;
      if (items.length) items.push({ type: "separator" });
      items.push(...section);
    }
    return items;
  };
  const settingsCommand = list.find((c) => c.id === "workspace.settings");
  const appMenu: MenuItemConstructorOptions = process.platform === "darwin" ? {
    label: app.name,
    submenu: [
      { role: "about" },
      {
        label: "Check for Updates…",
        // Its answer is a dialog, so it waits for an open one, as Settings does.
        enabled: settingsCommand?.enabled !== false,
        click: () => {
          const window = BrowserWindow.getFocusedWindow();
          // A scene rewrite window has no Settings and no update dialog, so it takes the native one too.
          if (window && settingsCommand) ctx.send(window, CHANNELS.runCommand, "updates.check");
          else void checkForUpdatesWithoutWindow();
        },
      },
      { type: "separator" },
      {
        label: settingsCommand?.label ?? "Settings…",
        ...(settingsCommand ? (settingsCommand.accelerator ? { accelerator: settingsCommand.accelerator } : {}) : { accelerator: "CmdOrCtrl+," }),
        enabled: settingsCommand ? (settingsCommand.enabled ?? true) : false,
        click: () => {
          const window = BrowserWindow.getFocusedWindow();
          if (window) ctx.send(window, CHANNELS.runCommand, "workspace.settings");
        },
      },
      { type: "separator" },
      { role: "services" },
      { type: "separator" },
      { role: "hide" },
      { role: "hideOthers" },
      { role: "unhide" },
      { type: "separator" },
      { role: "quit" },
    ],
  } : { role: "appMenu" };
  const template: MenuItemConstructorOptions[] = [appMenu];
  let help: MenuItemConstructorOptions | undefined;
  for (const menu of MENUS) {
    const filtered = list.filter((c) => c.menu === menu && !(process.platform === "darwin" && menu === "Tools" && c.id === "workspace.settings"));
    const commandSections = orderMenuSections(menu, filtered);
    const sections: MenuItemConstructorOptions[][] = commandSections.map((section) => {
      const items: MenuItemConstructorOptions[] = [];
      const nested = new Map<string, MenuItemConstructorOptions[]>();
      for (const command of section) {
        const title = SUBMENUS[menu]?.[command.group ?? ""];
        if (!title) { items.push(toItem(command)); continue; }
        let submenu = nested.get(title);
        if (!submenu) { nested.set(title, submenu = []); items.push({ label: title, submenu }); }
        submenu.push(toItem(command));
      }
      return items;
    });
    if (menu === "File") {
      const newWindowItem: MenuItemConstructorOptions = { label: "New Window", accelerator: "CmdOrCtrl+Shift+N", click: newBlankWindow };
      if (!list.length) {
        // With no window focused (all closed on macOS), New and Open still work from the main process.
        sections.unshift([
          { label: "New", accelerator: "CmdOrCtrl+N", click: newBlankWindow },
          newWindowItem,
          { label: "Open…", accelerator: "CmdOrCtrl+O", click: () => void openWithoutWindow() },
        ]);
      } else if (sections.length && commandSections[0]?.some((c) => c.group === "new" || c.group === "files" || c.group === "template" || c.group === "open")) {
        const afterNew = commandSections[0].findIndex((c) => c.id === "file.new");
        sections[0]!.splice(afterNew >= 0 ? afterNew + 1 : 0, 0, newWindowItem);
      } else {
        sections.unshift([newWindowItem]);
      }
      sections.push([{ role: "close" }]);
    }
    if (menu === "Edit") {
      // Undo and Redo come from the editor (they act on the shared document); clipboard items stay native right after them.
      const clipboardItems: MenuItemConstructorOptions[] = [
        { role: "cut" }, { role: "copy" }, { role: "paste" },
        {
          label: "Paste and Match Style",
          accelerator: process.platform === "darwin" ? "Alt+Shift+Cmd+V" : "Shift+Ctrl+V",
          click: (_item, win) => {
            const target = win instanceof BrowserWindow ? win : BrowserWindow.getFocusedWindow();
            if (!target || target.isDestroyed()) return;
            ctx.send(target, CHANNELS.pasteMatchStyle);
          },
        },
        { role: "selectAll" },
      ];
      if (commandSections[0]?.[0]?.group === "undo") sections.splice(1, 0, clipboardItems);
      else sections.unshift(clipboardItems);
    }
    if (menu === "View") sections.push([{ role: "togglefullscreen" }, { role: "toggleDevTools" }]);
    if (menu === "Help" && !list.some((c) => c.id === "help.guide")) sections.unshift([{ label: "Cold Open User Guide", click: () => void shell.openExternal(GUIDE_URL) }]);
    const items = joinSections(sections);
    if (menu === "Help") { if (items.length) help = { role: "help", submenu: items }; }
    else if (items.length) template.push({ label: menu, submenu: items });
  }
  template.push(process.platform === "darwin" ? {
    label: "Window", submenu: [
      { role: "minimize" }, { role: "zoom" }, { type: "separator" },
      { label: "Show / Hide Tab Bar", click: () => tabAction(BrowserWindow.getFocusedWindow(), "toggle") },
      { label: "Merge All Windows into Tabs", click: () => tabAction(BrowserWindow.getFocusedWindow(), "merge") },
      { label: "Move Tab to New Window", click: () => tabAction(BrowserWindow.getFocusedWindow(), "detach") },
      { type: "separator" }, { role: "front" },
    ],
  } : { role: "windowMenu" });
  // Last, where macOS puts it and adds its search of the menus.
  if (help) template.push(help);
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

ctx.handle("shell:renderer-ready", (event) => {
  const id = event.sender.id;
  ready.add(id);
  const window = ctx.windowOf(event.sender);
  for (const path of queuedOpen.get(id) ?? []) if (window) ctx.send(window, CHANNELS.openPath, path);
  queuedOpen.delete(id);
  for (const message of queuedErrors.get(id) ?? []) if (window) ctx.send(window, CHANNELS.showError, message);
  queuedErrors.delete(id);
  // A new window, or a reloaded page, starts without the tab-bar flag while its window may show the bar.
  if (window && (nativeTabState || tabGroups.visible(window.id))) updateTabBar(window.id);
});
ctx.handle(CHANNELS.setMenu, (event, list: unknown) => {
  commands.set(event.sender.id, menuCommands(list));
  if (BrowserWindow.fromWebContents(event.sender) === BrowserWindow.getFocusedWindow()) rebuildMenu();
});
ctx.handle(CHANNELS.recordShortcut, (event, on: unknown) => {
  if (on === true) recording.start(event.sender);
  else recording.stop(event.sender.id);
});
ctx.handle(CHANNELS.setWindowState, (event, state: { title: string; edited: boolean; path?: string; recovery?: string[] }) => {
  const window = ctx.windowOf(event.sender);
  if (!window) return;
  window.setTitle(state.title);
  window.setDocumentEdited(state.edited);
  // Revert to Saved keeps the path and starts another recovery copy.
  recoveryInUse.set(event.sender.id, state.recovery ?? []);
  // A window still opening its first file has no path to give yet. It keeps that file's, so the file isn't opened twice.
  if (!state.path && !state.edited && openingWindows.has(event.sender.id)) return;
  // The first edit after each save comes here. The same script needs no look at a drive that may be slow to answer.
  if (state.path && state.path === windowPaths.get(event.sender.id) && state.path === window.getRepresentedFilename()) return;
  const path = state.path && ctx.isAllowedPath(state.path) ? state.path : "";
  if (state.edited || state.path) openingWindows.delete(event.sender.id);
  window.setRepresentedFilename(path && isScreenplayFile(path) ? path : "");
  if (path) windowPaths.set(event.sender.id, path); else windowPaths.delete(event.sender.id);
  // It has the file now. Its claim would outlast a Save As to another name while the page still reads the table read.
  claims.get(event.sender.id)?.delete(path);
  rememberWindow(window);
});
ctx.handle(CHANNELS.closeAllowed, (event) => {
  const window = ctx.windowOf(event.sender);
  if (!window) return;
  closing.delete(event.sender.id);
  if (askedToQuit.delete(event.sender.id)) {
    quitAnswers.get(event.sender.id)?.answer(true);
    return;
  }
  closable.add(event.sender.id);
  window.close();
});
ctx.handle("shell:close-cancelled", (event) => {
  closing.delete(event.sender.id);
  askedToQuit.delete(event.sender.id);
  cancelQuit();
});
ctx.handle(CHANNELS.quitHeld, (event, step: QuitStep, answer: unknown) => {
  if (answer === "more") return void (moreCameIn = true);
  const id = event.sender.id, waiting = quitAnswers.get(id);
  if (waiting?.step !== step || step === "ask") return;
  if (answer === "kept") keepsRecovery.add(id); else keepsRecovery.delete(id);
  waiting.answer(answer === true || answer === "kept");
});
// Checking and claiming happen in one go here, so two windows can't both find a file free.
ctx.handle(CHANNELS.claimDocument, (event, path: unknown, saving: unknown) => {
  if (typeof path !== "string") return false;
  const id = event.sender.id;
  if (saving === true) checkRewriteDestination(event.sender, path);
  const window = documentWindow(path);
  // A window may save over its own script. A page that has just loaded, or reloaded after a crash, has yet to open its own.
  if (window && !(window.webContents.id === id && (saving === true || !ready.has(id)))) {
    if (saving !== true) showDocument(path);
    return false;
  }
  claims.set(id, (claims.get(id) ?? new Set()).add(path));
  return true;
});
ctx.handle(CHANNELS.releaseDocument, (event, path: string) => { claims.get(event.sender.id)?.delete(path); });
// A window may hand another window only a file it can already reach. A file it may only read (a project search
// result) becomes writable only after the writer confirms in a dialog this process shows, so a page cannot turn
// a search into write access by asking for a window.
ctx.handle(CHANNELS.newWindow, async (event, path?: string, mode: WindowMode = "open", template?: unknown) => {
  if (path !== undefined && (typeof path !== "string" || !ctx.isReadablePath(path))) {
    throw new Error("That file was not opened through the app.");
  }
  if (template !== undefined && !isTemplateId(template) && ownTemplateName(template) === null) throw new Error("Unknown document template.");
  const opens = path !== undefined && mode !== "recover" && mode !== "draft";
  if (opens && showDocument(path, event.sender.id)) return;
  if (path !== undefined && !canOpenDocument(ctx, path)) {
    if (!(await confirmOpenForEditing(ctx.windowOf(event.sender), path))) return;
    // The file may have been swapped for a link while the dialog was open; the read grant is pinned to where the
    // path led when it was chosen, so recheck it before upgrading.
    if (!ctx.isReadablePath(path)) throw new Error("That file changed while you were deciding. Search for it again.");
    ctx.allowPath(path);
    if (opens && showDocument(path, event.sender.id)) return;
  }
  const id = event.sender.id;
  unlessQuitting(() => createWindow(path, mode === "recover" || mode === "draft" ? mode : "open", undefined, undefined, template as string | undefined, id), opens ? path : undefined);
});
async function confirmOpenForEditing(window: BrowserWindow | null, path: string): Promise<boolean> {
  const options: Electron.MessageBoxOptions = {
    type: "question", message: `Open “${basename(path)}” for editing?`, detail: path,
    buttons: ["Open", "Cancel"], defaultId: 0, cancelId: 1,
  };
  if (e2e && (!window || !window.isVisible())) {
    const scripted = (globalThis as { e2eMessageBox?: (options: Electron.MessageBoxOptions) => number }).e2eMessageBox;
    return (scripted ? scripted(options) : 1) === 0;
  }
  const result = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
  return result.response === 0;
}
ctx.handle(CHANNELS.newTab, (event, path?: string) => {
  if (path !== undefined && (typeof path !== "string" || !canOpenDocument(ctx, path))) throw new Error("That file was not opened through the app.");
  if (path !== undefined && showDocument(path, event.sender.id)) return;
  const id = event.sender.id, parent = ctx.windowOf(event.sender) ?? undefined;
  unlessQuitting(() => createWindow(path, "open", parent, undefined, undefined, id), path);
});
/** Where the writer goes when window `id` closes by itself: the window that opened it, or another that is settled. */
function windowAfter(id: number): BrowserWindow | undefined {
  const alive = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
  const recipientId = pickErrorRecipient(
    id,
    alive.map((w) => ({
      id: w.webContents.id,
      focused: w.isFocused(),
      opening: openingWindows.has(w.webContents.id),
      closing: closable.has(w.webContents.id) || closing.has(w.webContents.id),
    })),
    openerOf.get(id),
  );
  return recipientId !== null ? alive.find((w) => w.webContents.id === recipientId) : undefined;
}
ctx.handle(CHANNELS.importCancelled, (event) => {
  const id = event.sender.id;
  const window = ctx.windowOf(event.sender);
  if (!window || !openingWindows.delete(id)) return false;
  const next = windowAfter(id);
  // The only window stays, as the blank page the app starts with.
  if (!next) { windowPaths.delete(id); return false; }
  closable.add(id);
  window.hide();
  bringForward(next);
  setImmediate(() => { if (!window.isDestroyed()) window.close(); });
  return true;
});
ctx.handle(CHANNELS.openFailed, (event) => {
  const id = event.sender.id;
  const window = ctx.windowOf(event.sender);
  const fileName = openingWindows.get(id);
  if (!window || !fileName) return false;
  const message = openFailedMessage(fileName);
  openingWindows.delete(id);
  closable.add(id);
  const recipient = windowAfter(id);
  window.hide();
  if (recipient) {
    const targetId = recipient.webContents.id;
    if (ready.has(targetId)) ctx.send(recipient, CHANNELS.showError, message);
    else queuedErrors.set(targetId, [...(queuedErrors.get(targetId) ?? []), message]);
    bringForward(recipient);
    setImmediate(() => { if (!window.isDestroyed()) window.close(); });
    return true;
  }
  showingOpenError++;
  const options: Electron.MessageBoxOptions = { type: "error", message, buttons: ["OK"], defaultId: 0, cancelId: 0 };
  setImmediate(() => {
    if (!window.isDestroyed()) window.close();
    const finish = () => {
      showingOpenError--;
      if (!showingOpenError && !BrowserWindow.getAllWindows().length && (process.platform !== "darwin" || quitRequested)) app.quit();
    };
    if (e2e) {
      const scripted = (globalThis as { e2eMessageBox?: (opts: Electron.MessageBoxOptions) => number }).e2eMessageBox;
      scripted?.(options);
      finish();
    } else {
      void dialog.showMessageBox(options).finally(finish);
    }
  });
  return true;
});
ctx.handle(CHANNELS.tabAction, (event, action: unknown) => tabAction(ctx.windowOf(event.sender), action));
ctx.handle(CHANNELS.openExternal, (_event, url: string) => {
  if (isWebUrl(url)) void shell.openExternal(url);
});
// Open the board that Backlot already has on screen. Never pass a path, script text or an invite.
ctx.handle("backlot:show-schedule", async (_event, project: unknown, day: unknown) => {
  const valid = (id: unknown): id is string => typeof id === "string" && /^[a-zA-Z0-9_-]{1,200}$/.test(id);
  if (!valid(project) || (day !== undefined && !valid(day))) throw new Error("Open the shooting schedule in Backlot.");
  const query = new URLSearchParams({ project });
  if (valid(day)) query.set("day", day);
  await shell.openExternal("backlot://schedule?" + query.toString());
});
ctx.handle("shell:message-box", async (event, options: Electron.MessageBoxOptions) => {
  const window = ctx.windowOf(event.sender);
  // Only one window asks at a time, and its sheet is out of sight in a tab behind another.
  if (window && askedToQuit.has(event.sender.id)) bringForward(window);
  if (e2e && (!window || !window.isVisible())) {
    // A test may script the answer; otherwise take "Don't Save" or the cancel button, never a visible sheet.
    const scripted = (globalThis as { e2eMessageBox?: (options: Electron.MessageBoxOptions) => number }).e2eMessageBox;
    const buttons = options.buttons ?? ["OK"];
    const dontSave = buttons.findIndex((label) => /don.t save/i.test(label));
    return { response: scripted ? scripted(options) : dontSave >= 0 ? dontSave : options.cancelId ?? 0, checkboxChecked: false };
  }
  return window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options);
});

registerServices(ctx);
registerSceneRewrites(ctx, () => {
  if (quitClosing) throw new Error("Cold Open is quitting.");
  return createWindow(undefined, "rewrite");
}, windowPaths);

function openJoinWindow(join: JoinHandoff): void {
  unlessQuitting(() => joins.set(createWindow().webContents, join));
}
ctx.handle(SYNC.newJoinWindow, (_event, invite: string) => {
  parseInvite(invite);
  openJoinWindow({ invite, confirm: false });
});
ctx.handle(SYNC.takeJoin, ({ sender }) => {
  const join = joins.get(sender);
  joins.delete(sender);
  return join ?? null;
});

// Launch Services can deliver the invite before app.ready. Keep the key in memory, out of the window URL.
app.on("open-url", (event, invite) => {
  event.preventDefault();
  if (!/^screenplay:\/\/join\?/i.test(invite) || invite.length > 8192) return;
  const join = { invite, confirm: true };
  if (app.isReady()) openJoinWindow(join);
  else launchInvite = join;
});

app.on("open-file", (event, path) => {
  event.preventDefault();
  unlessQuitting(() => {
    if (isTakesPath(path)) {
      if (app.isReady()) openTakes(path);
      else pendingTakes.push(path);
      return;
    }
    allowDocumentOpen(ctx, path);
    if (app.isReady()) openInBestWindow(path);
    else pendingOpen.push(path);
  }, path);
});

app.on("second-instance", (_event, argv, workingDirectory) => {
  const args = argv.slice(1).filter((arg) => !arg.startsWith("-")).map((arg) => resolve(workingDirectory, arg));
  const documents = args.filter(isDocumentPath), takes = args.filter(isTakesPath);
  if (quitClosing) {
    for (const path of documents) unlessQuitting(() => { allowDocumentOpen(ctx, path); openInBestWindow(path); }, path);
    for (const path of takes) unlessQuitting(() => openTakes(path), path);
    return;
  }
  let front: BrowserWindow | undefined;
  for (const path of documents) { allowDocumentOpen(ctx, path); front = openInBestWindow(path); }
  for (const path of takes) openTakes(path);
  // Bring the app forward either way: the window that took the file, or the one the writer was last in.
  const window = front ?? BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  if (window) bringForward(window);
  else if (!takes.length) createWindow();
});

app.whenReady().then(() => {
  // Before any window loads the page.
  if (!devUrl) serveRenderer(rendererRoot);
  registerSystemAccent(ctx);
  if (e2e) app.dock?.hide();
  // A packaged app takes its icon from the bundle; running from source would otherwise show Electron's.
  else if (!app.isPackaged) app.dock?.setIcon(join(import.meta.dirname, "../../build/icon-1024.png"));
  app.setAboutPanelOptions({
    applicationName: "Cold Open",
    applicationVersion: app.getVersion(),
    copyright: "Free and open source.",
  });
  rebuildMenu();
  if (pendingOpen.length) for (const path of pendingOpen) {
    allowDocumentOpen(ctx, path);
    if (!documentWindow(path)) createWindow(path);
  }
  else {
    const restore = ctx.settings.get("workspace.restoreWindows") === true ? previousWindows.filter((row) => reopenable(row.path, row.location)) : [];
    // Grant only the main-owned, validated saved-file list. Recovery remains a separate explicit prompt.
    for (const row of restore) ctx.allowPath(row.path);
    if (restore.length) for (const row of restore) { if (!documentWindow(row.path)) createWindow(row.path, "open", undefined, row.bounds); }
    else if (!launchInvite) createWindow();
  }
  if (launchInvite) openJoinWindow(launchInvite);
  launchInvite = undefined;
  pendingOpen = [];
  // The phone service waits for the restored renderer to register the script before importing takes.
  const takes = [...new Set(pendingTakes)];
  pendingTakes = [];
  for (const path of takes) openTakes(path);
  app.on("activate", () => {
    if (!BrowserWindow.getAllWindows().length) newBlankWindow();
  });
});

app.on("before-quit", () => {
  if (quitRequested) return;
  workspaceMemory.quit();
  quitRequested = true;
  quitNumber++;
  // Electron asks every window to close right after this. Each one refuses, and then they are asked in turn.
  if (BrowserWindow.getAllWindows().length) setImmediate(() => void reviewQuit());
  else quitClosing = true;
});

// Finder can hand over a file as the app ends. The next copy of the app opens it.
app.on("quit", () => {
  const paths = afterQuit.flatMap(({ path }) => path ?? []);
  if (paths.length) app.relaunch({ args: [...process.argv.slice(1).filter((arg) => !isDocumentPath(arg) && !isTakesPath(arg)), ...paths] });
});

app.on("window-all-closed", () => {
  if (!showingOpenError && (process.platform !== "darwin" || quitRequested)) app.quit();
});

// Keeps an older Screenplay or Inklot settings folder in use; see user-data.ts.
function useLegacyUserData(): void {
  if (app.commandLine.hasSwitch("user-data-dir")) return;
  const folder = legacyUserDataPath(app.getPath("appData"), app.getPath("userData"), (dir) => existsSync(join(dir, "settings.json")));
  if (folder) app.setPath("userData", folder);
}
