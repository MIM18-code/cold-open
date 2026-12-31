// Edits that arrive before one they build on, twice, late or never: what is passed on, and what a writer is told.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import * as Y from "yjs";

import { RelayClient, type RelayClientOptions } from "../src/client.ts";
import { createRelay, type Relay } from "../src/relay.ts";
import { isWaiting, passOn, watchMissing } from "../src/waiting.ts";

const relays: Relay[] = [], clients: RelayClient[] = [];
after(async () => {
  for (const client of clients) client.destroy();
  for (const relay of relays) await relay.close();
});

/** A room, and a way in that counts what each writer is sent. */
async function open(options: Parameters<typeof createRelay>[0] = {}) {
  const relay = await createRelay({ host: "127.0.0.1", port: 0, ...options }), { room, key } = relay.createRoom();
  relays.push(relay);
  const join = async (doc = new Y.Doc(), more: Partial<RelayClientOptions> = {}) => {
    const sizes: number[] = [], drop = { on: false };
    class Counting extends WebSocket {
      set onmessage(listener: ((event: MessageEvent) => void) | null) {
        super.onmessage = listener && ((event) => {
          // Sync step 2 and updates.
          const [type, step] = new Uint8Array(event.data as ArrayBuffer);
          if (type === 0 && step) sizes.push((event.data as ArrayBuffer).byteLength);
          if (!(type === 0 && step === 2 && drop.on)) listener.call(this, event);
        });
      }
      get onmessage() { return super.onmessage as ((event: MessageEvent) => void) | null; }
    }
    const client = new RelayClient({ relay: `ws://127.0.0.1:${relay.port}`, room, key, doc, maxBackoff: 200, WebSocket: Counting, ...more });
    clients.push(client);
    await client.whenSynced();
    return { client, doc, sizes, drop, text: () => doc.getText("body").toString() };
  };
  return { relay, room, key, join };
}
async function waitFor(check: () => boolean, what: string): Promise<void> {
  for (const start = Date.now(); !check();) {
    if (Date.now() - start > 5000) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Someone's edits, one update each, from the writer's own copy. */
function edits(...changes: ((text: Y.Text) => void)[]): Uint8Array[] {
  const doc = new Y.Doc(), updates: Uint8Array[] = [];
  doc.on("update", (update: Uint8Array) => updates.push(update));
  for (const change of changes) doc.transact(() => change(doc.getText("body")));
  return updates;
}
const BIG = 1024 * 1024;
const total = (sizes: number[]) => sizes.reduce((sum, size) => sum + size, 0);

test("a large edit that has to wait goes to each writer once, however much else is written meanwhile", async () => {
  const { join } = await open(), a = await join(), b = await join(), c = await join();
  const [first, second] = edits((text) => text.insert(0, "Rain."), (text) => text.insert(5, "x".repeat(BIG))) as [Uint8Array, Uint8Array];
  Y.applyUpdate(a.doc, second, "folder");
  await waitFor(() => isWaiting(b.doc) && isWaiting(c.doc), "the edit that waits");
  for (const peer of [a, b, c]) peer.sizes.length = 0;
  for (let i = 0; i < 5; i++) {
    b.doc.getText("other").insert(0, "0123456789");
    c.doc.getText("third").insert(0, "0123456789");
  }
  // The same again, as after a reconnection.
  Y.applyUpdate(b.doc, second, "folder");
  await waitFor(() => [a, b].every(({ doc }) => doc.getText("third").length === 50) && [a, c].every(({ doc }) => doc.getText("other").length === 50), "the small edits");
  for (const { sizes } of [a, b, c]) assert.ok(total(sizes) < 2000, `${total(sizes)} bytes for a few small edits`);
  Y.applyUpdate(c.doc, first, "folder");
  await waitFor(() => [a, b, c].every(({ doc, text }) => !isWaiting(doc) && text().length === BIG + 5), "the rest");
  for (const { sizes } of [a, b, c]) assert.ok(total(sizes) < 2000, `${total(sizes)} bytes in all`);
});

test("moved text is passed on in one piece, for those who have what this side is missing", () => {
  const [base, typed, moved] = edits((text) => text.insert(0, "Rain. Wind."), (text) => text.insert(5, "!"), (text) => {
    text.delete(0, 6);
    text.insert(text.length, "Rain.!");
  }) as [Uint8Array, Uint8Array, Uint8Array];
  const middle = new Y.Doc(), other = new Y.Doc(), seen: string[] = [];
  Y.applyUpdate(middle, base);
  Y.applyUpdate(other, Y.mergeUpdates([base, typed]));
  passOn(middle, (update) => {
    Y.applyUpdate(other, update);
    seen.push(other.getText("body").toString());
  });
  Y.applyUpdate(middle, moved);
  assert.ok(isWaiting(middle));
  assert.deepEqual(seen, [" Wind.Rain.!"]);
});

test("a writer who comes back does not make the relay send a waiting edit around again", async () => {
  const { join, relay, room } = await open(), a = await join(), b = await join();
  const [, second] = edits((text) => text.insert(0, "Rain."), (text) => text.insert(5, "x".repeat(BIG))) as [Uint8Array, Uint8Array];
  Y.applyUpdate(a.doc, second, "folder");
  await waitFor(() => isWaiting(b.doc), "the edit that waits");
  b.sizes.length = 0;
  for (let i = 0; i < 3; i++) await join(a.doc).then(({ client }) => client.destroy());
  a.doc.getText("other").insert(0, "Here.");
  await waitFor(() => b.doc.getText("other").length === 5, "a later edit");
  assert.ok(total(b.sizes) < 1000, `${total(b.sizes)} bytes`);
  assert.ok(relay && room);
});

test("what waits counts toward the size of a script", async () => {
  const { join } = await open({ maxDocBytes: 300_000 }), a = await join();
  const all = edits((text) => text.insert(0, "Rain."), ...Array.from({ length: 8 }, () => (text: Y.Text) => text.insert(text.length, "x".repeat(50_000))));
  for (const update of all.slice(1)) Y.applyUpdate(a.doc, update, "folder");
  await waitFor(() => a.client.status === "denied", "the relay to refuse more");
  assert.match(a.client.reason, /too large/);
});

test("an edit that got lost on its way is asked for", async () => {
  const { join } = await open(), a = await join(), b = await join(undefined, { missingTimeout: 500 }), told: boolean[] = [];
  b.client.onIncomplete((incomplete) => told.push(incomplete));
  b.drop.on = true;
  a.doc.getText("body").insert(0, "Rain.");
  await waitFor(() => b.sizes.length > 1, "the edit that gets lost");
  b.drop.on = false;
  a.doc.getText("body").insert(5, " Wind.");
  await waitFor(() => isWaiting(b.doc), "the edit after it");
  await waitFor(() => b.text() === "Rain. Wind.", "what was lost");
  assert.equal(b.client.forgotten, false);
  await pause(600);
  assert.deepEqual(told, [], "nothing to tell");
});

test("an edit the relay never got comes from whoever has it, however long it has been missing", async () => {
  const { join } = await open({ missingTimeout: 100 }), a = await join(), reader = await join(undefined, { readOnly: true, missingTimeout: 100 });
  let isLost = true, questions = 0;
  class Losing extends WebSocket {
    // Loses what this writer writes: updates and answers, not questions or presence.
    send(data: Uint8Array<ArrayBuffer>) { if (!(isLost && data[0] === 0 && data[1])) super.send(data); }
    set onmessage(listener: ((event: MessageEvent) => void) | null) {
      super.onmessage = listener && ((event) => {
        const [type, step] = new Uint8Array(event.data as ArrayBuffer);
        if (type === 0 && step === 0) questions++;
        listener.call(this, event);
      });
    }
  }
  const b = await join(undefined, { WebSocket: Losing });
  b.doc.getText("body").insert(0, "Rain.");
  const update = Y.encodeStateAsUpdate(b.doc);
  b.doc.getText("body").insert(5, " Wind.");
  // The later edit reaches the others another way. The writer who has both misses nothing, so that app never asks.
  Y.applyUpdate(a.doc, Y.diffUpdate(Y.encodeStateAsUpdate(b.doc), Y.encodeStateVectorFromUpdate(update)), "folder");
  await waitFor(() => reader.client.incomplete, "the reader to be told");
  assert.ok(questions >= 2, "on joining and once more");
  assert.ok(isWaiting(a.doc) && !isWaiting(b.doc));
  isLost = false;
  await waitFor(() => [a, reader].every(({ text }) => text() === "Rain. Wind."), "the missing edit");
  const asked = questions;
  await pause(800);
  assert.equal(questions, asked, "nothing more to ask");
});

test("asking again and again for a missing edit doesn't use up the room a script has", async () => {
  const { join } = await open({ maxDocBytes: 300_000, missingTimeout: 20 }), a = await join(), b = await join();
  for (let i = 0; i < 28; i++) a.doc.getText("other").insert(0, "x".repeat(10_000));
  const [, second] = edits((text) => text.insert(0, "Rain."), (text) => text.insert(5, "y".repeat(9000))) as [Uint8Array, Uint8Array];
  Y.applyUpdate(a.doc, second, "folder");
  await waitFor(() => isWaiting(b.doc), "the edit that waits");
  await pause(2000);
  assert.deepEqual([a, b].map(({ client }) => client.status), ["connected", "connected"]);
  // What really is too much is still refused.
  a.doc.getText("other").insert(0, "x".repeat(15_000));
  await waitFor(() => a.client.status === "denied", "the relay to refuse more");
});

test("a writer is told when an edit never comes, and again when it does", async () => {
  const { join } = await open(), a = await join(undefined, { missingTimeout: 200 }), b = await join(undefined, { missingTimeout: 200 }), told: boolean[] = [];
  b.client.onIncomplete((incomplete) => told.push(incomplete));
  const [first, second] = edits((text) => text.insert(0, "Rain."), (text) => text.insert(5, " Wind.")) as [Uint8Array, Uint8Array];
  Y.applyUpdate(a.doc, second, "folder");
  await waitFor(() => b.client.incomplete && a.client.incomplete, "both to be told");
  assert.equal(b.client.status, "connected");
  // Writing goes on meanwhile.
  b.doc.getText("other").insert(0, "Here.");
  await waitFor(() => a.doc.getText("other").length === 5, "an edit meanwhile");
  assert.deepEqual(told, [true]);
  Y.applyUpdate(a.doc, first, "folder");
  await waitFor(() => !b.client.incomplete && !a.client.incomplete, "both to be complete");
  assert.deepEqual(told, [true, false]);
  assert.equal(b.text(), "Rain. Wind.");
});

test("someone who joins while an edit is missing gets the rest and is told", async () => {
  const { join } = await open(), a = await join();
  const [first, second] = edits((text) => text.insert(0, "Rain."), (text) => text.insert(5, " Wind.")) as [Uint8Array, Uint8Array];
  Y.applyUpdate(a.doc, second, "folder");
  a.doc.getText("other").insert(0, "Here.");
  const late = await join(undefined, { missingTimeout: 100, readOnly: true });
  await waitFor(() => late.client.incomplete, "the reader to be told");
  assert.equal(late.doc.getText("other").toString(), "Here.");
  late.client.destroy();
  assert.equal(late.client.incomplete, false, "nothing is known after leaving");
  const other = await join(undefined, { missingTimeout: 100 });
  Y.applyUpdate(a.doc, first, "folder");
  await waitFor(() => other.text() === "Rain. Wind.", "the rest");
});

test("the wait for a missing edit starts over for the next one", async () => {
  const doc = new Y.Doc(), told: (boolean | "ask")[] = [];
  const all = edits((text) => text.insert(0, "a"), (text) => text.insert(1, "b"), (text) => text.insert(2, "c"), (text) => text.insert(3, "d"));
  const stop = watchMissing(doc, 100, (missing) => told.push(missing), () => told.push("ask"));
  Y.applyUpdate(doc, all[1]!);
  await pause(50);
  assert.deepEqual(told, ["ask"]);
  Y.applyUpdate(doc, all[0]!);
  await pause(120);
  assert.deepEqual(told, ["ask"], "it came in time");
  Y.applyUpdate(doc, all[3]!);
  await waitFor(() => told.length === 3, "the next one");
  stop();
  assert.deepEqual(told, ["ask", "ask", true, false]);
});

test("what stays missing is asked for again, slowly", async () => {
  const doc = new Y.Doc(), told: (boolean | "ask")[] = [], all = edits((text) => text.insert(0, "a"), (text) => text.insert(1, "b"));
  const stop = watchMissing(doc, 50, (missing) => told.push(missing), () => told.push("ask"));
  Y.applyUpdate(doc, all[1]!);
  await pause(250);
  assert.deepEqual(told, ["ask", true]);
  await waitFor(() => told.length === 4, "two more questions");
  Y.applyUpdate(doc, all[0]!);
  await pause(400);
  assert.deepEqual(told, ["ask", true, "ask", "ask", false]);
  stop();
});

/** Repeatable random numbers. */
function chance(seed: number): (n: number) => number {
  let state = seed;
  return (n) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * n | 0;
  };
}

test("random edits in any order: the other side always has what this one has, and gets each piece once", () => {
  for (let seed = 1; seed <= 400; seed++) {
    const pick = chance(seed), writers = [1, 2, 3].map((id) => { const doc = new Y.Doc(); doc.clientID = id; return doc; }), here = new Y.Doc(), there = new Y.Doc();
    here.clientID = 10;
    there.clientID = 11;
    const updates: Uint8Array[] = [], sent: Uint8Array[] = [], inbox: Uint8Array[] = [];
    for (const doc of writers) doc.on("update", (update: Uint8Array, origin: unknown) => void (origin !== "remote" && updates.push(update)));
    const write = (doc: Y.Doc) => {
      const text = doc.getText("body");
      if (text.length && !pick(3)) return text.delete(pick(text.length), 1);
      if (!pick(6)) return void doc.getMap("meta").set("page", pick(100));
      // Mostly on from where this writer was, which Yjs joins into one item.
      text.insert(pick(3) ? text.length : pick(text.length + 1), "abcdef".slice(pick(5)));
    };
    for (let i = 0; i < 30; i++) {
      const doc = writers[pick(3)]!;
      write(doc);
      if (!pick(4)) Y.applyUpdate(writers[pick(3)]!, Y.encodeStateAsUpdate(doc), "remote");
    }
    // Some of it is here and there before they are connected.
    for (const update of updates.filter(() => !pick(5))) Y.applyUpdate(here, update);
    Y.applyUpdate(there, Y.encodeStateAsUpdate(here), "here");
    passOn(here, (update) => { sent.push(update); Y.applyUpdate(there, update, "here"); }, (origin) => origin === "there");
    passOn(there, (update) => inbox.push(update), (origin) => origin === "here");
    const state = (doc: Y.Doc) => {
      // Yjs can go on holding back edits that have all they need. Read into another copy, they come out.
      const copy = new Y.Doc();
      Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
      return { text: copy.getText("body").toString(), page: copy.getMap("meta").get("page"), clock: [...Y.decodeStateVector(Y.encodeStateVector(copy))].sort(([a], [b]) => a - b), isWaiting: isWaiting(copy) };
    };
    const queue = updates.flatMap((update) => pick(4) ? [update] : [update, update]);
    while (queue.length) {
      const next = queue.splice(pick(queue.length), 1 + pick(2));
      if (pick(5)) here.transact(() => { for (const update of next) Y.applyUpdate(here, update); });
      else for (const update of next) Y.applyUpdate(there, update);
      if (!pick(6)) write(here);
      while (inbox.length) Y.applyUpdate(here, inbox.shift()!, "there");
      assert.deepEqual(state(there), state(here), `seed ${seed}`);
    }
    const seen = new Set<string>();
    for (const update of sent) for (const struct of Y.decodeUpdate(update).structs) if (!(struct instanceof Y.Skip))
      for (let clock = struct.id.clock; clock < struct.id.clock + struct.length; clock++) {
        const id = `${struct.id.client}:${clock}`;
        assert.ok(!seen.has(id), `seed ${seed}: ${id} was sent twice`);
        seen.add(id);
      }
    const all = new Y.Doc();
    for (const doc of [...writers, here]) Y.applyUpdate(all, Y.encodeStateAsUpdate(doc));
    Y.applyUpdate(there, Y.encodeStateAsUpdate(here));
    assert.equal(there.getText("body").toString(), all.getText("body").toString(), `seed ${seed}: everything arrived`);
  }
});
