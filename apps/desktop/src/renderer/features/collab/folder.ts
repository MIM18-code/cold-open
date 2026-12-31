// The renderer side of folder sync: start it for a saved .screenplay document when the writer turned it on (or a
// sync folder already sits next to the file), send local changes to the main process, and apply other devices'
// changes with their own origin so undo skips them.
import { passOn, watchMissing } from "@screenplay/relay/waiting";
import * as Y from "yjs";

import { SYNC, type FolderStartResult } from "../../../shared/channels/sync.ts";
import type { App } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { desktop, isDesktop } from "../../core/platform.ts";
import type { DocumentSession } from "../../core/session.ts";

export const FOLDER_ORIGIN = Symbol("folder-sync");

/** Each device's changes are in a file of their own, and iCloud Drive or Dropbox can bring one well after another. */
const MISSING_TIMEOUT_MS = 60_000;
const MISSING = "Some changes from another Mac haven’t arrived, so this script is incomplete. Check that iCloud Drive or Dropbox has finished syncing on every Mac.";

export interface FolderState {
  active: boolean;
  /** The sidecar folder, while active. */
  folder: string | null;
  error: string | null;
}

export class FolderSyncClient {
  state: FolderState = { active: false, folder: null, error: null };
  private readonly app: App;
  private readonly onChange: () => void;
  private session: DocumentSession | null = null;
  private path: string | null = null;
  /** The main process's ID for the running sync; appends and the stop name it. */
  private subscription: string | null = null;
  /** Bumped by stop(). A start begun in an earlier generation is stale: it ends its own subscription and nothing else. */
  private generation = 0;
  /** What other devices and windows send while a start is under way: its reply may be older. */
  private readonly starting = new Set<{ path: string; updates: Uint8Array[] }>();
  private stopSession: (() => void)[] = [];
  private watching: { session: DocumentSession; off: () => void; checked: string | null } | null = null;

  constructor(app: App, onChange: () => void) {
    this.app = app;
    this.onChange = onChange;
    if (!isDesktop) return;
    desktop.on(SYNC.folderUpdates, (path, updates) => {
      if (!Array.isArray(updates) || !updates.length) return;
      for (const start of this.starting) if (start.path === path) start.updates.push(...updates as Uint8Array[]);
      if (this.session && path === this.path) this.apply(this.session, updates as Uint8Array[]);
    });
    desktop.on(SYNC.folderError, (path, message) => {
      if (path !== this.path) return;
      this.set({ error: String(message) });
    });
  }

  /** Folder sync needs a document saved in the app's own format: only it keeps the shared Yjs history. */
  eligible(session: DocumentSession): boolean {
    return isDesktop && !!session.path && session.format === "screenplay";
  }

  /** Follow the window's document: stop for the old one, and start for the new one when it is set to sync. */
  watch(session: DocumentSession): void {
    this.watching?.off();
    void this.stop();
    const watching = { session, off: () => undefined as void, checked: null as string | null };
    // Save As gives an untitled script a path, or moves it; check again whenever the path changes.
    const check = () => {
      if (watching.checked === session.path) return;
      watching.checked = session.path;
      if (this.path && this.path !== session.path) void this.stop();
      void this.autoStart(session);
    };
    watching.off = session.onState(check);
    this.watching = watching;
    check();
  }

  async toggle(session: DocumentSession): Promise<void> {
    if (this.state.active) {
      const path = this.path!;
      await this.stop();
      await desktop.invoke(SYNC.folderSet, path, false);
      this.app.toast("Folder sync is off for this script.", "info", "folder-sync");
      return;
    }
    if (!this.eligible(session)) throw new Error("Save the script as a Cold Open file first. Folder sync works only with Cold Open files.");
    await desktop.invoke(SYNC.folderSet, session.path, true);
    await this.start(session);
    this.app.toast(`Syncing through ${this.state.folder?.split("/").pop() ?? "the sync folder"}. Keep it in iCloud Drive or Dropbox next to the script.`, "success", "folder-sync");
  }

  /** Re-send the complete local state; later incremental updates alone cannot repair a missing append. */
  async retry(session: DocumentSession): Promise<void> {
    if (!this.eligible(session) || session !== this.app.session) return;
    await this.stop();
    // It was on, also when its folder is gone.
    if (session === this.app.session) await this.autoStart(session, true);
  }

  async stop(): Promise<void> {
    const path = this.path;
    const subscription = this.subscription;
    this.generation++;
    for (const off of this.stopSession.splice(0)) off();
    this.session = null;
    this.path = null;
    this.subscription = null;
    // Before the await: a start for the next document may finish first, and must not be shown as off.
    this.set({ active: false, folder: null, error: null });
    if (path && subscription) await desktop.invoke(SYNC.folderStop, path, subscription).catch(() => undefined);
  }

  private async autoStart(session: DocumentSession, isOn = false): Promise<void> {
    if (!this.eligible(session) || this.path === session.path) return;
    const generation = this.generation;
    try {
      if (isOn || await desktop.invoke<boolean>(SYNC.folderEnabled, session.path)) await this.start(session, generation);
    } catch (error) {
      if (generation === this.generation) this.set({ error: errorMessage(error) });
    }
  }

  private async start(session: DocumentSession, generation = this.generation): Promise<void> {
    const path = session.path!;
    if (generation !== this.generation || this.path === path) return;
    if (this.path) {
      await this.stop();
      generation = this.generation;
    }
    // Changes made while the main process starts must reach the log too: every later change from this window
    // builds on them, and the other devices would hold all of it back until they arrived.
    const early: Uint8Array[] = [], state = session.doc.encodeState();
    let send = (update: Uint8Array) => void early.push(update);
    const stopPassingOn = passOn(session.doc.ydoc, (update) => send(update), (origin) => origin === FOLDER_ORIGIN);
    const starting = { path, updates: [] as Uint8Array[] };
    this.starting.add(starting);
    let result: FolderStartResult;
    try {
      result = await desktop.invoke<FolderStartResult>(SYNC.folderStart, path, state);
    } catch (error) {
      stopPassingOn();
      throw error;
    } finally {
      this.starting.delete(starting);
    }
    // Revert or Open replaced the document meanwhile (perhaps with one at the same path, which the main process
    // tells apart only by subscription), or another start got there first: end this start's subscription alone.
    if (generation !== this.generation || this.app.session !== session || session.path !== path || this.path) {
      stopPassingOn();
      await desktop.invoke(SYNC.folderStop, path, result.subscription).catch(() => undefined);
      return;
    }
    const subscription = result.subscription;
    this.session = session;
    this.path = path;
    this.subscription = subscription;
    send = (update) => void desktop.invoke(SYNC.folderAppend, path, subscription, update).catch((error) => {
      // A late failure belongs to its old subscription, not a newly opened script.
      if (this.session !== session || this.subscription !== subscription) return;
      const message = `Folder sync couldn't save an edit: ${errorMessage(error)}. Save this draft and click Retry folder sync.`;
      if (!this.state.error) this.app.toast(message, "error");
      this.set({ error: message });
    });
    this.stopSession.push(stopPassingOn);
    if (early.length) send(Y.mergeUpdates(early));
    this.set({ active: true, folder: result.folder, error: null });
    this.apply(session, [...result.updates, ...starting.updates]);
    this.stopSession.push(watchMissing(session.doc.ydoc, MISSING_TIMEOUT_MS, (isMissing) => {
      if (this.session !== session) return;
      if (isMissing && !this.state.error) {
        this.app.toast(MISSING, "error", "folder-sync");
        this.set({ error: MISSING });
      } else if (!isMissing && this.state.error === MISSING) this.set({ error: null });
    }));
  }

  /**
   * Apply other devices' changes one at a time, in one transaction. The main process drops records that are not
   * Yjs updates, but anyone who can write the sync folder can still craft one that decodes and then fails to
   * apply. Merging the batch first, or applying it as one update, would lose the good changes beside it, and the
   * main process has already moved past them in the logs, so they would never arrive again.
   */
  private apply(session: DocumentSession, updates: Uint8Array[]): void {
    let skipped = 0;
    Y.transact(session.doc.ydoc, () => {
      for (const update of updates) {
        try {
          session.doc.applyUpdate(update, FOLDER_ORIGIN);
        } catch {
          skipped++;
        }
      }
    }, FOLDER_ORIGIN, false);
    if (skipped) this.set({ error: `Folder sync skipped ${skipped === 1 ? "a change" : `${skipped} changes`} it could not read. The other changes arrived.` });
  }

  private set(change: Partial<FolderState>): void {
    this.state = { ...this.state, ...change };
    this.onChange();
  }
}
