// The renderer side of folder sync, against a fake main process: what the window sends to the log while folder
// sync starts, and the state it shows when it moves from one document to the next.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";
import * as Y from "yjs";

import { SYNC } from "../src/shared/channels/sync.ts";
import { DocumentSession } from "../src/renderer/core/session.ts";

type Handler = (...args: any[]) => unknown;

const handlers = new Map<string, Handler>();
/** What the main process sends to the window, by channel: every client made so far listens. */
const listeners = new Map<string, Handler[]>();
const emit = (channel: string, ...args: unknown[]) => listeners.get(channel)?.forEach((listener) => listener(...args));
(globalThis as any).window = {
  desktop: {
    invoke: async (channel: string, ...args: unknown[]) => handlers.get(channel)?.(...args),
    on: (channel: string, listener: Handler) => {
      listeners.set(channel, [...(listeners.get(channel) ?? []), listener]);
      return () => undefined;
    },
    spelling: { isMisspelled: () => false, suggestions: () => [], addToDictionary: () => undefined },
    platform: "darwin",
  },
};
// Loaded by URL after the fake bridge exists; the renderer module reads window.desktop when it loads.
const { FolderSyncClient } = await import(new URL("../src/renderer/features/collab/folder.ts", import.meta.url).href);

function savedSession(path: string, text: string): DocumentSession {
  const session = DocumentSession.untitled();
  const id = session.doc.toScript().paragraphs[0]!.id;
  session.edit(() => session.doc.insertText(id, 0, text));
  session.markSaved(path, "screenplay", "Draft");
  return session;
}

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("Timed out waiting for folder sync.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("changes typed while folder sync starts still reach the log", async () => {
  const session = savedSession("/scripts/Draft.screenplay", "INT. LAB - NIGHT");
  const app = { session, toast: () => undefined };
  const id = session.doc.toScript().paragraphs[0]!.id;
  let started: Uint8Array | null = null;
  const appended: Uint8Array[] = [];
  handlers.set(SYNC.folderEnabled, () => true);
  handlers.set(SYNC.folderStart, async (_path: string, state: Uint8Array) => {
    started = state;
    // The writer keeps typing while the main process creates the folder and reads the other logs.
    session.edit(() => session.doc.insertText(id, 16, " - LATER"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { folder: "/scripts/Draft.screenplay-sync", deviceId: "device-aaaa", subscription: "sub-1", updates: [] };
  });
  handlers.set(SYNC.folderAppend, (_path: string, _subscription: string, update: Uint8Array) => void appended.push(update));
  handlers.set(SYNC.folderStop, () => undefined);

  const client = new FolderSyncClient(app, () => undefined);
  client.watch(session);
  // Poll rather than sleep a fixed time: under a loaded test run the start can take longer than a few ticks.
  await until(() => client.state.active);
  const before = appended.length;
  session.edit(() => session.doc.insertText(id, 0, "1. "));
  await until(() => appended.length > before);

  // Another device rebuilds the script from the log alone.
  const other = new Y.Doc();
  Y.applyUpdate(other, started!);
  for (const update of appended) Y.applyUpdate(other, update);
  assert.equal(other.getText("body").toString(), session.doc.ydoc.getText("body").toString());
  await client.stop();
});

test("moving to another synced document shows folder sync as on, whichever reply comes first", async () => {
  const first = savedSession("/scripts/One.screenplay", "ONE");
  const second = savedSession("/scripts/Two.screenplay", "TWO");
  const app = { session: first, toast: () => undefined };
  handlers.set(SYNC.folderEnabled, () => true);
  handlers.set(SYNC.folderStart, async (path: string) => ({ folder: `${path}-sync`, deviceId: "device-aaaa", subscription: path, updates: [] }));
  handlers.set(SYNC.folderAppend, () => undefined);
  // Stopping the old document's sync is slow (it flushes to disk); starting the new one is quick.
  handlers.set(SYNC.folderStop, () => new Promise((resolve) => setTimeout(resolve, 40)));

  const client = new FolderSyncClient(app, () => undefined);
  client.watch(first);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(client.state.folder, "/scripts/One.screenplay-sync");
  app.session = second;
  client.watch(second);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(client.state.active, true);
  assert.equal(client.state.folder, "/scripts/Two.screenplay-sync");
  await client.stop();
});

test("Revert while folder sync starts keeps the reverted document synced", async () => {
  const path = "/scripts/Revert.screenplay";
  const original = savedSession(path, "ORIGINAL");
  const app = { session: original, toast: () => undefined };
  // A stand-in for the main process: subscriptions by ID; appends and stops must name a live one.
  const live = new Map<string, string>();
  const accepted: Uint8Array[] = [];
  let starts = 0;
  handlers.set(SYNC.folderEnabled, () => true);
  handlers.set(SYNC.folderStart, async (startPath: string) => {
    const subscription = `sub-${++starts}`;
    live.set(subscription, startPath);
    // The first startup (the document before Revert) is slow; the reverted document's is quick.
    await new Promise((resolve) => setTimeout(resolve, starts === 1 ? 40 : 5));
    return { folder: `${startPath}-sync`, deviceId: "device-aaaa", subscription, updates: [] };
  });
  handlers.set(SYNC.folderAppend, (appendPath: string, subscription: unknown, update: unknown) => {
    if (typeof subscription === "string" && live.get(subscription) === appendPath && update instanceof Uint8Array) accepted.push(update);
  });
  handlers.set(SYNC.folderStop, (stopPath: string, subscription?: string) => {
    for (const [id, held] of [...live]) if (held === stopPath && (subscription === undefined || id === subscription)) live.delete(id);
  });

  const client = new FolderSyncClient(app, () => undefined);
  client.watch(original);
  await new Promise((resolve) => setTimeout(resolve, 10));
  // Revert: a new session for the same file replaces the window's document.
  const reverted = savedSession(path, "REVERTED");
  app.session = reverted;
  client.watch(reverted);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(client.state.active, true);
  assert.deepEqual([...live.keys()], ["sub-2"]);
  const id = reverted.doc.toScript().paragraphs[0]!.id;
  reverted.edit(() => reverted.doc.insertText(id, 0, "AFTER "));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(accepted.length, 1);
  await client.stop();
  assert.equal(live.size, 0);
});


test("failed local appends remain visible and retry sends the complete current draft", async () => {
  const session = savedSession("/scripts/Retry.screenplay", "INT. LAB - NIGHT");
  const app = { session, toast: () => undefined };
  const snapshots: Uint8Array[] = [];
  handlers.set(SYNC.folderEnabled, () => true);
  handlers.set(SYNC.folderStart, (_path: string, state: Uint8Array) => { snapshots.push(state); return { folder:"/scripts/Retry.screenplay-sync", subscription:`sub-${snapshots.length}`, deviceId:"test", updates:[] }; });
  handlers.set(SYNC.folderStop, () => undefined);
  handlers.set(SYNC.folderAppend, () => { throw new Error("disk unavailable"); });
  const client = new FolderSyncClient(app, () => undefined); client.watch(session);
  await new Promise(r => setTimeout(r, 10));
  const id = session.doc.paragraphs()[0]!.id;
  session.edit(() => session.doc.insertText(id, 0, "LATER "));
  await new Promise(r => setTimeout(r, 10));
  assert.match(client.state.error ?? "", /disk unavailable/);
  handlers.set(SYNC.folderAppend, () => undefined);
  session.edit(() => session.doc.insertText(id, 0, "MUCH "));
  await new Promise(r => setTimeout(r, 10));
  assert.match(client.state.error ?? "", /disk unavailable/);
  await client.retry(session);
  assert.equal(client.state.error, null);
  const rebuilt = new Y.Doc(); Y.applyUpdate(rebuilt, snapshots.at(-1)!);
  assert.equal(rebuilt.getText("body").toString(), session.doc.ydoc.getText("body").toString());
  // Its folder is gone, and nothing but the folder had turned sync on.
  handlers.set(SYNC.folderEnabled, () => false);
  await client.retry(session);
  assert.deepEqual([client.state.active, snapshots.length], [true, 3]);
  await client.stop(); rebuilt.destroy(); session.destroy();
});

/** A change another device made to the same script, as the update its log would hold. */
function remoteEdit(session: DocumentSession, text: string): Uint8Array {
  const other = new Y.Doc();
  Y.applyUpdate(other, session.doc.encodeState());
  const before = Y.encodeStateVector(other);
  other.getText("body").insert(0, text);
  return Y.encodeStateAsUpdate(other, before);
}

// Not a Yjs update: it claims one client with two structs and then ends.
const GARBAGE = new Uint8Array([1, 2, 3]);

test("a record that is not a Yjs update does not stop the good changes that arrive with it", async () => {
  const path = "/scripts/Poisoned.screenplay";
  const session = savedSession(path, "INT. LAB - NIGHT");
  const app = { session, toast: () => undefined };
  handlers.set(SYNC.folderEnabled, () => true);
  handlers.set(SYNC.folderStart, () => ({ folder: `${path}-sync`, deviceId: "device-aaaa", subscription: "sub-poisoned", updates: [] }));
  handlers.set(SYNC.folderAppend, () => undefined);
  handlers.set(SYNC.folderStop, () => undefined);
  const client = new FolderSyncClient(app, () => undefined);
  client.watch(session);
  await until(() => client.state.active);

  // The main process has already moved past these records in the logs, so a batch dropped here is gone for good.
  const first = remoteEdit(session, "ONE ");
  emit(SYNC.folderUpdates, path, [first, GARBAGE, remoteEdit(session, "TWO ")]);
  const text = session.doc.ydoc.getText("body").toString();
  assert.ok(text.includes("ONE ") && text.includes("TWO "), text);
  assert.match(client.state.error ?? "", /skipped a change/);
  assert.equal(client.state.active, true);
  await client.stop();
});

test("an update that decodes but cannot be applied costs only itself", async () => {
  // The main process can only check that a record decodes. This one does, and names a parent that does not exist.
  const unappliable = new Uint8Array([1, 1, 7, 0, 132, 7, 10, 1, 120, 0]);
  assert.doesNotThrow(() => Y.decodeUpdate(unappliable));
  const path = "/scripts/Unappliable.screenplay";
  const session = savedSession(path, "INT. LAB - NIGHT");
  const app = { session, toast: () => undefined };
  handlers.set(SYNC.folderEnabled, () => true);
  handlers.set(SYNC.folderStart, () => ({ folder: `${path}-sync`, deviceId: "device-aaaa", subscription: "sub-unappliable", updates: [] }));
  handlers.set(SYNC.folderAppend, () => undefined);
  handlers.set(SYNC.folderStop, () => undefined);
  const client = new FolderSyncClient(app, () => undefined);
  client.watch(session);
  await until(() => client.state.active);
  emit(SYNC.folderUpdates, path, [unappliable, remoteEdit(session, "STILL ARRIVES ")]);
  assert.ok(session.doc.ydoc.getText("body").toString().includes("STILL ARRIVES "));
  assert.match(client.state.error ?? "", /skipped a change/);
  // The document still takes edits and encodes afterwards.
  const id = session.doc.toScript().paragraphs[0]!.id;
  session.edit(() => session.doc.insertText(id, 0, "1. "));
  assert.ok(session.doc.encodeState().length > 0);
  await client.stop();
});

test("folder sync still starts when the logs hold a record that is not a Yjs update", async () => {
  const path = "/scripts/PoisonedStart.screenplay";
  const session = savedSession(path, "INT. LAB - NIGHT");
  const app = { session, toast: () => undefined };
  handlers.set(SYNC.folderEnabled, () => true);
  handlers.set(SYNC.folderStart, () => ({
    folder: `${path}-sync`, deviceId: "device-aaaa", subscription: "sub-start",
    updates: [GARBAGE, remoteEdit(session, "FROM THE OTHER MAC ")],
  }));
  handlers.set(SYNC.folderAppend, () => undefined);
  handlers.set(SYNC.folderStop, () => undefined);
  const client = new FolderSyncClient(app, () => undefined);
  client.watch(session);
  await until(() => client.state.active || !!client.state.error);
  assert.equal(client.state.active, true, client.state.error ?? "");
  assert.ok(session.doc.ydoc.getText("body").toString().includes("FROM THE OTHER MAC "));
  await client.stop();
});

test("changes that arrive while folder sync starts are kept, and a start that failed keeps none", async () => {
  const path = "/scripts/Joining.screenplay";
  const session = savedSession(path, "INT. LAB - NIGHT");
  const app = { session, toast: () => undefined };
  const text = () => session.doc.ydoc.getText("body").toString();
  let fail = true;
  handlers.set(SYNC.folderEnabled, () => true);
  handlers.set(SYNC.folderStart, () => {
    // Another window types after the main process has put the reply together.
    emit(SYNC.folderUpdates, path, [remoteEdit(session, fail ? "ANOTHER SCRIPT " : "MEANWHILE ")]);
    if (fail) throw new Error("belongs to a different script");
    return { folder: `${path}-sync`, deviceId: "device-aaaa", subscription: "sub-joining", updates: [] };
  });
  handlers.set(SYNC.folderAppend, () => undefined);
  handlers.set(SYNC.folderStop, () => undefined);
  const client = new FolderSyncClient(app, () => undefined);
  client.watch(session);
  await until(() => !!client.state.error);
  // A Retry that fails too leaves the message up.
  await client.retry(session);
  assert.match(client.state.error ?? "", /different script/);
  fail = false;
  await client.retry(session);
  assert.equal(client.state.error, null);
  assert.match(text(), /MEANWHILE/);
  assert.doesNotMatch(text(), /ANOTHER SCRIPT/);
  await client.stop();
});

test("two starts at once for one script lose nothing that arrives meanwhile", async () => {
  const path = "/scripts/Twice.screenplay";
  const session = savedSession(path, "INT. LAB - NIGHT");
  const replies: (() => void)[] = [];
  handlers.set(SYNC.folderSet, () => undefined);
  handlers.set(SYNC.folderStart, () => new Promise((resolve) => {
    const subscription = `sub-${replies.length}`;
    replies.push(() => resolve({ folder: `${path}-sync`, deviceId: "device-aaaa", subscription, updates: [] }));
  }));
  handlers.set(SYNC.folderAppend, () => undefined);
  handlers.set(SYNC.folderStop, () => undefined);
  const client = new FolderSyncClient({ session, toast: () => undefined }, () => undefined);
  const both = [client.toggle(session), client.toggle(session)];
  await until(() => replies.length === 2);
  emit(SYNC.folderUpdates, path, [remoteEdit(session, "FIRST ")]);
  replies[0]!();
  await until(() => client.state.active);
  emit(SYNC.folderUpdates, path, [remoteEdit(session, "SECOND ")]);
  replies[1]!();
  await Promise.all(both);
  assert.match(session.doc.ydoc.getText("body").toString(), /SECOND FIRST |FIRST SECOND /);
  await client.stop();
});

test("Revert to Saved refuses while folder sync is on, since the edits would come straight back", async () => {
  // The file feature alone, with nothing behind its imports but the shared constants.
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL("../src/renderer/features/file/index.tsx", import.meta.url))], bundle: true, write: false, format: "iife", globalName: "file",
    plugins: [{ name: "alone", setup(b) {
      b.onResolve({ filter: /./ }, ({ path, kind }) => kind === "entry-point" || path.includes("/shared/") ? undefined : { path, namespace: "stub" });
      b.onLoad({ filter: /./, namespace: "stub" }, ({ path }) => ({ contents: `module.exports = stubs[${JSON.stringify(path.split("/").at(-1))}] ?? {}` }));
    } }],
  });
  const folder = { active: true }, asked: string[] = [];
  const session = { name: "Draft", path: "/scripts/Draft.screenplay" };
  const messageBox = ({ message }: { message: string }) => (asked.push(message), 1);
  const stubs = { "index.tsx": { collab: { state: { folder } } }, "platform.ts": { messageBox, isDesktop: true } };
  const { default: feature } = new Function("stubs", `${outputFiles[0]!.text}; return file;`)(stubs);
  const revert = feature.commands.find((command: { id: string }) => command.id === "file.revert");
  await assert.rejects(revert.run({ session }), /Folder sync has already shared these edits/);
  assert.deepEqual(asked, []);
  folder.active = false;
  await revert.run({ session });
  assert.equal(asked.length, 1);
});
