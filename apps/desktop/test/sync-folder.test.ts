// Folder sync: the log format, and two documents syncing through folders with a fake cloud that delivers files
// late, in pieces, and more than once.
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { ScreenplayDoc, newId } from "@screenplay/engine";
import * as Y from "yjs";

import { HEADER_BYTES, crc32, encodeHeader, encodeRecords, parseLog } from "../src/main/sync/folder-log.ts";
import { FolderSync, syncFolderFor } from "../src/main/sync/folder-sync.ts";
import { appendRegular, openForRead } from "../src/main/safe-fs.ts";

const temp = mkdtempSync(join(tmpdir(), "screenplay-sync-test-"));
after(() => rmSync(temp, { recursive: true, force: true }));
let dirCount = 0;
const freshDir = () => {
  const dir = join(temp, `case-${++dirCount}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

const REMOTE = Symbol("folder");

/** A device: a Y.Doc whose local updates go to its log and whose remote updates come from the others' logs. */
function device(folder: string, deviceId: string, doc = new Y.Doc(), options: { watch?: boolean; compactBytes?: number } = {}) {
  const sync = new FolderSync({
    folder, deviceId, rescanMs: 60_000, watch: options.watch ?? false,
    ...(options.compactBytes ? { compactBytes: options.compactBytes } : {}),
    onUpdates: (updates) => updates.forEach((update) => Y.applyUpdate(doc, update, REMOTE)),
    onError: (error) => assert.fail(String(error)),
  });
  doc.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== REMOTE) void sync.append([update]);
  });
  return { doc, sync, text: () => doc.getText("body").toString() };
}

async function waitFor(check: () => boolean, what: string, timeout = 3000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeout) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("the sync folder sits next to the document", () => {
  assert.equal(syncFolderFor("/Users/a/Scripts/My Draft.screenplay"), "/Users/a/Scripts/My Draft.screenplay-sync");
});

test("a log read at every possible truncation yields only whole records, in order", () => {
  const updates = [new Uint8Array([1, 2, 3]), new Uint8Array(300).fill(7), new Uint8Array([9])];
  const file = new Uint8Array([...encodeHeader(), ...encodeRecords(updates)]);
  let previous = 0;
  for (let cut = 0; cut <= file.length; cut++) {
    const parsed = parseLog(file.subarray(0, cut));
    assert.equal(parsed.invalid, false, `cut ${cut}`);
    assert.ok(parsed.records.length >= previous);
    parsed.records.forEach((record, i) => assert.deepEqual(record, updates[i]));
    previous = parsed.records.length;
    // Reading on from where the partial read stopped gives the rest.
    const rest = parseLog(file, parsed.end);
    assert.equal(parsed.records.length + rest.records.length, updates.length);
  }
  assert.equal(previous, 3);
  assert.equal(parseLog(file).incomplete, false);
});

test("a record with a bad checksum stops the read until it is fixed", () => {
  const good = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])];
  const file = new Uint8Array([...encodeHeader(), ...encodeRecords(good)]);
  const damaged = file.slice();
  damaged[damaged.length - 1] = 0;
  const parsed = parseLog(damaged);
  assert.equal(parsed.records.length, 1);
  assert.equal(parsed.incomplete, true);
  assert.equal(parseLog(file, parsed.end).records.length, 1);
  assert.equal(parseLog(new TextEncoder().encode("not a log at all, but long enough")).invalid, true);
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
});

test("two devices converge through a cloud that delivers late, partially and twice", async () => {
  const folderA = freshDir();
  const folderB = freshDir();
  const a = device(folderA, "device-aaaa");
  const b = device(folderB, "device-bbbb");
  await a.sync.start();
  await b.sync.start();

  // The fake cloud copies each device's own log to the other folder, sometimes only a prefix of it.
  const deliver = (from: string, to: string, id: string, fraction = 1) => {
    const source = join(from, `${id}.ylog`);
    let bytes: Uint8Array;
    try {
      bytes = readFileSync(source);
    } catch {
      return;
    }
    writeFileSync(join(to, `${id}.ylog`), bytes.subarray(0, Math.floor(bytes.length * fraction)));
  };

  a.doc.getText("body").insert(0, "INT. DINER - NIGHT\n");
  b.doc.getText("body").insert(0, "FADE IN:\n");
  await a.sync.append([]);
  await b.sync.append([]);
  for (let round = 0; round < 12; round++) {
    a.doc.getText("body").insert(a.text().length, `a${round} `);
    if (round % 3 === 0) b.doc.getText("body").insert(0, `b${round} `);
    await a.sync.append([]);
    await b.sync.append([]);
    // Partial delivery, a scan, then (sometimes) the rest.
    deliver(folderA, folderB, "device-aaaa", 0.4 + (round % 5) / 10);
    deliver(folderB, folderA, "device-bbbb", 0.5);
    await b.sync.scan();
    await a.sync.scan();
    if (round % 2) {
      deliver(folderA, folderB, "device-aaaa");
      deliver(folderB, folderA, "device-bbbb");
      await b.sync.scan();
      await a.sync.scan();
    }
  }
  deliver(folderA, folderB, "device-aaaa");
  deliver(folderB, folderA, "device-bbbb");
  await b.sync.scan();
  await a.sync.scan();
  assert.equal(a.text(), b.text());
  assert.ok(a.text().includes("INT. DINER") && a.text().includes("FADE IN:") && a.text().includes("a11 ") && a.text().includes("b9 "));

  // Delivering everything again changes nothing.
  const before = a.text();
  writeFileSync(join(folderA, "device-bbbb.ylog"), new Uint8Array(0));
  await a.sync.scan();
  deliver(folderB, folderA, "device-bbbb");
  await a.sync.scan();
  assert.equal(a.text(), before);
  await a.sync.stop();
  await b.sync.stop();
});

test("compaction rewrites a log under a new generation and readers pick it up", async () => {
  const folder = freshDir();
  const a = device(folder, "device-aaaa", new Y.Doc(), { compactBytes: 400 });
  const b = device(folder, "device-bbbb");
  await a.sync.start();
  await b.sync.start();
  for (let i = 0; i < 60; i++) a.doc.getText("body").insert(a.text().length, `line ${i}\n`);
  await a.sync.append([]);
  await b.sync.scan();
  assert.equal(b.text(), a.text());
  const log = new Uint8Array(readFileSync(join(folder, "device-aaaa.ylog")));
  assert.ok(log.length < 1400, `log compacted to ${log.length} bytes`);
  assert.ok(parseLog(log).records.length < 60);
  for (let i = 0; i < 5; i++) a.doc.getText("body").insert(0, `new ${i}\n`);
  await a.sync.append([]);
  await b.sync.scan();
  assert.equal(b.text(), a.text());
  assert.deepEqual(readdirSync(folder).filter((name) => name.startsWith(".")), []);
  await a.sync.stop();
  await b.sync.stop();
});

test("starting writes what this device has that its log lacks, and repairs a torn log", async () => {
  const folder = freshDir();
  // A screenplay written before folder sync was turned on.
  const script = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [{ id: newId(), type: "sceneHeading", runs: [{ text: "EXT. PIER - DAWN" }] }] });
  // A crash left half a record at the end of this device's log.
  const torn = new Uint8Array([...encodeHeader(), ...encodeRecords([new Uint8Array([0, 0])])]);
  writeFileSync(join(folder, "device-aaaa.ylog"), new Uint8Array([...torn, 0, 0, 1, 0, 0]));
  const a = new FolderSync({ folder, deviceId: "device-aaaa", watch: false, onUpdates: () => undefined });
  await a.start(script.encodeState());
  const repaired = parseLog(new Uint8Array(readFileSync(join(folder, "device-aaaa.ylog"))));
  assert.equal(repaired.incomplete, false);

  const other = new ScreenplayDoc();
  const b = device(folder, "device-bbbb", other.ydoc);
  const initial = await b.sync.start(other.encodeState());
  initial.forEach((update) => other.applyUpdate(update, REMOTE));
  assert.equal(other.toScript().paragraphs[0]?.runs[0]?.text, "EXT. PIER - DAWN");

  // Starting again with nothing new appends at most a tiny record.
  const size = readFileSync(join(folder, "device-aaaa.ylog")).length;
  await a.stop();
  const again = new FolderSync({ folder, deviceId: "device-aaaa", watch: false, onUpdates: () => undefined });
  await again.start(script.encodeState());
  assert.ok(readFileSync(join(folder, "device-aaaa.ylog")).length - size < 64);
  await again.stop();
  await b.sync.stop();
});

test("fs.watch delivers another device's changes without waiting for the rescan", async () => {
  const folder = freshDir();
  const a = device(folder, "device-aaaa", new Y.Doc(), { watch: true });
  const b = device(folder, "device-bbbb", new Y.Doc(), { watch: true });
  await a.sync.start();
  await b.sync.start();
  a.doc.getText("body").insert(0, "watched");
  await waitFor(() => b.text() === "watched", "the watcher");
  b.doc.getText("body").insert(7, " back");
  await waitFor(() => a.text() === "watched back", "the watcher, the other way");
  await a.sync.stop();
  await b.sync.stop();
});

test("a copy with the same generation, length and modification time still delivers the other writer's words", async () => {
  const folder = freshDir(), a = watcher(folder);
  const name = join(folder, "device-fork.ylog"), header = encodeHeader();
  const script = typed("Script.");
  const branch = (writer: number, word: string) => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, script);
    doc.clientID = writer;
    doc.getText("body").insert(0, word);
    return new Uint8Array([...header, ...encodeRecords([Y.encodeStateAsUpdate(doc)])]);
  };
  const first = branch(1001, "One. "), second = branch(1002, "Two. ");
  assert.equal(first.length, second.length);
  await a.sync.start(script);
  try {
    for (const bytes of [first, second, second]) {
      writeFileSync(name, bytes);
      utimesSync(name, 1, 1);
      await a.sync.scan();
    }
    assert.equal(a.delivered.length, 2);
    assert.match(a.text(), /One\./);
    assert.match(a.text(), /Two\./);
  } finally { await a.sync.stop(); }
});

test("a log copied over by an older cloud version is re-read from the start", async () => {
  const folderA = freshDir();
  const folderB = freshDir();
  const a = device(folderA, "device-aaaa");
  const b = device(folderB, "device-bbbb");
  await a.sync.start();
  await b.sync.start();
  a.doc.getText("body").insert(0, "one ");
  await a.sync.append([]);
  const early = join(temp, "early.ylog");
  copyFileSync(join(folderA, "device-aaaa.ylog"), early);
  a.doc.getText("body").insert(4, "two");
  await a.sync.append([]);
  copyFileSync(join(folderA, "device-aaaa.ylog"), join(folderB, "device-aaaa.ylog"));
  await b.sync.scan();
  copyFileSync(early, join(folderB, "device-aaaa.ylog"));
  await b.sync.scan();
  copyFileSync(join(folderA, "device-aaaa.ylog"), join(folderB, "device-aaaa.ylog"));
  await b.sync.scan();
  assert.equal(b.text(), "one two");
  assert.ok(HEADER_BYTES > 0);
  await a.sync.stop();
  await b.sync.stop();
});

test("changes in this device's log that the opened file lacks come back on start", async () => {
  const folder = freshDir();
  const saved = new Y.Doc();
  saved.getText("body").insert(0, "Saved line. Cut words.");
  const savedState = Y.encodeStateAsUpdate(saved);
  // The writer keeps typing and deleting with folder sync on, then closes without saving (or the app crashes).
  const a = device(folder, "device-aaaa", saved);
  await a.sync.start(savedState);
  saved.getText("body").insert(11, " Logged, never saved.");
  saved.getText("body").delete(32, 11);
  await a.sync.append([]);
  await a.sync.stop();
  // Reopening the file gives the older state; start hands back what the log has, so this Mac matches the others.
  const reopened = new Y.Doc();
  Y.applyUpdate(reopened, savedState);
  const again = new FolderSync({ folder, deviceId: "device-aaaa", watch: false, onUpdates: () => undefined });
  const initial = await again.start(savedState);
  initial.forEach((update) => Y.applyUpdate(reopened, update, REMOTE));
  assert.equal(reopened.getText("body").toString(), saved.getText("body").toString());
  await again.stop();
});

test("starting again with an unchanged document appends nothing, even when it has deletions", async () => {
  const folder = freshDir();
  const doc = new Y.Doc();
  doc.getText("body").insert(0, "Some text, partly cut.");
  doc.getText("body").delete(4, 5);
  const state = Y.encodeStateAsUpdate(doc);
  const first = new FolderSync({ folder, deviceId: "device-aaaa", watch: false, onUpdates: () => undefined });
  assert.deepEqual(await first.start(state), []);
  await first.stop();
  const size = readFileSync(join(folder, "device-aaaa.ylog")).length;
  for (let i = 0; i < 3; i++) {
    const next = new FolderSync({ folder, deviceId: "device-aaaa", watch: false, onUpdates: () => undefined });
    assert.deepEqual(await next.start(state), []);
    await next.stop();
  }
  assert.equal(readFileSync(join(folder, "device-aaaa.ylog")).length, size);
});

test("a log whose merged state is past the compaction size is not rewritten on every append", async () => {
  const folder = freshDir();
  const doc = new Y.Doc();
  doc.getText("body").insert(0, "x".repeat(2000));
  const a = device(folder, "device-aaaa", doc, { compactBytes: 500 });
  await a.sync.start(Y.encodeStateAsUpdate(doc));
  const generation = () => parseLog(new Uint8Array(readFileSync(join(folder, "device-aaaa.ylog")))).generation;
  const before = generation();
  for (let i = 0; i < 10; i++) {
    doc.getText("body").insert(0, "y");
    await a.sync.append([]);
  }
  assert.equal(generation(), before);
  await a.sync.stop();
});

test("a log past the compaction size is not rewritten on the first appends after a restart", async () => {
  const folder = freshDir();
  const doc = new Y.Doc();
  doc.getText("body").insert(0, "x".repeat(3000));
  const first = new FolderSync({ folder, deviceId: "device-aaaa", compactBytes: 1000, watch: false, onUpdates: () => undefined });
  await first.start(Y.encodeStateAsUpdate(doc));
  await first.stop();
  const a = device(folder, "device-aaaa", doc, { compactBytes: 1000 });
  await a.sync.start(Y.encodeStateAsUpdate(doc));
  const generation = () => parseLog(new Uint8Array(readFileSync(join(folder, "device-aaaa.ylog")))).generation;
  const before = generation();
  for (let i = 0; i < 5; i++) {
    doc.getText("body").insert(0, "a");
    await a.sync.append([]);
  }
  assert.equal(generation(), before);
  await a.sync.stop();
});

test("a log of several records past the compaction size is compacted on the first append after a restart", async () => {
  const folder = freshDir();
  const doc = new Y.Doc();
  const updates: Uint8Array[] = [];
  doc.on("update", (update: Uint8Array) => updates.push(update));
  // Earlier sessions each appended a little and never reached their compaction size.
  const first = new FolderSync({ folder, deviceId: "device-aaaa", compactBytes: 1_000_000, watch: false, onUpdates: () => undefined });
  await first.start(Y.encodeStateAsUpdate(doc));
  for (let i = 0; i < 40; i++) {
    doc.getText("body").insert(0, `line ${i} ${"x".repeat(40)}\n`);
    await first.append(updates.splice(0));
  }
  await first.stop();
  const log = () => parseLog(new Uint8Array(readFileSync(join(folder, "device-aaaa.ylog"))));
  assert.ok(log().records.length > 1);
  const before = log().generation;
  const a = device(folder, "device-aaaa", doc, { compactBytes: 1000 });
  await a.sync.start(Y.encodeStateAsUpdate(doc));
  doc.getText("body").insert(0, "a");
  await a.sync.append([]);
  assert.notEqual(log().generation, before);
  assert.equal(log().records.length, 1);
  await a.sync.stop();
});

test("compacting after a torn append keeps the changes written behind the torn record", async () => {
  const folder = freshDir();
  const doc = new Y.Doc();
  const body = doc.getText("body");
  const updates: Uint8Array[] = [];
  doc.on("update", (update: Uint8Array) => updates.push(update));
  const errors: unknown[] = [];
  const a = new FolderSync({ folder, deviceId: "device-aaaa", compactBytes: 200, watch: false, onUpdates: () => undefined, onError: (error) => errors.push(error) });
  body.insert(0, "one");
  await a.start(Y.encodeStateAsUpdate(doc));
  updates.length = 0;
  body.insert(3, "-two");
  await a.append(updates.splice(0));
  // A failed write (a full disk) got one whole record onto the disk, then the start of a record whose body never
  // arrived. The append was reported as failed, so this device never counted the whole one as written.
  body.insert(body.length, "-written-before-the-tear");
  writeFileSync(join(folder, "device-aaaa.ylog"), encodeRecords(updates.splice(0)), { flag: "a" });
  writeFileSync(join(folder, "device-aaaa.ylog"), new Uint8Array([0, 0, 1, 0xf4, 1, 2, 3, 4, 9, 9]), { flag: "a" });
  for (let i = 0; i < 6; i++) {
    body.insert(body.length, `-edit${i}-${"x".repeat(40)}`);
    await a.append(updates.splice(0));
  }
  assert.deepEqual(errors, []);

  const other = new Y.Doc();
  const b = new FolderSync({ folder, deviceId: "device-bbbb", watch: false, onUpdates: () => undefined });
  for (const update of await b.start()) Y.applyUpdate(other, update);
  assert.equal(other.getText("body").toString(), body.toString());
  await a.stop();
  await b.stop();
});

test("stopping while the start is still under way leaves no watcher or timer behind", async () => {
  const folder = freshDir();
  const a = device(folder, "device-aaaa", new Y.Doc(), { watch: true });
  // A window closes while its document's sync is still starting.
  const starting = a.sync.start();
  await a.sync.stop();
  await starting;
  const internals = a.sync as unknown as { watcher?: unknown; timer?: unknown };
  assert.equal(internals.watcher, undefined);
  assert.equal(internals.timer, undefined);
});

// Hostile or damaged logs. Anyone who can write the sync folder can put a record with a valid checksum in it, or a
// file of any size, so one bad record or file must cost only itself.

/** The whole script after typing `text` at the start of `script` (an empty one if not given), from a device of its own. */
function typed(text: string, script?: Uint8Array): Uint8Array {
  const doc = new Y.Doc();
  if (script) Y.applyUpdate(doc, script);
  doc.getText("body").insert(0, text);
  return Y.encodeStateAsUpdate(doc);
}

const logFile = (...records: Uint8Array[]) => new Uint8Array([...encodeHeader(), ...encodeRecords(records)]);
// A valid checksum over bytes that are not a Yjs update: one client, two structs, then nothing.
const NOT_AN_UPDATE = new Uint8Array([1, 2, 3]);
const isUpdate = (record: Uint8Array) => {
  try {
    Y.decodeUpdate(record);
    return true;
  } catch {
    return false;
  }
};

/** A device that records what folder sync hands it instead of failing on the first error. */
function watcher(folder: string, options: { maxLogBytes?: number } = {}) {
  const doc = new Y.Doc();
  const delivered: Uint8Array[] = [];
  const errors: string[] = [];
  const sync = new FolderSync({
    folder, deviceId: "device-aaaa", rescanMs: 60_000, watch: false, ...options,
    onUpdates: (updates) => {
      delivered.push(...updates);
      for (const update of updates) Y.applyUpdate(doc, update, REMOTE);
    },
    onError: (error) => errors.push(error instanceof Error ? error.message : String(error)),
  });
  return { doc, sync, delivered, errors, text: () => doc.getText("body").toString() };
}

test("a record that is not a Yjs update is skipped and reported, and the records around it still arrive", async () => {
  const folder = freshDir();
  const a = watcher(folder);
  await a.sync.start();
  writeFileSync(join(folder, "device-good.ylog"), logFile(typed("GOOD ")));
  writeFileSync(join(folder, "device-evil.ylog"), logFile(typed("BEFORE "), NOT_AN_UPDATE, typed("AFTER ")));
  await a.sync.scan();
  assert.ok(a.delivered.every(isUpdate), "only Yjs updates are handed on");
  for (const word of ["GOOD ", "BEFORE ", "AFTER "]) assert.ok(a.text().includes(word), `${word}arrived`);
  assert.equal(a.errors.length, 1);
  assert.match(a.errors[0]!, /device-evil\.ylog.*not a script change/);

  // The reader moved past the bad record: a later record in the same log arrives, and nothing is reported twice.
  writeFileSync(join(folder, "device-evil.ylog"), logFile(typed("BEFORE "), NOT_AN_UPDATE, typed("AFTER "), typed("LATER ")));
  await a.sync.scan();
  assert.ok(a.text().includes("LATER "));
  assert.equal(a.errors.length, 1);
  await a.sync.stop();
});

test("starting with a bad record in another device's log still returns the good records", async () => {
  const folder = freshDir();
  writeFileSync(join(folder, "device-evil.ylog"), logFile(NOT_AN_UPDATE, typed("GOOD ")));
  const a = watcher(folder);
  const updates = await a.sync.start();
  assert.equal(updates.length, 1);
  assert.ok(updates.every(isUpdate));
  await a.sync.stop();
});

test("a bad record in this device's own log does not stop sync from starting, and the log is rewritten clean", async () => {
  const folder = freshDir();
  const own = join(folder, "device-aaaa.ylog");
  const opened = typed("OPENED ");
  writeFileSync(own, logFile(typed("MINE ", opened), NOT_AN_UPDATE));
  const a = watcher(folder);
  const updates = await a.sync.start(typed("MORE ", opened));
  // What the log had that the opened script lacks comes back, as before.
  const doc = new Y.Doc();
  Y.applyUpdate(doc, opened);
  for (const update of updates) Y.applyUpdate(doc, update);
  assert.ok(doc.getText("body").toString().includes("MINE "));
  const records = parseLog(new Uint8Array(readFileSync(own))).records;
  assert.ok(records.length > 0 && records.every(isUpdate));
  const rebuilt = new Y.Doc();
  for (const record of records) Y.applyUpdate(rebuilt, record);
  for (const word of ["MINE ", "OPENED ", "MORE "]) assert.ok(rebuilt.getText("body").toString().includes(word), word);
  await a.sync.scan();
  assert.equal(a.errors.length, 1);
  assert.match(a.errors[0]!, /own sync file.*not a script change/);
  await a.sync.stop();
});

test("a record in this device's own log that decodes but cannot be applied does not stop sync from starting", async () => {
  const folder = freshDir();
  const own = join(folder, "device-aaaa.ylog");
  // Decodes as an update, and names a parent that does not exist.
  const unappliable = new Uint8Array([1, 1, 7, 0, 132, 7, 10, 1, 120, 0]);
  assert.ok(isUpdate(unappliable));
  const opened = typed("OPENED ");
  writeFileSync(own, logFile(typed("MINE ", opened), unappliable));
  const a = watcher(folder);
  const updates = await a.sync.start(opened);
  const doc = new Y.Doc();
  Y.applyUpdate(doc, opened);
  for (const update of updates) {
    try {
      Y.applyUpdate(doc, update);
    } catch {
      // The window applies each on its own and skips one that fails.
    }
  }
  assert.ok(doc.getText("body").toString().includes("MINE "));
  await a.sync.append([typed("LATER ")]);
  await a.sync.stop();
});

test("a log too large to read is skipped and reported while the other logs are still read", async () => {
  const folder = freshDir();
  const a = watcher(folder);
  await a.sync.start();
  // A sparse file: free to make, and past the 2 GiB that can be read into memory at once.
  const huge = join(folder, "device-huge.ylog");
  writeFileSync(huge, logFile(typed("HUGE ")));
  truncateSync(huge, 2 ** 31 + 1);
  writeFileSync(join(folder, "device-good.ylog"), logFile(typed("GOOD ")));
  await a.sync.scan();
  assert.ok(a.text().includes("GOOD "));
  assert.equal(a.errors.length, 1);
  assert.match(a.errors[0]!, /device-huge\.ylog.*larger than 64 MB/);
  // Still skipped, still reported once, and the other log keeps syncing.
  writeFileSync(join(folder, "device-good.ylog"), logFile(typed("GOOD "), typed("MORE ")));
  await a.sync.scan();
  assert.ok(a.text().includes("MORE "));
  assert.equal(a.errors.length, 1);
  await a.sync.stop();
});

test("a log that grows after its size was checked is read only up to the size that was checked", async () => {
  // Folder sync checks a log's size on the open file and then reads it. Someone who can write the folder can grow the
  // file in between (a sparse file costs nothing), so the read takes the checked size and no more.
  const folder = freshDir();
  const path = join(folder, "device-grow.ylog");
  writeFileSync(path, logFile(typed("FIRST ")));
  const opened = (await openForRead(path))!;
  try {
    const size = opened.info.size;
    truncateSync(path, 300 * 1024 * 1024);
    const bytes = await opened.readFirst(size);
    assert.equal(bytes.length, size);
    assert.equal(parseLog(bytes).records.length, 1);
    // A file that shrank gives what is left.
    truncateSync(path, 10);
    assert.equal((await opened.readFirst(size)).length, 10);
  } finally {
    await opened.close();
  }
});

test("the size limit applies to any log, and a log back under it is read again", async () => {
  const folder = freshDir();
  const a = watcher(folder, { maxLogBytes: 200 });
  await a.sync.start();
  const big = join(folder, "device-big.ylog");
  writeFileSync(big, logFile(typed("x".repeat(400))));
  await a.sync.scan();
  assert.equal(a.text(), "");
  assert.equal(a.errors.length, 1);
  writeFileSync(big, logFile(typed("SMALL ")));
  await a.sync.scan();
  assert.ok(a.text().includes("SMALL "));
  await a.sync.stop();
});

// Root reads a file of any mode, so there the unreadable log would simply be read.
test("a log that cannot be read does not lose the records of the logs read before it", { skip: process.getuid?.() === 0 }, async () => {
  const folder = freshDir();
  const a = watcher(folder);
  await a.sync.start();
  writeFileSync(join(folder, "device-good.ylog"), logFile(typed("GOOD ")));
  writeFileSync(join(folder, "device-zzzz.ylog"), logFile(typed("LOCKED ")), { mode: 0o000 });
  await a.sync.scan();
  assert.ok(a.text().includes("GOOD "));
  assert.equal(a.errors.length, 1);
  assert.match(a.errors[0]!, /could not read the sync file device-zzzz\.ylog/);
  await a.sync.stop();
});

test("an append cut off mid-record is retried so that other devices can read it, without waiting for compaction", async (t) => {
  const folder = freshDir();
  const a = new FolderSync({ folder, deviceId: "device-aaaa", watch: false, rescanMs: 60_000, onUpdates: () => undefined });
  await a.start();
  await a.append([typed("Base ")]);
  const b = device(folder, "device-bbbb");
  (await b.sync.start()).forEach((update) => Y.applyUpdate(b.doc, update, REMOTE));
  assert.equal(b.text(), "Base ");
  // The disk fills partway through the next record: some of its bytes land, then the write fails.
  const probe = await open(join(folder, "device-aaaa.ylog"), "r");
  const handle = Object.getPrototypeOf(probe) as { writeFile: (data: Uint8Array) => Promise<void> };
  await probe.close();
  const write = handle.writeFile;
  const full = t.mock.method(handle, "writeFile", async function (this: unknown, data: Uint8Array) {
    await write.call(this, data.subarray(0, 6));
    throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  });
  const edit = typed("Edit.");
  await assert.rejects(a.append([edit]), /ENOSPC/);
  full.mock.restore();
  // The caller tries the same edit again, and the disk has room now.
  await a.append([edit]);
  await b.sync.scan();
  assert.match(b.text(), /Edit\./);
  await a.stop();
  await b.sync.stop();
});

test("a copy put back during the retry, then a rewrite with no room, still ends in a log every reader can follow", async (t) => {
  const folder = freshDir();
  const own = join(folder, "device-aaaa.ylog");
  const a = new FolderSync({ folder, deviceId: "device-aaaa", watch: false, rescanMs: 60_000, onUpdates: () => undefined });
  await a.start();
  await a.append([typed("Base ")]);
  const probe = await open(own, "r");
  const handle = Object.getPrototypeOf(probe) as { writeFile: (data: Uint8Array) => Promise<void> };
  await probe.close();
  const write = handle.writeFile;
  const edit = typed("Edit ");
  const full = t.mock.method(handle, "writeFile", async function (this: unknown, data: Uint8Array) {
    await write.call(this, data.subarray(0, 6));
    throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  });
  await assert.rejects(a.append([edit]), /ENOSPC/);
  full.mock.restore();
  // The cloud service holds a copy of the log as it is now, torn record and all, and puts it back while the retry
  // is writing. The retry notices and goes to write a clean log, and the disk has no room for one.
  const torn = readFileSync(own);
  const swap = t.mock.method(handle, "writeFile", async function (this: unknown, data: Uint8Array) {
    await write.call(this, data);
    writeFileSync(join(folder, "put-back"), torn);
    renameSync(join(folder, "put-back"), own);
  });
  const rewrite = (a as unknown as { rewrite: (updates: Uint8Array[]) => Promise<void> }).rewrite.bind(a);
  (a as unknown as { rewrite: () => Promise<void> }).rewrite = () => Promise.reject(Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }));
  await assert.rejects(a.append([edit]), /ENOSPC/);
  swap.mock.restore();
  (a as unknown as { rewrite: typeof rewrite }).rewrite = rewrite;
  // Room again. The copy at the path still ends in the torn record: the retry must not be appended behind it.
  await a.append([edit]);
  await a.append([typed("After ")]);
  const parsed = parseLog(new Uint8Array(readFileSync(own)));
  assert.equal(parsed.end, readFileSync(own).length, "no torn bytes are left");
  const b = device(folder, "device-bbbb");
  (await b.sync.start()).forEach((update) => Y.applyUpdate(b.doc, update, REMOTE));
  for (const word of ["Base", "Edit", "After"]) assert.match(b.text(), new RegExp(word));
  await a.stop();
  await b.sync.stop();
});

test("an older copy of the log put back before the retry is rewritten, not repaired", async (t) => {
  const folder = freshDir();
  const own = join(folder, "device-aaaa.ylog");
  const a = new FolderSync({ folder, deviceId: "device-aaaa", watch: false, rescanMs: 60_000, onUpdates: () => undefined });
  await a.start();
  for (const word of ["One ", "Two ", "Three ", "Four ", "Five ", "Six "]) await a.append([typed(word)]);
  // A copy from before the log was compacted: another generation, and larger than the compacted log.
  const older = readFileSync(own);
  await (a as unknown as { compact: () => Promise<void> }).compact();
  await a.append([typed("Kept ")]);
  assert.ok(older.length > readFileSync(own).length);
  const probe = await open(own, "r");
  const handle = Object.getPrototypeOf(probe) as { writeFile: (data: Uint8Array) => Promise<void> };
  await probe.close();
  const write = handle.writeFile;
  const last = typed("Last ");
  const full = t.mock.method(handle, "writeFile", async function (this: unknown, data: Uint8Array) {
    await write.call(this, data.subarray(0, 6));
    throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  });
  await assert.rejects(a.append([last]), /ENOSPC/);
  full.mock.restore();
  // The cloud service puts the older copy back. It parses, and it is longer than what this device last wrote.
  writeFileSync(own, older);
  await a.append([last]);
  const b = device(folder, "device-bbbb");
  (await b.sync.start()).forEach((update) => Y.applyUpdate(b.doc, update, REMOTE));
  for (const word of ["One", "Six", "Kept", "Last"]) assert.match(b.text(), new RegExp(word));
  await a.stop();
  await b.sync.stop();
});

test("the retry after an append cut off mid-record repairs the log in place, with no room for a clean copy", async (t) => {
  const folder = freshDir();
  const own = join(folder, "device-aaaa.ylog");
  const a = new FolderSync({ folder, deviceId: "device-aaaa", watch: false, rescanMs: 60_000, onUpdates: () => undefined });
  await a.start();
  await a.append([typed("Base ")]);
  const generation = readFileSync(own).subarray(0, HEADER_BYTES).toString("hex");
  const b = device(folder, "device-bbbb");
  (await b.sync.start()).forEach((update) => Y.applyUpdate(b.doc, update, REMOTE));
  // The disk fills partway through a batch of two records: the first lands whole, then six bytes of the second.
  const probe = await open(own, "r");
  const handle = Object.getPrototypeOf(probe) as { writeFile: (data: Uint8Array) => Promise<void> };
  await probe.close();
  const write = handle.writeFile;
  const first = typed("First ");
  const second = typed("Second ");
  const full = t.mock.method(handle, "writeFile", async function (this: unknown, data: Uint8Array) {
    await write.call(this, data.subarray(0, encodeRecords([first]).length + 6));
    throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  });
  await assert.rejects(a.append([first, second]), /ENOSPC/);
  full.mock.restore();
  // Another Mac reads the log now, and moves past the whole record.
  await b.sync.scan();
  assert.match(b.text(), /First/);
  // The disk is still nearly full: a whole new copy of the log does not fit, but the retry must still land.
  (a as unknown as { rewrite: () => Promise<void> }).rewrite = () => Promise.reject(new Error("ENOSPC: no space left on device"));
  const afterFailure = readFileSync(own).length;
  // The disk still has no room for the second record: the retry fails again, after writing six bytes of it.
  const again = t.mock.method(handle, "writeFile", async function (this: unknown, data: Uint8Array) {
    assert.equal(data.length, encodeRecords([second]).length, "the retry sends only the record the log lacks");
    await write.call(this, data.subarray(0, 6));
    throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  });
  await assert.rejects(a.append([first, second]), /ENOSPC/);
  again.mock.restore();
  assert.equal(readFileSync(own).length, afterFailure, "the first torn piece was cut before the second was written");
  // Room at last. The first record landed whole two tries ago and is still skipped, so the retry writes the second
  // alone: it needs no more room than that one record.
  await a.append([first, second]);
  assert.equal(readFileSync(own).length, afterFailure - 6 + encodeRecords([second]).length);
  await a.append([typed("Third ")]);
  assert.equal(readFileSync(own).subarray(0, HEADER_BYTES).toString("hex"), generation, "repaired in place, not rewritten");
  const parsed = parseLog(new Uint8Array(readFileSync(own)));
  assert.equal(parsed.end, readFileSync(own).length, "no torn bytes are left");
  await b.sync.scan();
  for (const word of ["Base", "First", "Second", "Third"]) assert.match(b.text(), new RegExp(word));
  await a.stop();
  await b.sync.stop();
});

test("an append that lands but whose compaction fails still resolves, so the caller does not write it again", async () => {
  const folder = freshDir();
  const errors: string[] = [];
  const sync = new FolderSync({ folder, deviceId: "device-aaaa", watch: false, compactBytes: 1, onUpdates: () => undefined,
    onError: (error) => errors.push(String(error)) });
  await sync.start();
  await sync.append([typed("First.")]);
  let compactions = 0;
  (sync as unknown as { compact: () => Promise<void> }).compact = () => (compactions++, Promise.reject(new Error("compaction failed")));
  // Large enough to pass the compaction threshold.
  await sync.append([typed(`Second.${" ".repeat(4000)}`)]);
  assert.equal(compactions, 1);
  assert.match(errors.join("\n"), /compaction failed/);
  const rebuilt = new Y.Doc();
  for (const record of parseLog(new Uint8Array(readFileSync(join(folder, "device-aaaa.ylog")))).records) Y.applyUpdate(rebuilt, record);
  assert.match(rebuilt.getText("body").toString(), /Second\./);
  await sync.stop();
});

const textIn = (...updates: Uint8Array[]) => {
  const doc = new Y.Doc();
  for (const update of updates) Y.applyUpdate(doc, update);
  return doc.getText("body").toString();
};
const recordsOf = (path: string) => parseLog(new Uint8Array(readFileSync(path))).records;

test("the folder of a different script is refused and left as it was", async () => {
  const folder = freshDir();
  const first = typed("The first script.");
  for (const name of ["device-aaaa.ylog", "device-bbbb.ylog"]) {
    const log = join(folder, name);
    writeFileSync(log, logFile(first));
    const before = readFileSync(log);
    const a = watcher(folder);
    await assert.rejects(a.sync.start(typed("Another script.")), /belongs to a different script/);
    assert.deepEqual(readdirSync(folder), [name]);
    assert.deepEqual(readFileSync(log), before);
    await a.sync.stop();
    rmSync(log);
  }
  // A log whose first record has not arrived says nothing about whose it is.
  writeFileSync(join(folder, "device-bbbb.ylog"), logFile(first).subarray(0, 40));
  const early = watcher(folder);
  assert.deepEqual(await early.sync.start(typed("Another script.")), []);
  await early.sync.stop();
});

test("a Mac still on a different script does not mix it in, and the writer is told once", async () => {
  const folder = freshDir();
  const script = typed("Ours.");
  const a = watcher(folder);
  await a.sync.start(script);
  const stranger = join(folder, "device-bbbb.ylog");
  const theirs = typed("Theirs.");
  const log = logFile(theirs);
  writeFileSync(stranger, log.subarray(0, HEADER_BYTES));
  await a.sync.scan();
  writeFileSync(stranger, log);
  await a.sync.scan();
  writeFileSync(stranger, Buffer.concat([log, encodeRecords([typed("More of theirs. ", theirs)])]));
  writeFileSync(join(folder, "device-cccc.ylog"), logFile(typed("Also ", script)));
  await a.sync.scan();
  assert.equal(textIn(script, ...a.delivered), "Also Ours.");
  assert.equal(a.errors.length, 1);
  assert.match(a.errors[0]!, /device-bbbb\.ylog.*different script/);
  await a.sync.stop();
});

test("this device's own log is left alone when it can't be read at start", { skip: process.getuid?.() === 0 }, async () => {
  const folder = freshDir();
  const own = join(folder, "device-aaaa.ylog");
  const saved = typed("Saved.");
  writeFileSync(own, logFile(typed("Logged, never saved. ", saved)));
  const before = readFileSync(own);
  chmodSync(own, 0o000);
  await assert.rejects(watcher(folder).sync.start(saved), /could not read this Mac's own sync file, device-aaaa\.ylog/);
  chmodSync(own, 0o600);
  await assert.rejects(watcher(folder, { maxLogBytes: 40 }).sync.start(saved), /device-aaaa\.ylog.*larger than/);
  assert.deepEqual(readFileSync(own), before);
  const a = watcher(folder);
  assert.equal(textIn(saved, ...await a.sync.start(saved)), "Logged, never saved. Saved.");
  await a.sync.stop();
});

test("two Macs with the same device ID get each other's changes, and one takes a new ID", async () => {
  const script = typed("Script.");
  // A cloud client writes the other Mac's log over this one's. Both have written as many bytes.
  const folders = [freshDir(), freshDir()];
  const ids: string[] = [];
  const macs = folders.map((folder) => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, script, REMOTE);
    const sync = new FolderSync({ folder, deviceId: "device-same", watch: false, rescanMs: 60_000, onDeviceId: (id) => ids.push(id),
      onUpdates: (updates) => updates.forEach((update) => Y.applyUpdate(doc, update, REMOTE)) });
    return { doc, sync, async type(text: string) {
      const before = Y.encodeStateVector(doc);
      doc.getText("body").insert(0, text);
      await sync.append([Y.encodeStateAsUpdate(doc, before)]);
    } };
  });
  const [a, b] = macs as [typeof macs[0], typeof macs[0]];
  a.doc.clientID = 1001; b.doc.clientID = 1002;
  const [logA, logB] = folders.map((folder) => join(folder, "device-same.ylog")) as [string, string];
  await a.sync.start(script);
  copyFileSync(logA, logB);
  await b.sync.start(script);
  await a.type("One. ");
  await b.type("Two. ");
  assert.equal(readFileSync(logA).length, readFileSync(logB).length);
  copyFileSync(logB, logA);
  utimesSync(logA, 1, 1);
  await a.sync.scan();
  assert.equal(ids.length, 1);
  await a.type("Three. ");
  await a.sync.scan();
  assert.match(a.doc.getText("body").toString(), /Two\./);
  assert.deepEqual(recordsOf(logA), recordsOf(logB), "the other Mac's log is not written to again");
  copyFileSync(a.sync.ownLog, join(folders[1]!, `${ids[0]}.ylog`));
  await b.sync.scan();
  assert.equal(b.doc.getText("body").toString(), a.doc.getText("body").toString());
  assert.match(b.doc.getText("body").toString(), /One\./);

  // Both on one folder: an append on top of this Mac's own shows too.
  await appendRegular(a.sync.ownLog, encodeRecords([typed("Four. ", Y.encodeStateAsUpdate(b.doc))]));
  await a.type("Five. ");
  await a.sync.scan();
  assert.equal(ids.length, 2);
  for (const word of ["One", "Two", "Three", "Four", "Five"]) assert.match(a.doc.getText("body").toString(), new RegExp(word));
  await a.sync.stop();
  await b.sync.stop();
});

test("a log touched without a change keeps its device ID", async () => {
  const folder = freshDir();
  const ids: string[] = [];
  const a = new FolderSync({ folder, deviceId: "device-aaaa", watch: false, rescanMs: 60_000, onUpdates: () => undefined, onDeviceId: (id) => ids.push(id) });
  await a.start(typed("Script."));
  await a.append([typed("More. ")]);
  utimesSync(a.ownLog, 1, 1);
  await a.scan();
  await a.append([typed("And more. ")]);
  assert.deepEqual([ids, readdirSync(folder)], [[], ["device-aaaa.ylog"]]);
  await a.stop();
});

test("compaction drops deleted wording, as a saved file does", async () => {
  const folder = freshDir();
  const doc = new Y.Doc();
  const a = device(folder, "device-aaaa", doc, { compactBytes: 20_000 });
  await a.sync.start(Y.encodeStateAsUpdate(doc));
  // Track Changes writes a change's record again on every key.
  for (let key = 0; key < 200; key++) doc.getMap("changes").set("change", { text: "x".repeat(500), key });
  await a.sync.append([]);
  const size = readFileSync(join(folder, "device-aaaa.ylog")).length;
  assert.ok(size < 21_000, `the log is ${size} bytes`);
  await a.sync.stop();
});

test("a log replaced by an honest rename while it is read is read again, without a warning", async (t) => {
  const folder = freshDir();
  const a = watcher(folder);
  const script = typed("Ours.");
  await a.sync.start(script);
  const log = join(folder, "device-bbbb.ylog");
  const stillHere = (FolderSync.prototype as any).stillHere;
  let first = "";
  t.mock.method(FolderSync.prototype as any, "stillHere", async function (this: FolderSync, ...args: unknown[]) {
    const how = first;
    first = "";
    if (how === "renamed over") (writeFileSync(`${log}.tmp`, readFileSync(log)), renameSync(`${log}.tmp`, log));
    if (how === "missing for a moment") rmSync(log);
    return stillHere.apply(this, args);
  });
  for (const how of ["renamed over", "missing for a moment"]) {
    const bytes = logFile(script, typed(`${how} `, script));
    writeFileSync(log, bytes);
    first = how;
    await a.sync.scan();
    if (how === "missing for a moment") {
      writeFileSync(log, bytes);
      await a.sync.scan();
    }
    assert.match(textIn(script, ...a.delivered), new RegExp(how));
  }
  assert.deepEqual(a.errors, []);
  await a.sync.stop();
});
