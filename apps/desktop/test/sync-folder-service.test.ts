// The folder sync service in the main process, with a stand-in for Electron: a quit that the writer cancels at a
// "Save changes?" prompt must leave folder sync running, a real quit must wait for every write, and a stale startup
// must not end a newer one.
import assert from "node:assert/strict";
import { appendFileSync, lstatSync, mkdirSync, realpathSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import * as Y from "yjs";

import { SYNC } from "../src/shared/channels/sync.ts";
import type { Handler, ServiceContext } from "../src/main/context.ts";
import { encodeRecords, parseLog } from "../src/main/sync/folder-log.ts";
import { registerFolderSync } from "../src/main/sync/folder-service.ts";
import { FolderSync } from "../src/main/sync/folder-sync.ts";

const temp = mkdtempSync(join(tmpdir(), "screenplay-sync-service-"));
// Closing every fake window stops its watchers, so a failing test does not keep the process alive.
const windows: (() => void)[] = [];
after(() => {
  for (const destroy of windows) destroy();
  rmSync(temp, { recursive: true, force: true });
});

function fakeContext() {
  const handlers = new Map<string, Handler>();
  const quitTasks: (() => unknown)[] = [];
  const values: Record<string, unknown> = {};
  const ctx = {
    handle: (channel: string, handler: Handler) => void handlers.set(channel, handler),
    settings: { get: (key: string) => values[key], set: (key: string, value: unknown) => void (values[key] = value) },
    isAllowedPath: () => true,
    onQuit: (task: () => unknown) => void quitTasks.push(task),
  } as unknown as ServiceContext;
  const destroyed: (() => void)[] = [];
  const errors: string[] = [];
  const makeSender = (id: number) => {
    const received: { channel: string; path: string; payload: unknown }[] = [];
    const sender = {
      id,
      isDestroyed: () => false,
      send: (channel: string, path: string, message?: unknown) => {
        received.push({ channel, path, payload: message });
        if (channel === SYNC.folderError) errors.push(String(message));
      },
      once: (_event: string, listener: () => void) => void destroyed.push(listener),
    };
    return { sender, received, call: (channel: string, ...args: unknown[]) => handlers.get(channel)!({ sender } as never, ...args) };
  };
  const first = makeSender(1);
  const call = first.call;
  windows.push(() => destroyed.forEach((listener) => listener()));
  return { ctx, call, makeSender, errors, quit: () => Promise.all(quitTasks.map((task) => task())), destroyWindow: () => destroyed.forEach((listener) => listener()) };
}

function readLog(ctx: ServiceContext, docPath: string): string {
  const bytes = readFileSync(join(docPath.replace(/\.screenplay$/, ".screenplay-sync"), `${ctx.settings.get("sync.deviceId")}.ylog`));
  const rebuilt = new Y.Doc();
  for (const record of parseLog(new Uint8Array(bytes)).records) Y.applyUpdate(rebuilt, record);
  return rebuilt.getText("body").toString();
}

function typing(text: string) {
  const doc = new Y.Doc();
  const updates: Uint8Array[] = [];
  doc.on("update", (update: Uint8Array) => updates.push(update));
  doc.getText("body").insert(0, text);
  return { doc, state: Y.encodeStateAsUpdate(doc), type: (at: number, more: string) => (doc.getText("body").insert(at, more), updates.at(-1)!) };
}

test("a cancelled quit flushes the log and keeps folder sync running", async () => {
  const { ctx, call, quit } = fakeContext();
  registerFolderSync(ctx);
  const path = join(temp, "Draft.screenplay");
  const doc = new Y.Doc();
  const updates: Uint8Array[] = [];
  doc.on("update", (update: Uint8Array) => updates.push(update));
  doc.getText("body").insert(0, "Before quit.");
  const { subscription } = await call(SYNC.folderStart, path, Y.encodeStateAsUpdate(doc)) as { subscription: string };
  updates.length = 0;

  doc.getText("body").insert(12, " Typed just before Cmd+Q.");
  await call(SYNC.folderAppend, path, subscription, updates.pop()!);
  await quit();
  const log = () => {
    const name = readFileSync(join(temp, "Draft.screenplay-sync", `${ctx.settings.get("sync.deviceId")}.ylog`));
    const rebuilt = new Y.Doc();
    for (const record of parseLog(new Uint8Array(name)).records) Y.applyUpdate(rebuilt, record);
    return rebuilt.getText("body").toString();
  };
  assert.equal(log(), "Before quit. Typed just before Cmd+Q.");

  // The writer pressed Cancel at the prompt and keeps writing.
  doc.getText("body").insert(0, "Still synced. ");
  await call(SYNC.folderAppend, path, subscription, updates.pop()!);
  await quit();
  assert.equal(log(), "Still synced. Before quit. Typed just before Cmd+Q.");
  await call(SYNC.folderStop, path, subscription);
});

test("quitting right after the last window closes still writes its final change", async () => {
  const { ctx, call, quit, destroyWindow } = fakeContext();
  registerFolderSync(ctx);
  const path = join(temp, "Closing.screenplay");
  const script = typing("Before close.");
  const { subscription } = await call(SYNC.folderStart, path, script.state) as { subscription: string };
  await call(SYNC.folderAppend, path, subscription, script.type(13, " Typed just before Cmd+Q."));
  // The window goes away (its sync stops in the background) and the app quits at once.
  destroyWindow();
  await quit();
  assert.equal(readLog(ctx, path), "Before close. Typed just before Cmd+Q.");
});

test("quitting waits for a write the flush timer already started", async (t) => {
  const { ctx, call, quit } = fakeContext();
  registerFolderSync(ctx);
  const path = join(temp, "Timer.screenplay");
  const script = typing("Start.");
  const { subscription } = await call(SYNC.folderStart, path, script.state) as { subscription: string };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await call(SYNC.folderAppend, path, subscription, script.type(6, " Queued."));
  // The batch timer fires and its append is under way when the quit comes.
  t.mock.timers.tick(300);
  t.mock.timers.reset();
  await quit();
  assert.equal(readLog(ctx, path), "Start. Queued.");
  await call(SYNC.folderStop, path, subscription);
});

test("an old startup stopping does not end a newer one for the same document in the same window", async () => {
  const { ctx, call } = fakeContext();
  registerFolderSync(ctx);
  const path = join(temp, "Revert.screenplay");
  const script = typing("Original.");
  // Revert: the window starts sync for the reverted document while the first startup is still finishing.
  const first = call(SYNC.folderStart, path, script.state) as Promise<{ subscription: string }>;
  const second = call(SYNC.folderStart, path, script.state) as Promise<{ subscription: string }>;
  const [old, current] = await Promise.all([first, second]);
  assert.notEqual(old.subscription, current.subscription);
  await call(SYNC.folderStop, path, old.subscription);
  await call(SYNC.folderAppend, path, current.subscription, script.type(9, " After revert."));
  // A stale startup cannot write either.
  await call(SYNC.folderAppend, path, old.subscription, script.type(0, "STALE "));
  await call(SYNC.folderStop, path, current.subscription);
  const text = readLog(ctx, path);
  assert.ok(text.includes("After revert."), text);
});

test("edits from an append that failed are kept and written, in order, on the next try", async (t) => {
  const { ctx, call, quit } = fakeContext();
  registerFolderSync(ctx);
  const path = join(temp, "Full disk.screenplay");
  const script = typing("Start.");
  const { subscription } = await call(SYNC.folderStart, path, script.state) as { subscription: string };
  // The disk refuses every try of the first quit's flush, then has room.
  const append = FolderSync.prototype.append;
  const written: number[] = [];
  let failures = 3;
  t.mock.method(FolderSync.prototype, "append", function (this: FolderSync, updates: Uint8Array[]) {
    if (updates.length && failures-- > 0) return Promise.reject(new Error("ENOSPC"));
    if (updates.length) written.push(updates.length);
    return append.call(this, updates);
  });
  await call(SYNC.folderAppend, path, subscription, script.type(6, " Kept."));
  await quit();
  await call(SYNC.folderAppend, path, subscription, script.type(12, " Then more."));
  await quit();
  assert.equal(readLog(ctx, path), "Start. Kept. Then more.");
  // One write of two records: the kept one exactly as it was first sent, so FolderSync can tell whether it already
  // reached the log, then the new one.
  assert.deepEqual(written, [2], "the kept edit and the new one go out together, once");
  await call(SYNC.folderStop, path, subscription);
});

test("the last window closing retries its final write a few times, and quit does too", async (t) => {
  const append = FolderSync.prototype.append;
  let failures = 0;
  t.mock.method(FolderSync.prototype, "append", function (this: FolderSync, updates: Uint8Array[]) {
    if (updates.length && failures-- > 0) return Promise.reject(new Error("EIO"));
    return append.call(this, updates);
  });
  // Closing: the entry is gone before its final flush, so only that flush can write the edit.
  const closing = fakeContext();
  registerFolderSync(closing.ctx);
  const closed = join(temp, "Closed.screenplay");
  const first = typing("Start.");
  const one = await closing.call(SYNC.folderStart, closed, first.state) as { subscription: string };
  await closing.call(SYNC.folderAppend, closed, one.subscription, first.type(6, " Last edit."));
  failures = 1;
  closing.destroyWindow();
  await closing.quit();
  assert.equal(readLog(closing.ctx, closed), "Start. Last edit.");
  // Quitting with the window still open.
  const open = fakeContext();
  registerFolderSync(open.ctx);
  const kept = join(temp, "Quit.screenplay");
  const second = typing("Start.");
  const two = await open.call(SYNC.folderStart, kept, second.state) as { subscription: string };
  await open.call(SYNC.folderAppend, kept, two.subscription, second.type(6, " At quit."));
  failures = 1;
  await open.quit();
  assert.equal(readLog(open.ctx, kept), "Start. At quit.");
  await open.call(SYNC.folderStop, kept, two.subscription);
});

test("one change that is not a Yjs update is dropped and reported, and the good changes in its batch are still written", async (t) => {
  const { ctx, call, errors, quit } = fakeContext();
  registerFolderSync(ctx);
  const path = join(temp, "Malformed.screenplay");
  const script = typing("Start.");
  const { subscription } = await call(SYNC.folderStart, path, script.state) as { subscription: string };
  const written: number[] = [];
  const append = FolderSync.prototype.append;
  t.mock.method(FolderSync.prototype, "append", function (this: FolderSync, updates: Uint8Array[]) {
    if (updates.length) written.push(updates.length);
    return append.call(this, updates);
  });
  // A compromised page sends bytes that are not an update between two real edits, in the same batch.
  await call(SYNC.folderAppend, path, subscription, script.type(6, " Before."));
  await call(SYNC.folderAppend, path, subscription, new Uint8Array([1, 2, 3]));
  await call(SYNC.folderAppend, path, subscription, script.type(14, " After."));
  // Flushed with the window still open, so it hears about the skipped change.
  await quit();
  await call(SYNC.folderStop, path, subscription);
  assert.equal(readLog(ctx, path), "Start. Before. After.");
  const log = readFileSync(join(temp, "Malformed.screenplay-sync", `${ctx.settings.get("sync.deviceId")}.ylog`));
  for (const record of parseLog(new Uint8Array(log)).records) assert.doesNotThrow(() => Y.decodeUpdate(record));
  assert.deepEqual(written, [2], "written once, with nothing left over to retry");
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /not a script change/);
});

test("a change that is not a Yjs update is dropped and reported when it is the only one in its batch", async () => {
  const { ctx, call, errors, quit } = fakeContext();
  registerFolderSync(ctx);
  const path = join(temp, "Lone.screenplay");
  const script = typing("Start.");
  const { subscription } = await call(SYNC.folderStart, path, script.state) as { subscription: string };
  await call(SYNC.folderAppend, path, subscription, new Uint8Array([1, 2, 3]));
  await quit();
  await call(SYNC.folderStop, path, subscription);
  assert.equal(readLog(ctx, path), "Start.");
  const log = readFileSync(join(temp, "Lone.screenplay-sync", `${ctx.settings.get("sync.deviceId")}.ylog`));
  for (const record of parseLog(new Uint8Array(log)).records) assert.doesNotThrow(() => Y.decodeUpdate(record));
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /not a script change/);
});

test("a sync folder replaced by a link reports one error and does not spin a retry loop", async (t) => {
  const { ctx, call, errors } = fakeContext();
  registerFolderSync(ctx);
  const path = join(temp, "Broken.screenplay");
  const script = typing("Start.");
  const { subscription } = await call(SYNC.folderStart, path, script.state) as { subscription: string };
  const folder = path.replace(/\.screenplay$/, ".screenplay-sync");
  rmSync(folder, { recursive: true, force: true });
  symlinkSync(join(temp, "missing-target"), folder);

  t.mock.timers.enable({ apis: ["setTimeout"] });
  await call(SYNC.folderAppend, path, subscription, script.type(6, " Edit."));
  t.mock.timers.tick(300);
  // Let the async flush settle, then advance past several 5-second retry intervals.
  t.mock.timers.reset();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(errors.length, 1);

  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.timers.tick(20_000);
  t.mock.timers.reset();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(errors.length, 1);
  await call(SYNC.folderStop, path, subscription);
});

test("a second window whose start fails does not keep the old sync alive after the first window stops", async () => {
  const { ctx, makeSender } = fakeContext();
  registerFolderSync(ctx);
  const path = join(temp, "FailedJoin.screenplay");
  const folder = path.replace(/\.screenplay$/, ".screenplay-sync");
  const script = typing("Start.");
  const a = makeSender(1);
  const b = makeSender(2);
  const c = makeSender(3);
  const { subscription } = await a.call(SYNC.folderStart, path, script.state) as { subscription: string };
  rmSync(folder, { recursive: true, force: true });
  symlinkSync(join(temp, "missing-target"), folder);
  await assert.rejects(b.call(SYNC.folderStart, path, script.state) as Promise<unknown>);
  await a.call(SYNC.folderStop, path, subscription);

  rmSync(folder, { force: true });
  mkdirSync(folder);
  const r = await c.call(SYNC.folderStart, path, script.state) as { subscription: string };
  await c.call(SYNC.folderStop, path, r.subscription);
});

test("two spellings of the same file share one FolderSync instance and forward updates to each window's own path", async (t) => {
  const { ctx, makeSender } = fakeContext();
  registerFolderSync(ctx);
  const realDir = join(temp, "canonical-dir");
  mkdirSync(realDir, { recursive: true });
  const linkDir = join(temp, "alias-dir");
  symlinkSync(realDir, linkDir);

  const canonicalPath = join(realDir, "Same.screenplay");
  const aliasPath = join(linkDir, ".", "sub", "..", "Same.screenplay");

  let starts = 0;
  const realStart = FolderSync.prototype.start;
  t.mock.method(FolderSync.prototype, "start", function (this: FolderSync, state: Uint8Array) {
    starts++;
    return realStart.call(this, state);
  });

  const w1 = makeSender(1);
  const w2 = makeSender(2);
  await w1.call(SYNC.folderSet, aliasPath, true);
  assert.equal(await w2.call(SYNC.folderEnabled, canonicalPath), true);

  const script = typing("Start.");
  const r1 = await w1.call(SYNC.folderStart, aliasPath, script.state) as { subscription: string };
  const r2 = await w2.call(SYNC.folderStart, canonicalPath, script.state) as { subscription: string };
  assert.equal(starts, 1, "both windows must share one FolderSync instance");

  const edit = script.type(6, " Hello.");
  await w1.call(SYNC.folderAppend, aliasPath, r1.subscription, edit);
  const delivered = w2.received.filter((m) => m.channel === SYNC.folderUpdates);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0]!.path, canonicalPath);

  await w1.call(SYNC.folderStop, aliasPath, r1.subscription);
  await w2.call(SYNC.folderStop, canonicalPath, r2.subscription);
});

test("filename case aliases on a case-insensitive disk share one FolderSync instance", async (t) => {
  const caseDir = join(temp, "case-alias");
  mkdirSync(caseDir, { recursive: true });
  const upperPath = join(caseDir, "Draft.screenplay");
  const lowerPath = join(caseDir, "draft.screenplay");
  writeFileSync(upperPath, "placeholder");
  try {
    lstatSync(lowerPath);
  } catch {
    t.skip("this disk is case-sensitive");
    return;
  }

  const { ctx, makeSender } = fakeContext();
  registerFolderSync(ctx);
  let starts = 0;
  const realStart = FolderSync.prototype.start;
  t.mock.method(FolderSync.prototype, "start", function (this: FolderSync, state: Uint8Array) {
    starts++;
    return realStart.call(this, state);
  });

  const w1 = makeSender(1);
  const w2 = makeSender(2);
  await w1.call(SYNC.folderSet, upperPath, true);
  assert.equal(await w2.call(SYNC.folderEnabled, lowerPath), true);

  const script = typing("Start.");
  const r1 = await w1.call(SYNC.folderStart, upperPath, script.state) as { subscription: string };
  const r2 = await w2.call(SYNC.folderStart, lowerPath, script.state) as { subscription: string };
  assert.equal(starts, 1, "case aliases must share one FolderSync instance");

  const edit = script.type(6, " Case.");
  await w1.call(SYNC.folderAppend, upperPath, r1.subscription, edit);
  const delivered = w2.received.filter((m) => m.channel === SYNC.folderUpdates);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0]!.path, lowerPath);

  await w1.call(SYNC.folderStop, upperPath, r1.subscription);
  await w2.call(SYNC.folderStop, lowerPath, r2.subscription);
});

test("a project folder moved while its script is open gets its own FolderSync at the new place", async (t) => {
  const before = join(temp, "moved-before");
  const after = join(temp, "moved-after");
  mkdirSync(before, { recursive: true });
  const oldPath = join(before, "Draft.screenplay");
  writeFileSync(oldPath, "placeholder");
  const { ctx, makeSender } = fakeContext();
  registerFolderSync(ctx);
  const folders: string[] = [];
  const realStart = FolderSync.prototype.start;
  t.mock.method(FolderSync.prototype, "start", function (this: FolderSync, state: Uint8Array) {
    folders.push(this.folder);
    return realStart.call(this, state);
  });
  const w1 = makeSender(1);
  const w2 = makeSender(2);
  const script = typing("Start.");
  const r1 = await w1.call(SYNC.folderStart, oldPath, script.state) as { subscription: string };
  renameSync(before, after);
  const newPath = join(after, "Draft.screenplay");
  const r2 = await w2.call(SYNC.folderStart, newPath, script.state) as { subscription: string; folder: string };
  assert.equal(folders.length, 2, "a moved folder must not reuse the FolderSync still writing to the old path");
  assert.ok(r2.folder.startsWith(realpathSync(after)), `the new start syncs at the new place, not ${r2.folder}`);
  await Promise.resolve(w1.call(SYNC.folderStop, oldPath, r1.subscription)).catch(() => undefined);
  await w2.call(SYNC.folderStop, newPath, r2.subscription);
});

test("a case-only rename while folder sync is open still shares one FolderSync instance", async (t) => {
  const caseDir = join(temp, "case-rename-live");
  mkdirSync(caseDir, { recursive: true });
  const upperPath = join(caseDir, "Draft.screenplay");
  const lowerPath = join(caseDir, "draft.screenplay");
  writeFileSync(upperPath, "placeholder");
  try {
    lstatSync(lowerPath);
  } catch {
    t.skip("this disk is case-sensitive");
    return;
  }

  const { ctx, makeSender } = fakeContext();
  registerFolderSync(ctx);
  let starts = 0;
  const realStart = FolderSync.prototype.start;
  t.mock.method(FolderSync.prototype, "start", function (this: FolderSync, state: Uint8Array) {
    starts++;
    return realStart.call(this, state);
  });

  const w1 = makeSender(1);
  const w2 = makeSender(2);
  const script = typing("Start.");
  const r1 = await w1.call(SYNC.folderStart, upperPath, script.state) as { subscription: string };
  // Rename the script in place (case-only) while window 1 keeps folder sync open.
  renameSync(upperPath, lowerPath);
  const r2 = await w2.call(SYNC.folderStart, lowerPath, script.state) as { subscription: string };
  assert.equal(starts, 1, "renaming only in case while open must reuse the running FolderSync");

  const edit = script.type(6, " Renamed.");
  await w1.call(SYNC.folderAppend, upperPath, r1.subscription, edit);
  const delivered = w2.received.filter((m) => m.channel === SYNC.folderUpdates);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0]!.path, lowerPath);

  await w1.call(SYNC.folderStop, upperPath, r1.subscription);
  await w2.call(SYNC.folderStop, lowerPath, r2.subscription);
});

test("a second window gets what the first has just typed, and the other Macs get what the second had", async () => {
  const { ctx, makeSender, quit } = fakeContext();
  registerFolderSync(ctx);
  const path = join(temp, "TwoWindows.screenplay");
  const script = typing("Start.");
  const one = makeSender(1);
  const two = makeSender(2);
  const first = await one.call(SYNC.folderStart, path, script.state) as { subscription: string };
  // Still in the batch: no log holds it.
  await one.call(SYNC.folderAppend, path, first.subscription, script.type(6, " One."));
  // The second window opened the file and typed before folder sync was on there.
  const other = typing("");
  Y.applyUpdate(other.doc, script.state);
  other.type(0, "Two. ");
  const starting = two.call(SYNC.folderStart, path, Y.encodeStateAsUpdate(other.doc)) as Promise<{ subscription: string; updates: Uint8Array[] }>;
  await one.call(SYNC.folderAppend, path, first.subscription, script.type(11, " Three."));
  const second = await starting;
  const sent = (window: typeof one) => window.received.filter((m) => m.channel === SYNC.folderUpdates).flatMap((m) => m.payload as Uint8Array[]);
  for (const update of [...second.updates, ...sent(two)]) Y.applyUpdate(other.doc, update);
  for (const update of sent(one)) Y.applyUpdate(script.doc, update);
  assert.equal(other.doc.getText("body").toString(), "Two. Start. One. Three.");
  assert.equal(script.doc.getText("body").toString(), "Two. Start. One. Three.");
  await quit();
  assert.equal(readLog(ctx, path), "Two. Start. One. Three.");
  // Joining with nothing new writes nothing.
  const log = () => readFileSync(join(path.replace(/\.screenplay$/, ".screenplay-sync"), `${ctx.settings.get("sync.deviceId")}.ylog`)).length;
  const size = log();
  await makeSender(3).call(SYNC.folderStart, path, Y.encodeStateAsUpdate(other.doc));
  await quit();
  assert.equal(log(), size);

  // A different script saved at the same path does not join.
  await assert.rejects(makeSender(4).call(SYNC.folderStart, path, typing("Another script.").state) as Promise<unknown>, /belongs to a different script/);
  await quit();
  assert.equal(readLog(ctx, path), "Two. Start. One. Three.");
});

test("a new device ID taken by one script's sync is kept in the settings", async () => {
  const { ctx, call, quit } = fakeContext();
  registerFolderSync(ctx);
  const path = join(temp, "Cloned.screenplay");
  const script = typing("Start.");
  const { subscription } = await call(SYNC.folderStart, path, script.state) as { subscription: string };
  const before = ctx.settings.get<string>("sync.deviceId")!;
  // Another Mac with the same settings writes to the log.
  const other = typing("Theirs. ");
  appendFileSync(join(path.replace(/\.screenplay$/, ".screenplay-sync"), `${before}.ylog`), encodeRecords([Y.encodeStateAsUpdate(other.doc)]));
  await call(SYNC.folderAppend, path, subscription, script.type(6, " Mine."));
  await quit();
  assert.notEqual(ctx.settings.get("sync.deviceId"), before);
  assert.equal(readLog(ctx, path), "Start. Mine.");
  await call(SYNC.folderStop, path, subscription);
});

test("a sync folder deleted while the script is open is reported in plain words", async () => {
  const { ctx, call, errors } = fakeContext();
  registerFolderSync(ctx);
  const path = join(temp, "Deleted folder.screenplay");
  const { state, type } = typing("INT. BARN");
  const { subscription } = await call(SYNC.folderStart, path, state) as { subscription: string };
  rmSync(join(temp, "Deleted folder.screenplay-sync"), { recursive: true });
  await call(SYNC.folderAppend, path, subscription, type(9, " - DAY"));
  for (let i = 0; i < 100 && !errors.length; i++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(errors[0], "The sync folder is missing. Click Retry folder sync to recreate it.");
});
