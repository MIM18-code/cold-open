// Folder sync between windows and disk. Each synced document has one FolderSync, shared by every window that has
// it open. Local changes from a window are batched for a moment and appended to this device's log, and passed
// straight to the document's other windows (the watcher only reads other devices' logs). A window can hold more than
// one subscription to a document for a moment (Revert while sync starts), so each start gets its own ID and only
// that ID can append or stop.
import { randomId } from "@screenplay/relay/protocol";
import type { WebContents } from "electron";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import * as Y from "yjs";

import { DEVICE_ID_SETTING, FOLDER_SYNC_SETTING, SYNC, type FolderStartResult } from "../../shared/channels/sync.ts";
import type { ServiceContext } from "../context.ts";
import { syncError } from "../file-errors.ts";
import { UnsafeFileError } from "../safe-fs.ts";
import { FolderSync, applyAll, hasSyncFolder, isUpdate, lacking, otherScript, syncFolderFor } from "./folder-sync.ts";

const FLUSH_DELAY = 250;
const RETRY_DELAY = 5000;
const FINAL_ATTEMPTS = 3;
const FINAL_RETRY_DELAY = 200;

interface Entry {
  path: string;
  /** On-disk identity (dev:ino) of the real sync directory, so case-only renames while open still match this entry. */
  folderId: string | null;
  sync: FolderSync;
  started: Promise<Uint8Array[]>;
  /** Subscription ID → the window that holds it and the path string that window knows it by. */
  subscribers: Map<string, { contents: WebContents; path: string }>;
  /** Everything the windows and the logs have given so far, for the next window that joins. */
  doc: Y.Doc;
  pending: Uint8Array[];
  /**
   * The records of an append that failed, kept as they were so the retry sends the same ones: FolderSync skips any
   * that reached the log before the failure, and on a full disk the retry then needs room only for the rest.
   */
  retry: Uint8Array[];
  timer: ReturnType<typeof setTimeout> | undefined;
  /** The last flush, which the next one waits for. */
  flushing: Promise<void>;
}

export function registerFolderSync(ctx: ServiceContext): void {
  const entries = new Map<string, Entry>();
  const watched = new WeakSet<WebContents>();
  // Documents whose last subscriber left and whose sync is still writing its final changes, by path. Quitting waits
  // for them, and so does starting the same document again (two writers must never share one log file).
  const stopping = new Map<string, { done: Promise<void>; folderId: string | null }>();

  const deviceId = (): string => {
    let id = ctx.settings.get<string>(DEVICE_ID_SETTING);
    if (!id) ctx.settings.set(DEVICE_ID_SETTING, (id = randomId()));
    return id;
  };
  const choices = (): Record<string, boolean> => ctx.settings.get<Record<string, boolean>>(FOLDER_SYNC_SETTING) ?? {};
  const canonical = (path: string): string => {
    const full = resolve(path);
    let folder: string;
    try {
      folder = realpathSync.native(dirname(full));
    } catch {
      return full;
    }
    const base = basename(full);
    const located = join(folder, base);
    try {
      const info = lstatSync(located);
      // Resolve on-disk filename casing (e.g. Draft.screenplay vs draft.screenplay on APFS) without following a
      // symlinked script file, because syncFolderFor() places the sidecar folder next to the link itself.
      if (!info.isSymbolicLink()) return realpathSync.native(located);
      const match = readdirSync(folder).find((name) => {
        if (name.toLowerCase() !== base.toLowerCase()) return false;
        try { const entry = lstatSync(join(folder, name)); return entry.dev === info.dev && entry.ino === info.ino; }
        catch { return false; }
      });
      return match ? join(folder, match) : located;
    } catch {
      const syncDir = syncFolderFor(located);
      try {
        if (!lstatSync(syncDir).isSymbolicLink()) {
          const realSync = realpathSync.native(syncDir);
          const suffix = ".screenplay-sync";
          if (realSync.endsWith(suffix)) return join(dirname(realSync), `${basename(realSync, suffix)}${extname(located).toLowerCase()}`);
        }
      } catch {
        // Neither file nor sync folder exists yet.
      }
      return located;
    }
  };
  const syncFolderId = (docPath: string): string | null => {
    try {
      const info = lstatSync(syncFolderFor(docPath));
      return info.isDirectory() && !info.isSymbolicLink() ? `${info.dev}:${info.ino}` : null;
    } catch {
      return null;
    }
  };
  const checkPath = (path: unknown): string => {
    if (typeof path !== "string" || !ctx.isAllowedPath(path)) throw new Error("That document was not opened through the app.");
    return canonical(path);
  };
  const sendSubscribers = (entry: Entry, channel: string, exclude: WebContents | null, ...args: unknown[]) => {
    const sent = new Map<WebContents, Set<string>>();
    for (const { contents, path } of entry.subscribers.values()) {
      if (contents === exclude || contents.isDestroyed()) continue;
      let paths = sent.get(contents);
      if (!paths) sent.set(contents, (paths = new Set()));
      if (paths.has(path)) continue;
      paths.add(path);
      contents.send(channel, path, ...args);
    }
  };
  const sendAll = (entry: Entry, channel: string, ...args: unknown[]) => sendSubscribers(entry, channel, null, ...args);
  const findEntry = (path: unknown, subscription: string): Entry | undefined => {
    if (typeof path === "string") {
      const direct = entries.get(canonical(path)) ?? entries.get(resolve(path));
      if (direct?.subscribers.has(subscription)) return direct;
    }
    for (const entry of entries.values()) if (entry.subscribers.has(subscription)) return entry;
    return undefined;
  };

  /** Take a change from a window: into the next batch, and to the document's other windows. */
  const take = (entry: Entry, from: WebContents, update: Uint8Array): void => {
    applyAll(entry.doc, [update]);
    entry.pending.push(update);
    // FolderSync reports append failures through onError; flush reports skipped changes directly.
    entry.timer ??= setTimeout(() => void flush(entry).catch(() => undefined), FLUSH_DELAY);
    sendSubscribers(entry, SYNC.folderUpdates, from, [update]);
  };

  /** Write the batched changes, and wait for writes already queued (a timer's flush still under way). */
  const flush = (entry: Entry): Promise<void> => {
    clearTimeout(entry.timer);
    entry.timer = undefined;
    // One flush at a time, so changes kept from a failed append go out ahead of later ones.
    const run = entry.flushing.catch(() => undefined).then(async () => {
      const kept = entry.retry.splice(0);
      const updates = entry.pending.splice(0);
      if (!kept.length && !updates.length) return entry.sync.append([]);
      let records = updates;
      if (updates.length > 1) {
        try {
          records = [Y.mergeUpdates(updates)];
        } catch {
          // Written apart, below.
        }
      }
      if (records === updates) {
        // One update on its own, or a batch that will not merge. One bad update (only a compromised page sends one)
        // must not reach the log, where every other Mac would warn about it, or cost the good ones beside it. Drop
        // what is not an update and write the rest as records of their own: readers apply records one at a time, so
        // one that decodes but still will not merge costs only itself. Nothing is kept to retry, so this never repeats.
        records = updates.filter(isUpdate);
        const dropped = updates.length - records.length;
        if (dropped) {
          sendAll(entry, SYNC.folderError, `Folder sync skipped ${dropped === 1 ? "a change from this window that is not a script change" : `${dropped} changes from this window that are not script changes`}. `
            + "The other changes still sync.");
        }
      }
      records = [...kept, ...records];
      try {
        await entry.sync.append(records);
      } catch (error) {
        // A broken sync folder (replaced by a link or non-directory) never recovers until sync restarts.
        if (error instanceof UnsafeFileError) throw error;
        // Keep the records for the next flush, and try again. FolderSync repairs the log first if the failed append
        // left part of a record behind, so the retry is readable.
        entry.retry = records;
        if (entries.get(entry.path) === entry) entry.timer ??= setTimeout(() => void flush(entry).catch(() => undefined), RETRY_DELAY);
        throw error;
      }
    });
    entry.flushing = run;
    return run;
  };

  /**
   * A flush that nothing will retry later (the last window closed, or the app is quitting): try a few times, briefly,
   * so closing and quitting never hang on a disk that stays full. If every try fails the batch is not in the folder
   * log; the document still has it, and the next start writes what the log lacks.
   */
  const finalFlush = async (entry: Entry): Promise<void> => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await flush(entry);
      } catch (error) {
        if (error instanceof UnsafeFileError || attempt >= FINAL_ATTEMPTS) throw error;
        await new Promise((resolve) => setTimeout(resolve, FINAL_RETRY_DELAY));
      }
    }
  };

  const finish = (entry: Entry): Promise<void> => {
    entries.delete(entry.path);
    const done = (async () => {
      await finalFlush(entry).catch(() => undefined);
      await entry.sync.stop();
    })();
    const record = { done, folderId: entry.folderId ?? syncFolderId(entry.path) };
    stopping.set(entry.path, record);
    void done.finally(() => stopping.get(entry.path) === record && stopping.delete(entry.path));
    return done;
  };
  const waitForStop = async (key: string): Promise<void> => {
    for (;;) {
      const folderId = syncFolderId(key);
      const pending = stopping.get(key) ?? (folderId ? [...stopping.values()].find((s) => s.folderId === folderId) : undefined);
      if (!pending) return;
      await pending.done;
    }
  };
  const entryFor = (key: string): Entry | undefined => {
    const direct = entries.get(key);
    if (direct) return direct;
    const folderId = syncFolderId(key);
    if (!folderId) return undefined;
    // Same folder on disk, reached by a spelling that differs only in case: reuse it. A folder moved somewhere else
    // also keeps its inode, but the running FolderSync still writes to the old path, so that is a new start.
    const folder = syncFolderFor(key).toLowerCase();
    for (const entry of entries.values()) {
      const existing = entry.folderId ?? (entry.folderId = syncFolderId(entry.path));
      if (existing === folderId && entry.sync.folder.toLowerCase() === folder) return entry;
    }
    return undefined;
  };

  const unsubscribe = (path: string, matches: (id: string, contents: WebContents) => boolean): Promise<void> => {
    const entry = entries.get(path);
    if (!entry) return Promise.resolve();
    for (const [id, sub] of [...entry.subscribers]) if (matches(id, sub.contents)) entry.subscribers.delete(id);
    return entry.subscribers.size ? Promise.resolve() : finish(entry);
  };

  ctx.handle(SYNC.folderEnabled, (_event, path: string) => {
    if (typeof path !== "string" || !ctx.isAllowedPath(path)) return false;
    const key = canonical(path);
    const all = choices();
    const choice = all[key] ?? all[path];
    // Only a real folder turns sync on by itself: a link in its place (put there through a shared folder) does not.
    return choice ?? hasSyncFolder(key);
  });

  ctx.handle(SYNC.folderSet, (_event, path: string, on: boolean) => {
    const key = checkPath(path);
    ctx.settings.set(FOLDER_SYNC_SETTING, { ...choices(), [key]: !!on });
  });

  ctx.handle(SYNC.folderStart, async (event, path: string, state: Uint8Array): Promise<FolderStartResult> => {
    const key = checkPath(path);
    if (!(state instanceof Uint8Array)) throw new Error("Folder sync needs the document's state.");
    const contents = event.sender;
    if (!watched.has(contents)) {
      watched.add(contents);
      contents.once("destroyed", () => {
        for (const entry of [...entries.values()]) void unsubscribe(entry.path, (_id, holder) => holder === contents);
      });
    }
    const subscription = randomId();
    await waitForStop(key);
    if (contents.isDestroyed()) throw new Error("The window closed.");
    let entry = entryFor(key);
    if (entry) {
      entry.subscribers.set(subscription, { contents, path });
      try {
        await entry.started;
        await entry.sync.checkFolder();
        if (!entry.subscribers.has(subscription)) throw new Error("The window closed.");
        if (!entry.sync.isOurs([state])) throw otherScript(entry.sync.folder);
        // What the window typed before it joined is in no log yet, and all it types later builds on it.
        const missing = lacking(Y.encodeStateAsUpdate(entry.doc), state);
        if (missing) take(entry, contents, missing);
        return { folder: entry.sync.folder, deviceId: entry.sync.deviceId, subscription, updates: [Y.encodeStateAsUpdate(entry.doc)] };
      } catch (error) {
        // The window never gets this subscription, so it can never stop it: drop it here.
        void unsubscribe(entry.path, (id) => id === subscription);
        throw syncError(error);
      }
    }
    const doc = new Y.Doc();
    const sync: FolderSync = new FolderSync({
      folder: syncFolderFor(key),
      deviceId: deviceId(),
      onDeviceId: (id) => ctx.settings.set(DEVICE_ID_SETTING, id),
      onUpdates: (updates) => {
        applyAll(doc, updates);
        sendAll(created, SYNC.folderUpdates, updates);
      },
      onError: (error) => {
        const plain = syncError(error);
        if (created) sendAll(created, SYNC.folderError, plain instanceof Error ? plain.message : String(plain));
      },
    });
    const started = sync.start(state).then((updates) => (applyAll(doc, [state, ...updates]), updates));
    const created: Entry = { path: key, folderId: syncFolderId(key), sync, started, doc, subscribers: new Map([[subscription, { contents, path }]]), pending: [], retry: [], timer: undefined, flushing: Promise.resolve() };
    entries.set(key, created);
    try {
      const updates = await created.started;
      created.folderId ??= syncFolderId(key);
      return { folder: sync.folder, deviceId: sync.deviceId, subscription, updates };
    } catch (error) {
      if (entries.get(key) === created) entries.delete(key);
      await sync.stop();
      throw syncError(error);
    }
  });

  ctx.handle(SYNC.folderAppend, (event, path: string, subscription: string, update: Uint8Array) => {
    const entry = findEntry(path, subscription);
    if (!entry || entry.subscribers.get(subscription)?.contents !== event.sender || !(update instanceof Uint8Array)) return;
    take(entry, event.sender, update);
  });

  ctx.handle(SYNC.folderStop, (event, path: string, subscription: string) => {
    const entry = findEntry(path, subscription);
    return entry ? unsubscribe(entry.path, (id, contents) => id === subscription && contents === event.sender) : Promise.resolve();
  });

  // Only flush: the writer may still cancel the quit at a "Save changes?" prompt, and sync must keep working then.
  // Closing windows stops each document's sync as usual; quitting waits for those still writing their last changes.
  ctx.onQuit(async () => {
    await Promise.all([...[...entries.values()].map((entry) => finalFlush(entry).catch(() => undefined)), ...[...stopping.values()].map((s) => s.done)]);
  });
}
