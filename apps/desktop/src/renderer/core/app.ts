// The renderer's app object: the open document, the editor bridge, UI state (view, panels, modals, toasts)
// and the feature registry. Features are folders under src/renderer/features with an index.tsx whose default
// export is a Feature; they are discovered automatically, so adding one touches no shared file.
import type { ComponentType, Ref } from "react";

import { matchesKey } from "../../shared/accelerator.ts";
import { observeNavigation } from "./location-history.ts";
import { keepOwnDualKey, resolveCommands } from "./shortcuts.ts";
import { CHANNELS, type MenuCommand, type MenuName } from "../../shared/api.ts";
import type { EditorBridge } from "./editor-bridge.ts";
import { errorMessage } from "./errors.ts";
import { desktop } from "./platform.ts";
import { DocumentSession, ReadOnlyError } from "./session.ts";

export interface Command {
  id: string;
  label: string;
  /** Put the command in this application menu. Commands without a menu still appear in the command palette. */
  menu?: MenuName;
  group?: string;
  /** Electron accelerator syntax: "CmdOrCtrl+Shift+E", "CmdOrCtrl+1", "Alt+Tab". */
  accelerator?: string;
  /** Hide from the command palette. */
  hidden?: boolean;
  run(app: App): unknown;
  enabled?(app: App): boolean;
  checked?(app: App): boolean;
  /** Its menu item and keys keep working while a dialog or the palette is open. The others wait until it closes. */
  inDialogs?: boolean | ((app: App) => boolean);
}

export interface PanelDef {
  id: string;
  title: string;
  side: "left" | "right";
  order?: number;
  /** Ids of panels this one replaced. Saved workspaces and other callers still open it by them. */
  aliases?: readonly string[];
  component: ComponentType;
  /** A planning view docked beside the script must not be mounted twice when it returns to full size. */
  requiresScript?: boolean;
  /** While true, the panel fills its sidebar and brings its own heading: no tabs or title above it. */
  standsAlone?(session: DocumentSession): boolean;
  /** Takes the keyboard when the writer picks the panel from the sidebar's menu. Without it, focus stays on the menu's button. */
  focus?(): void;
}

/** A main area view: the script page, index cards, outline. */
export interface ViewDef {
  id: string;
  title: string;
  order?: number;
  component: ComponentType;
  /**
   * Older view ids that open this view, for saved workspaces, shortcuts and callers that still name them. `open`
   * runs first and picks the matching mode. Each id keeps its `view.<id>` command, out of the menus.
   */
  aliases?: Record<string, { label: string; open(app: App): void }>;
}

export interface ModalProps<P = any> {
  close(): void;
  /** A dialog with unsaved work can handle Escape, Close and backdrop clicks before calling close(). */
  dismissRef?: Ref<() => void>;
  props: P;
}

export interface ModalDef {
  id: string;
  title: string | ((props: unknown) => string);
  /** Pixel width; "wide" is most of the window. */
  width?: number | "wide";
  component: ComponentType<ModalProps>;
}

export interface StatusItemDef {
  id: string;
  order?: number;
  component: ComponentType;
}

export interface ToolbarItemDef {
  id: string;
  order?: number;
  component: ComponentType;
}

/** A section of the Settings window (Cmd+,). */
export interface SettingsSectionDef {
  id: string;
  title: string;
  order?: number;
  component: ComponentType;
}

export interface Feature {
  id: string;
  commands?: Command[];
  panels?: PanelDef[];
  views?: ViewDef[];
  modals?: ModalDef[];
  status?: StatusItemDef[];
  toolbar?: ToolbarItemDef[];
  settings?: SettingsSectionDef[];
  /** Runs once at startup, after every feature is registered, and lasts as long as the window. */
  activate?(app: App): void;
}

export interface ActivityEntry { id: number; message: string; at: number; count: number; }
/** The one button a message can have beside its close button. Pressing it takes the message away. */
export interface ToastAction {
  label: string;
  run(): unknown;
  /** It is about the script, so while a dialog is open it waits behind it. */
  waits?: boolean;
  /** It stays until it is answered. Implies `waits`. */
  stays?: boolean;
  /** For when closing the message decides something too. */
  close?: { label: string; run(): unknown };
}
export interface Toast {
  id: number;
  message: string;
  kind: "info" | "error" | "success";
  /** When it went up. */
  at: number;
  key?: string;
  action?: ToastAction;
}

/** Long enough to finish a sentence and reach the button. */
const ACTION_MS = 12_000;

export interface UiState {
  view: string;
  leftPanel: string | null;
  rightPanel: string | null;
  modal: { id: string; key: number; props: unknown } | null;
  paletteOpen: boolean;
  focusMode?: boolean;
  /** The window is too narrow for the page beside the left sidebar, which steps aside (Shell.tsx) unless it was opened there by hand. */
  leftNarrow?: boolean;
  leftByHand?: boolean;
  toasts: Toast[];
}

type Listener = () => void;

export class App {
  session: DocumentSession;
  editor: EditorBridge | null = null;
  /** Set by a dialog holding work that isn't in the script. Resolves false when the writer wants to go back to it. */
  closeGuard: (() => Promise<boolean>) | null = null;
  ui: UiState = { view: "script", leftPanel: "navigator", rightPanel: null, modal: null, paletteOpen: false, toasts: [] };
  settings: Record<string, unknown> = {};
  readonly features: Feature[] = [];
  private readonly listeners = new Set<Listener>();
  private readonly sessionListeners = new Set<(session: DocumentSession, previous: DocumentSession) => void>();
  private readonly flushers = new Set<() => void>();
  private toastId = 0;
  private dialogAt = 0;
  private toastTimers = new Map<number, ReturnType<typeof setTimeout>>();
  activity: ActivityEntry[] = [];
  clearActivity(): void { this.activity = []; this.emit(); }
  private releaseNavigation: (() => void) | undefined;
  private menuTimer: ReturnType<typeof setTimeout> | undefined;

  private focusBeforeHold: Element | null = null;

  /** Stop taking typing and clicks, or take them again. What was being typed in a field goes where leaving the field puts it. */
  hold(on: boolean): void {
    const root = document.documentElement;
    if (root.inert === on) return;
    if (on) {
      this.focusBeforeHold = document.activeElement;
      (this.focusBeforeHold as HTMLElement | null)?.blur();
    }
    root.inert = on;
    if (!on) (this.focusBeforeHold as HTMLElement | null)?.focus({ preventScroll: true });
  }

  constructor() {
    this.session = DocumentSession.untitled();
    // A window made to open a file starts locked, before the editor can take focus (features/file opens it).
    const launch = typeof location === "undefined" ? null : new URLSearchParams(location.search).get("open");
    if (launch) this.session.setOpening(launch);
  }

  register(feature: Feature): void {
    this.features.push(feature);
  }

  get commands(): Command[] {
    return resolveCommands(this.features.flatMap((feature) => feature.commands ?? []), this.settings["keyboard.bindings"]);
  }
  get panels(): PanelDef[] {
    return this.features.flatMap((feature) => feature.panels ?? []).sort((a, b) => (a.order ?? 50) - (b.order ?? 50));
  }
  get views(): ViewDef[] {
    return this.features.flatMap((feature) => feature.views ?? []).sort((a, b) => (a.order ?? 50) - (b.order ?? 50));
  }
  get modals(): ModalDef[] {
    return this.features.flatMap((feature) => feature.modals ?? []);
  }
  get statusItems(): StatusItemDef[] {
    return this.features.flatMap((feature) => feature.status ?? []).sort((a, b) => (a.order ?? 50) - (b.order ?? 50));
  }
  get settingsSections(): SettingsSectionDef[] {
    return this.features.flatMap((feature) => feature.settings ?? []).sort((a, b) => (a.order ?? 50) - (b.order ?? 50));
  }
  get toolbarItems(): ToolbarItemDef[] {
    return this.features.flatMap((feature) => feature.toolbar ?? []).sort((a, b) => (a.order ?? 50) - (b.order ?? 50));
  }

  /**
   * Write edits that are still held outside the document (a section title being typed, a synopsis waiting for
   * its pause) into it now. Save, Export, closing the window and swapping the document call this first, so
   * what they read is what the writer sees. False when some of it couldn't be written.
   */
  flushPending(): boolean {
    let written = true;
    for (const flush of [...this.flushers]) {
      try {
        flush();
      } catch (error) {
        written = false;
        console.error("Writing a pending edit failed", error);
      }
    }
    return written;
  }

  /** Register a flush for flushPending. Returns a function that removes it. */
  onFlush(flush: () => void): () => void {
    this.flushers.add(flush);
    return () => this.flushers.delete(flush);
  }

  /** Swap the open document (File > Open into this window, New). The old session is destroyed. */
  setSession(session: DocumentSession): void {
    if (session === this.session) return;
    this.flushPending();
    const previous = this.session;
    // Their buttons act on the script that is leaving.
    for (const toast of this.ui.toasts) if (toast.action) this.dismissToast(toast.id);
    this.session = session;
    // The editor first. Taking a new document drops everything drawn on the page, so a listener that draws page breaks,
    // marks or highlights has to find the new one there; drawn on the old one, they would be lost.
    this.editor?.bind?.(session);
    for (const listener of this.sessionListeners) listener(session, previous);
    previous.destroy();
    this.emit();
  }

  onSession(listener: (session: DocumentSession, previous: DocumentSession) => void): () => void {
    this.sessionListeners.add(listener);
    return () => this.sessionListeners.delete(listener);
  }

  setEditor(editor: EditorBridge | null): void {
    this.releaseNavigation?.();
    this.editor = editor;
    this.releaseNavigation = editor ? observeNavigation(() => this.session, editor, () => this.refreshMenu()) : undefined;
    this.emit();
  }

  async runCommand(id: string): Promise<void> {
    const command = this.commands.find((c) => c.id === id);
    if (!command || (command.enabled && !command.enabled(this))) return;
    try {
      await command.run(this);
    } catch (error) {
      this.toast(errorMessage(error), "error");
    }
    this.refreshMenu();
  }

  /** Whether a command can run from the menu bar or its keys. A dialog's own buttons call runCommand. */
  private menuEnabled(command: Command): boolean {
    const { inDialogs } = command;
    return ((!this.ui.modal && !this.ui.paletteOpen) || (typeof inDialogs === "function" ? inDialogs(this) : !!inDialogs)) && (!command.enabled || command.enabled(this));
  }

  /** Call before hiding a sidebar: if the keyboard focus is in it, the script gets the focus. Unless it is no longer `isHidden` by then. */
  private leaveSidebar(selector: string, isHidden: () => boolean): void {
    if (!globalThis.document?.activeElement?.closest(selector)) return;
    requestAnimationFrame(() => {
      const now = document.activeElement;
      if (!now || now === document.body || now.closest(selector) && isHidden()) this.editor?.focus();
    });
  }

  setFocusMode(enabled: boolean): void {
    if (enabled) this.leaveSidebar(".sidepanel", () => !!this.ui.focusMode);
    this.ui = { ...this.ui, focusMode: enabled };
    this.emit();
    this.refreshMenu();
  }

  /** The view an id opens: its own, or the one that answers to it as an older id. */
  viewFor(id: string): ViewDef | undefined {
    return this.views.find((view) => view.id === id) ?? this.views.find((view) => view.aliases && Object.hasOwn(view.aliases, id));
  }

  setView(id: string): void {
    const target = this.viewFor(id);
    if (target && target.id !== id) target.aliases![id]!.open(this);
    const view = target?.id ?? id;
    const closeCompanion = view !== "script" && this.panels.find(p => p.id === this.ui.rightPanel)?.requiresScript;
    this.ui = { ...this.ui, view, ...(closeCompanion ? { rightPanel: null } : {}) };
    this.emit();
    this.refreshMenu();
  }

  /** Show a side panel, or hide it when it is already showing (toggle). */
  togglePanel(id: string, show?: boolean): void {
    const panel = this.panels.find((p) => p.id === id || p.aliases?.includes(id));
    if (!panel) return;
    const key = panel.side === "left" ? "leftPanel" : "rightPanel";
    const visible = this.ui[key] === panel.id;
    const opening = show ?? !visible;
    if (!opening) this.leaveSidebar(`.sidepanel-${panel.side}`, () => !this.ui[key]);
    this.ui = { ...this.ui, [key]: opening ? panel.id : null,
      ...(panel.side === "left" ? { leftByHand: opening && !!(this.ui.leftNarrow || this.ui.leftByHand) } : {}),
      ...(opening && panel.requiresScript ? { view: "script", focusMode: false } : {}) };
    this.emit();
    this.refreshMenu();
  }

  setLeftNarrow(narrow: boolean): void {
    if (narrow === !!this.ui.leftNarrow) return;
    // Only Write is ever too narrow, so a visit to another view leaves the writer's choice alone.
    this.ui = { ...this.ui, leftNarrow: narrow, leftByHand: !!this.ui.leftByHand && (narrow || this.ui.view !== "script") };
    this.emit();
    this.refreshMenu();
  }

  openModal(id: string, props?: unknown): void {
    // A message from before would sit over the dialog's buttons. Errors stay in Recent Errors; one raised just now is about this.
    // One with a button waits behind the dialog instead.
    for (const toast of this.ui.toasts) if (Date.now() - toast.at > 1000 && !toast.action) this.dismissToast(toast.id);
    this.dialogAt = Date.now();
    // A new instance needs a new React key. Its props may contain a whole script or a large binary file.
    this.ui = { ...this.ui, modal: { id, props, key: this.revision } };
    this.emit();
    this.refreshMenu();
  }

  closeModal(): void {
    // No editor.focus() here: the workspace is still inert until the next render, and the dialog's own focus
    // handling (Shell.tsx) returns focus to the control that opened it, which keyboard users expect.
    const waited = this.ui.toasts.filter((toast) => this.toastWaits(toast));
    this.ui = { ...this.ui, modal: null };
    for (const toast of waited) this.scheduleToast(toast.id, ACTION_MS);
    this.emit();
    this.refreshMenu();
  }

  setPalette(open: boolean): void {
    this.ui = { ...this.ui, paletteOpen: open };
    this.emit();
    this.refreshMenu();
  }

  /**
   * A message with a `key` takes the place of the last one with that key, as when a setting goes on and off again.
   * `action` adds a button. The same message again keeps its place and takes the newest action.
   */
  toast(message: string, kind: Toast["kind"] = "info", key?: string, action?: ToastAction): void {
    const shown = this.ui.toasts.find((t) => t.message === message && t.kind === kind);
    const toast: Toast = { id: shown?.id ?? ++this.toastId, message, kind, at: Date.now(), ...(key ? { key } : {}), ...(action ? { action } : {}) };
    if (kind === "error") {
      const previous = this.activity.find(e => e.message === message);
      this.activity = [{ id: previous?.id ?? toast.id, message, at: Date.now(), count: (previous?.count ?? 0) + 1 }, ...this.activity.filter(e => e !== previous)].slice(0, 50);
    }
    for (const old of this.ui.toasts) if (key && old.key === key && old !== shown) this.dismissToast(old.id);
    this.ui = { ...this.ui, toasts: shown ? this.ui.toasts.map((t) => t === shown ? toast : t) : [...this.ui.toasts, toast] };
    this.emit();
    // Under the pointer it has no timer, and stays.
    if (shown && !shown.action?.stays && !this.toastTimers.has(shown.id)) return;
    // Long messages stay up longer: roughly reading speed on top of the base time.
    this.scheduleToast(toast.id, Math.max(action ? ACTION_MS : 0, (kind === "error" ? 8000 : 4000) + Math.min(12_000, message.length * 50)));
  }

  /** Keep a message up while the pointer or the keyboard is on it; let it go a few seconds after they leave. */
  holdToast(id: number, held: boolean): void {
    clearTimeout(this.toastTimers.get(id));
    this.toastTimers.delete(id);
    const toast = this.ui.toasts.find((t) => t.id === id);
    if (!held && toast) this.scheduleToast(id, Math.max(3000, toast.action ? toast.at + ACTION_MS - Date.now() : 0));
  }

  /** Whether a message with a button is waiting behind the open dialog: it was there first, or is about the script. */
  toastWaits({ action, at }: Toast): boolean {
    return !!this.ui.modal && !!action && (!!action.stays || !!action.waits || this.dialogAt - at > 1000);
  }

  /** Take back the message with this key: what it announced has been dealt with another way. */
  clearToast(key: string): void {
    for (const toast of this.ui.toasts) if (toast.key === key) this.dismissToast(toast.id);
  }

  dismissToast(id: number): void {
    clearTimeout(this.toastTimers.get(id));
    this.toastTimers.delete(id);
    this.ui = { ...this.ui, toasts: this.ui.toasts.filter((t) => t.id !== id) };
    this.emit();
  }

  private scheduleToast(id: number, ms: number): void {
    clearTimeout(this.toastTimers.get(id));
    this.toastTimers.delete(id);
    const toast = this.ui.toasts.find((t) => t.id === id);
    // closeModal starts the time of one that waited.
    if (!toast || toast.action?.stays || this.toastWaits(toast)) return;
    this.toastTimers.set(id, setTimeout(() => {
      if (!this.ui.toasts.some((t) => t.id === id && this.toastWaits(t))) this.dismissToast(id);
    }, ms));
  }

  setting<T>(key: string, fallback: T): T {
    return (this.settings[key] as T | undefined) ?? fallback;
  }

  async setSetting(key: string, value: unknown): Promise<void> {
    const previous = this.settings;
    this.settings = { ...this.settings, [key]: value };
    this.emit();
    try {
      await desktop.invoke(CHANNELS.settingsSet, key, value);
    } catch (error) {
      // The main process refused (a key it owns, such as files.* or grants.*): keep this window's copy truthful.
      if (this.settings[key] === value) this.settings = { ...this.settings, [key]: previous[key] };
      this.emit();
      throw error;
    }
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Bumped on every emit, so hooks can cache derived values per state. */
  revision = 0;

  emit(): void {
    this.revision++;
    for (const listener of this.listeners) listener();
  }

  /** Send the menu commands to the main process, debounced. Call after state that affects enabled/checked changes. */
  refreshMenu(): void {
    clearTimeout(this.menuTimer);
    this.menuTimer = setTimeout(() => {
      const items: MenuCommand[] = this.commands.filter((c) => c.menu).map((c) => ({
        id: c.id, label: c.label, menu: c.menu!,
        ...(c.group ? { group: c.group } : {}),
        ...(c.accelerator ? { accelerator: c.accelerator } : {}),
        enabled: this.menuEnabled(c),
        ...(c.checked ? { checked: c.checked(this) } : {}),
      }));
      void desktop.invoke(CHANNELS.setMenu, items);
    }, 50);
  }

  async start(): Promise<void> {
    this.settings = await desktop.invoke<Record<string, unknown>>(CHANNELS.settingsGet);
    this.settings["keyboard.bindings"] = keepOwnDualKey(this.settings["keyboard.bindings"]);
    desktop.on(CHANNELS.settingsChanged, (key, value) => {
      this.settings = { ...this.settings, [key as string]: value };
      this.emit();
      if (key === "keyboard.bindings") this.refreshMenu();
    });
    desktop.on(CHANNELS.runCommand, (id) => {
      // The menu can be a moment behind a dialog that has just opened.
      const command = this.commands.find((c) => c.id === id);
      if (command && !document.documentElement.inert && this.menuEnabled(command)) void this.runCommand(command.id);
    });
    // First of the key listeners, so a held window (see hold) runs no shortcut and Escape closes nothing.
    window.addEventListener("keydown", (event) => {
      if (!document.documentElement.inert) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, true);
    window.addEventListener("keydown", (event) => this.handleKey(event));
    window.addEventListener("focusin", () => this.refreshMenu());
    window.addEventListener("focusout", () => this.refreshMenu());
    // A read-only script refuses edits from any button (a dialog's Apply, a panel's Accept), not only commands;
    // say why nothing happened instead of failing silently.
    const refused = (error: unknown, event: Event) => {
      if (!(error instanceof ReadOnlyError)) return;
      event.preventDefault();
      this.toast(error.message, "error");
    };
    window.addEventListener("error", (event) => refused(event.error, event));
    window.addEventListener("unhandledrejection", (event) => refused(event.reason, event));
    for (const feature of this.features) {
      try {
        feature.activate?.(this);
      } catch (error) {
        console.error(`Feature ${feature.id} failed to start`, error);
      }
    }
    this.refreshMenu();
  }

  /**
   * Accelerators for keys that reach the page. In the app, a real key press for a menu command is taken by the
   * main process before the page or the menu sees it (before-input-event in src/main/index.ts) and arrives as
   * one runCommand, so what gets here is palette-only commands, everything in a browser, and synthetic input.
   * Handling it here cancels the key, which keeps the native menu from running it a second time.
   */
  private handleKey(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing || this.ui.modal || this.ui.paletteOpen) return;
    if (event.key === "Escape" && this.ui.focusMode) {
      event.preventDefault(); this.setFocusMode(false); return;
    }
    for (const command of this.commands) {
      if (!command.accelerator || !matchesAccelerator(event, command.accelerator)) continue;
      if (command.enabled && !command.enabled(this)) continue;
      event.preventDefault();
      void this.runCommand(command.id);
      return;
    }
  }
}

export function matchesAccelerator(event: KeyboardEvent, accelerator: string): boolean {
  return matchesKey({ key: event.key, code: event.code, meta: event.metaKey, control: event.ctrlKey, alt: event.altKey, shift: event.shiftKey, composing: event.isComposing },
    accelerator, navigator.platform.startsWith("Mac"));
}

export const app = new App();
