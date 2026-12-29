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
import { CHANNELS, MENUS, type MenuCommand } from "../shared/api.ts";
import { createContext } from "./context.ts";
import { isScreenplayFile, reopenable, SCREENPLAY_EXTENSIONS } from "./recent-files.ts";
import { attachDocumentTab, loadNativeTabState, performTabAction, TabGroups } from "./native-tabs.ts";
import { registerSystemAccent } from "./system-accent.ts";
import { registerServices } from "./services/index.ts";
import { allowDocumentOpen, canOpenDocument, recoveryInUse, resetRecoveryOffer } from "./services/files.ts";
import { openTakesFile } from "./services/phone.ts";
import { checkForUpdatesWithoutWindow } from "./services/updates.ts";
import { isTakesFileName } from "./phone/takes.ts";
import { isWebUrl, menuCommands, openFailedMessage, orderMenuSections, pickErrorRecipient, SUBMENUS } from "./page-input.ts";
import { APP_PAGE, isAppPage } from "./renderer-url.ts";
import { realLocation } from "./safe-fs.ts";
import { registerSceneRewrites } from "./scene-rewrite.ts";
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
// Quit asks each window in turn (unsaved changes); after a window agrees and closes, quitting continues.
let quitRequested = false;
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
  if (mode === "open" && path && ctx.isAllowedPath(path)) windowPaths.set(id, path);
  rememberWindow(window);
  let positionTimer: ReturnType<typeof setTimeout> | undefined;
  const rememberPosition = () => { clearTimeout(positionTimer); positionTimer = setTimeout(() => rememberWindow(window), 300); };
  window.on("move", rememberPosition); window.on("resize", rememberPosition);
  window.on("closed", () => { clearTimeout(positionTimer); windowPaths.delete(id); workspaceMemory.close(id); tabGroups.remove(windowId); tabBarSent.delete(windowId);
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
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (isWebUrl(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (url !== window.webContents.getURL()) event.preventDefault();
  });
  // A reloaded page never answers a close request sent to the page it replaced, so forget that request too.
  window.webContents.on("did-start-loading", () => { ready.delete(id); closing.delete(id); recording.stop(id); });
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
    ready.delete(id); closing.delete(id); recording.stop(id);
    recoveryInUse.delete(id);
    if (details.reason !== "clean-exit" && !window.isDestroyed()) {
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
    // Not loaded yet: nothing to save, so close straight away.
    if (!ready.has(id)) {
      closable.add(id);
      setImmediate(() => { if (!window.isDestroyed()) window.close(); });
      return;
    }
    if (closing.has(id)) return;
    closing.add(id);
    ctx.send(window, CHANNELS.closeRequested);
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
    if (quitRequested) setImmediate(() => app.quit());
  });
  window.on("focus", rebuildMenu);
  return window;
}

function openInBestWindow(path: string): void {
  const target = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  if (!target) {
    createWindow(path);
    return;
  }
  // The renderer decides whether to load into this window (untitled and unchanged) or ask for a new one.
  const id = target.webContents.id;
  if (ready.has(id)) ctx.send(target, CHANNELS.openPath, path);
  else queuedOpen.set(id, [...(queuedOpen.get(id) ?? []), path]);
}

async function openWithoutWindow(): Promise<void> {
  const result = await dialog.showOpenDialog({
    title: "Open",
    properties: ["openFile"],
    filters: [{ name: "Screenplays", extensions: [...SCREENPLAY_EXTENSIONS, "pdf", ...EDITOR_IMPORTS] }],
  });
  for (const path of result.filePaths) {
    allowDocumentOpen(ctx, path);
    createWindow(path);
  }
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
      const newWindowItem: MenuItemConstructorOptions = { label: "New Window", accelerator: "CmdOrCtrl+Shift+N", click: () => createWindow() };
      if (!list.length) {
        // With no window focused (all closed on macOS), New and Open still work from the main process.
        sections.unshift([
          { label: "New", accelerator: "CmdOrCtrl+N", click: () => createWindow() },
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
    const items = joinSections(sections);
    if (items.length) template.push({ label: menu, submenu: items });
  }
  template.push(process.platform === "darwin" ? {
    label: "Window", submenu: [
      { role: "minimize" }, { role: "zoom" }, { type: "separator" },
      { label: "Show / Hide Tab Bar", click: () => tabAction(BrowserWindow.getFocusedWindow(), "toggle") },
      { label: "Merge All Windows into Tabs", click: () => tabAction(BrowserWindow.getFocusedWindow(), "merge") },
      { label: "Move Tab to New Window", click: () => tabAction(BrowserWindow.getFocusedWindow(), "detach") },
      { type: "separator" }, { role: "front" }, { role: "window" },
    ],
  } : { role: "windowMenu" });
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
  // The first edit after each save comes here. The same script needs no look at a drive that may be slow to answer.
  if (state.path && state.path === windowPaths.get(event.sender.id) && state.path === window.getRepresentedFilename()) return;
  const path = state.path && ctx.isAllowedPath(state.path) && isScreenplayFile(state.path) ? state.path : "";
  if (state.edited || state.path) openingWindows.delete(event.sender.id);
  window.setRepresentedFilename(path);
  if (path) windowPaths.set(event.sender.id, path); else windowPaths.delete(event.sender.id);
  rememberWindow(window);
});
ctx.handle(CHANNELS.closeAllowed, (event) => {
  const window = ctx.windowOf(event.sender);
  if (!window) return;
  closing.delete(event.sender.id);
  closable.add(event.sender.id);
  window.close();
});
ctx.handle("shell:close-cancelled", (event) => {
  closing.delete(event.sender.id);
  quitRequested = false;
  workspaceMemory.cancelQuit();
});
// A window may hand another window only a file it can already reach. A file it may only read (a project search
// result) becomes writable only after the writer confirms in a dialog this process shows, so a page cannot turn
// a search into write access by asking for a window.
ctx.handle(CHANNELS.newWindow, async (event, path?: string, mode: WindowMode = "open", template?: unknown) => {
  if (path !== undefined && (typeof path !== "string" || !ctx.isReadablePath(path))) {
    throw new Error("That file was not opened through the app.");
  }
  if (template !== undefined && !isTemplateId(template) && ownTemplateName(template) === null) throw new Error("Unknown document template.");
  if (path !== undefined && !canOpenDocument(ctx, path)) {
    if (!(await confirmOpenForEditing(ctx.windowOf(event.sender), path))) return;
    // The file may have been swapped for a link while the dialog was open; the read grant is pinned to where the
    // path led when it was chosen, so recheck it before upgrading.
    if (!ctx.isReadablePath(path)) throw new Error("That file changed while you were deciding. Search for it again.");
    ctx.allowPath(path);
  }
  createWindow(path, mode === "recover" || mode === "draft" ? mode : "open", undefined, undefined, template as string | undefined, event.sender.id);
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
  createWindow(path, "open", ctx.windowOf(event.sender) ?? undefined, undefined, undefined, event.sender.id);
});
ctx.handle(CHANNELS.openFailed, (event) => {
  const id = event.sender.id;
  const window = ctx.windowOf(event.sender);
  const fileName = openingWindows.get(id);
  if (!window || !fileName) return false;
  const message = openFailedMessage(fileName);
  openingWindows.delete(id);
  closable.add(id);
  const openerId = openerOf.get(id);
  const alive = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
  const recipientId = pickErrorRecipient(
    id,
    alive.map((w) => ({
      id: w.webContents.id,
      focused: w.isFocused(),
      opening: openingWindows.has(w.webContents.id),
      closing: closable.has(w.webContents.id) || closing.has(w.webContents.id),
    })),
    openerId,
  );
  const recipient = recipientId !== null ? alive.find((w) => w.webContents.id === recipientId) : undefined;
  window.hide();
  if (recipient) {
    const targetId = recipient.webContents.id;
    if (ready.has(targetId)) ctx.send(recipient, CHANNELS.showError, message);
    else queuedErrors.set(targetId, [...(queuedErrors.get(targetId) ?? []), message]);
    if (!e2e) {
      if (recipient.isMinimized()) recipient.restore();
      recipient.show();
      recipient.focus();
    }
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
registerSceneRewrites(ctx, () => createWindow(undefined, "rewrite"), windowPaths);

function openJoinWindow(join: JoinHandoff): void {
  const window = createWindow();
  joins.set(window.webContents, join);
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
  if (isTakesPath(path)) {
    if (app.isReady()) openTakes(path);
    else pendingTakes.push(path);
    return;
  }
  allowDocumentOpen(ctx, path);
  if (app.isReady()) openInBestWindow(path);
  else pendingOpen.push(path);
});

app.on("second-instance", (_event, argv, workingDirectory) => {
  const args = argv.slice(1).filter((arg) => !arg.startsWith("-")).map((arg) => resolve(workingDirectory, arg));
  const documents = args.filter(isDocumentPath), takes = args.filter(isTakesPath);
  for (const path of documents) { allowDocumentOpen(ctx, path); openInBestWindow(path); }
  for (const path of takes) openTakes(path);
  // Bring the app forward either way: the window that took the file, or the one the writer was last in.
  const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  if (!window) { if (!documents.length && !takes.length) createWindow(); return; }
  if (window.isMinimized()) window.restore();
  if (!e2e) window.show();
  window.focus();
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
  if (pendingOpen.length) for (const path of pendingOpen) (allowDocumentOpen(ctx, path), createWindow(path));
  else {
    const restore = ctx.settings.get("workspace.restoreWindows") === true ? previousWindows.filter((row) => reopenable(row.path, row.location)) : [];
    // Grant only the main-owned, validated saved-file list. Recovery remains a separate explicit prompt.
    for (const row of restore) ctx.allowPath(row.path);
    if (restore.length) for (const row of restore) createWindow(row.path, "open", undefined, row.bounds);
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
    if (!BrowserWindow.getAllWindows().length) createWindow();
  });
});

app.on("before-quit", () => {
  workspaceMemory.quit();
  quitRequested = true;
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
