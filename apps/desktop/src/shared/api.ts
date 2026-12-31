// The contract between the renderer and the main process. The preload script exposes a DesktopBridge
// as window.desktop. Features add their own channels: a main-process service registers handlers named
// "<feature>:<operation>", and the feature calls them through invoke(). Channel names and payload types
// for a feature live in src/shared/channels/<feature>.ts so both sides import the same types.

export interface RichClipboard {
  rtf?: string;
  html?: string;
  text?: string;
}

export interface DesktopBridge {
  /** Request/response to a handler registered in the main process. Rejects with the handler's error message. */
  invoke<T = unknown>(channel: string, ...args: unknown[]): Promise<T>;
  /** Messages pushed from the main process (menu commands, sync updates, dictation progress). Returns an unsubscribe function. */
  on(channel: string, listener: (...args: unknown[]) => void): () => void;
  /** macOS spell checking through Chromium's native checker. */
  spelling: {
    isMisspelled(word: string): boolean;
    suggestions(word: string): string[];
    addToDictionary(word: string): void;
  };
  platform: string;
}

// Core channels owned by the shell. Feature channels live under src/shared/channels/.

export interface MenuCommand {
  id: string;
  label: string;
  menu: MenuName;
  /** Electron accelerator, for example "CmdOrCtrl+Shift+E". */
  accelerator?: string;
  /** Items in the same group sit together; a separator goes between groups. */
  group?: string;
  enabled?: boolean;
  checked?: boolean;
}

export const MENUS = ["File", "Edit", "Format", "View", "Script", "Production", "Tools", "Help"] as const;
export type MenuName = (typeof MENUS)[number];
export const GUIDE_URL = "https://mindinmotionsoftware.com/guides/cold-open/";

/** The largest file the open dialog reads with `readOnly` (a reference script). Larger than any real script. */
export const MAX_READ_ONLY_OPEN_BYTES = 50 * 1024 * 1024;

export interface OpenedFile {
  path: string;
  name: string;
  /** The file's bytes. Text formats are decoded by the renderer. */
  data: Uint8Array;
  /** SHA-256 of the bytes read, for optimistic save-conflict protection. */
  fileHash?: string;
}

export interface FileFilter {
  name: string;
  extensions: string[];
}

export const CHANNELS = {
  /** renderer → main: replace this window's menu commands. */
  setMenu: "shell:set-menu",
  /** main → renderer: a menu item was chosen. Payload: command id. */
  runCommand: "shell:run-command",
  /** renderer → main: the window title, edited flag and file path for the proxy icon. */
  setWindowState: "shell:set-window-state",
  /**
   * main → renderer: the window wants to close; reply with shell:close-allowed when it may. Payload: the number of the
   * quit it is part of, or 0, and the step (QuitStep).
   */
  closeRequested: "shell:close-requested",
  closeAllowed: "shell:close-allowed",
  /**
   * renderer → main: the reply to a quit's "hold", "close" and "finish". Payload: the step, and whether the window is still as it
   * was when it agreed. Also "kept": it changed, and a recovery copy has that. And "more": something came in after its answer.
   */
  quitHeld: "shell:quit-held",
  /** main → renderer: the quit was called off, or another window changed, so take typing again. */
  quitReleased: "shell:quit-released",
  newWindow: "shell:new-window",
  newTab: "shell:new-tab",
  tabAction: "shell:tab-action",
  /** main → renderer: whether macOS is drawing its tab bar over this window's title bar. */
  nativeTabBar: "shell:native-tab-bar",
  /** main → renderer: open this file in this window (Finder double-click, recent menu, launch argument). */
  openPath: "shell:open-path",
  /**
   * renderer → main: this window is about to open a file, or to save its script to it (second argument). False when
   * another window has the file or is opening it; to open, that window comes forward. Send releaseDocument once done.
   */
  claimDocument: "shell:claim-document",
  releaseDocument: "shell:release-document",
  /** renderer → main: the writer cancelled the import this blank window was made for. Closes it, unless it is the only one. */
  importCancelled: "shell:import-cancelled",
  /** renderer → main: this window's initial open failed while still blank; close it and show the error elsewhere. */
  openFailed: "shell:open-failed",
  /** main → renderer: show an error toast in this window (for example, after a companion tab failed to open). */
  showError: "shell:show-error",
  openDialog: "files:open-dialog",
  saveDialog: "files:save-dialog",
  readFile: "files:read",
  writeFile: "files:write",
  recentFiles: "files:recent",
  addRecent: "files:add-recent",
  revealInFinder: "files:reveal",
  settingsGet: "settings:get",
  settingsSet: "settings:set",
  /** main → renderer: settings changed in another window. */
  settingsChanged: "settings:changed",
  /** renderer → main: whether this window is recording a new shortcut, so its keys must not run menu commands. */
  recordShortcut: "shell:record-shortcut",
  openExternal: "shell:open-external",
  pasteMatchStyle: "clipboard:paste-match-style",
} as const;

/**
 * Quit has three steps, and no window goes on to the next until all have finished one. "ask": put the usual questions.
 * "hold": stop taking typing, and say whether anything changed since. "close": keep a recovery copy of what came in even
 * so, again until nothing new came in. "finish": the same, once that has gone on too long; the copy may then lack what
 * co-writers wrote last. The main process then closes them all. A window closing by itself has only "close", which asks and
 * cleans up too.
 */
export type QuitStep = "ask" | "hold" | "close" | "finish";

/** The app's own document format. */
export const NATIVE_EXTENSION = "screenplay";
