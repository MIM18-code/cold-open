// A co-writing session as the app runs it: a window with the real CollabController and script editor joins a room, over a
// wire the test controls. Where carets are drawn and when they are sent, how long Join waits, and what the writer is told.
import { advance, begin, chance } from "./world.ts";

import assert from "node:assert/strict";
import { after, test } from "node:test";
import { ScreenplayDoc } from "@screenplay/engine";
import { createRelay } from "@screenplay/relay";
import { deriveReadKey, deriveRoom, formatInvite, randomId } from "@screenplay/relay/protocol";
import { openEditor } from "./page.ts";
import { SCRIPT } from "./plan.ts";
import { relay, Room } from "./room.ts";
import { Wire } from "./wire.ts";
import * as Y from "yjs";

after(() => relay.close());

/** A window of the app that is not in a session yet, with the invite to this room. */
async function openWindow({ room, key }: { room: string; key: string }, on = relay) {
  const { App } = await import("../../src/renderer/core/app.ts"), { CollabController } = await import("../../src/renderer/features/collab/controller.ts");
  const app = new App(), collab = new CollabController(app), wire = new Wire(() => on, room, key);
  const { editor, view } = await openEditor(app.session);
  app.setEditor(editor);
  const deactivate = collab.activate();
  return {
    app, collab, wire, editor, view,
    join() {
      globalThis.WebSocket = wire.WebSocket;
      return collab.join(formatInvite({ relay: "ws://relay.test", room, key, readOnly: false }));
    },
    /** The co-writers' carets as drawn: the line's ID and the offset in it. */
    get carets(): string[] {
      const { decorations } = editor as unknown as { decorations: { find(from: undefined, to: undefined, is: (spec: { source?: string }) => boolean): { from: number }[] } };
      return decorations.find(undefined, undefined, ({ source }) => source === "editor:cursors").map(({ from }) => {
        const at = view.state.doc.resolve(from);
        return `${at.parent.attrs.id} ${at.parentOffset}`;
      });
    },
    async close() { await collab.stop(); deactivate(); editor.destroy(); },
  };
}

/** Time passes, and what is sent over these wires arrives. */
async function pass(ms: number, ...wires: Wire[]): Promise<void> {
  for (let t = 0; t < ms; t += 20) {
    for (const wire of wires) wire.carry("up");
    for (const wire of wires) wire.carry("down");
    advance(20);
    // The app's promises settle.
    for (let i = 0; i < 5; i++) await null;
  }
}

type Window = Awaited<ReturnType<typeof openWindow>>;

/** A Join that has just begun to connect. What it says in the end, or "joined", is empty while it waits. */
async function joining(window: Window): Promise<{ says: string }> {
  const outcome = { says: "" };
  void window.join().then(() => (outcome.says = "joined"), (error: Error) => (outcome.says = error.message));
  // Join checks the key before it connects, which takes a real moment and no virtual time.
  while (window.collab.state.mode === "idle") await new Promise((resolve) => setImmediate(resolve));
  return outcome;
}

/** Ana shares a script from a plain client, and Ben joins in a window. */
async function together(run: (ana: Room["peers"][0], ben: Window, wires: [Wire, Wire], room: Room) => Promise<void>) {
  begin(1);
  const room = new Room(SCRIPT, { writers: 1, pick: chance(2) }), ana = room.peers[0]!, ben = await openWindow(room.keys);
  const wires: [Wire, Wire] = [ana.wire, ben.wire];
  try {
    await joining(ben);
    await pass(200, ...wires);
    assert.equal(ben.collab.state.status, "connected");
    await run(ana, ben, wires, room);
  } finally {
    await ben.close();
    room.close();
  }
}
const at = (paragraphId: string, offset: number) => ({ anchor: { paragraphId, offset }, head: { paragraphId, offset } });

test("a writer's caret goes out after its text, once, and only when it is somewhere else", () => together(async (ana, ben, wires) => {
  const id = ben.collab.state.participants[0]!.clientId, heard: string[] = [];
  ana.doc.ydoc.on("update", (_update, origin) => { if (origin === ana.client) heard.push("text"); });
  ana.awareness.on("update", ({ added, updated }: { added: number[]; updated: number[] }) => {
    if (![...added, ...updated].includes(id)) return;
    const { cursor } = ana.awareness.getStates().get(id)!;
    heard.push(cursor && `${cursor.head.paragraphId} ${cursor.head.offset}`);
  });
  const hears = async (expected: (string | null)[], what: string) => {
    await pass(100, ...wires);
    assert.deepEqual(heard.splice(0), expected, what);
  };
  ben.editor.setSelection({ paragraphId: "a1", offset: 3 });
  await hears(["a1 3"], "a click");
  ben.view.type("x");
  await hears(["text", "a1 4"], "a letter");
  ben.view.key("Enter");
  await hears(["text", `${ben.editor.currentParagraphId()} 0`], "Return");
  ben.editor.setSelection({ paragraphId: "a2", offset: 4 });
  await hears(["a2 4"], "another click");
  ana.session.edit(() => ana.doc.insertText("a2", 8, "x"));
  await hears([], "a co-writer's letter after the caret");
  ana.session.edit(() => ana.doc.insertText("a2", 0, "x"));
  await hears(["a2 5"], "a co-writer's letter before the caret");
  ben.app.setEditor(null);
  await hears([null], "another view");
}));

for (const isOlder of [false, true]) test(`a co-writer's caret is drawn in its text, which arrives ${isOlder ? "after it, as from beta 43" : "before it"}`, () => together(async (ana, ben, wires) => {
  let gap = 0;
  const edit = async (change: () => void, paragraphId: string, offset: number) => {
    const move = () => ana.awareness.setLocalStateField("cursor", at(paragraphId, offset));
    const [first, second] = isOlder ? [move, change] : [change, move];
    first();
    if (gap) await pass(gap, ...wires);
    second();
    await pass(100, ...wires);
    assert.deepEqual(ben.carets, [`${paragraphId} ${offset}`]);
  };
  await edit(() => {}, "a1", 3);
  for (gap of [0, 400]) {
    await edit(() => ana.doc.insertText("a1", 3, "x"), "a1", 4);
    await edit(() => ana.doc.deleteText("a1", 3, 1), "a1", 3);
    await edit(() => ana.doc.insertParagraph(3, { id: `new ${gap}`, type: "action" }), `new ${gap}`, 0);
    await edit(() => {}, "a1", 3);
  }
}));

test("a co-writer's caret is right again when a composition here ends that held their text back", () => together(async (ana, ben, wires) => {
  ben.editor.setSelection({ paragraphId: "a2", offset: 0 });
  ben.view.compose("n");
  ana.session.edit(() => ana.doc.insertText("a1", 3, "xyz"));
  ana.awareness.setLocalStateField("cursor", at("a1", 6));
  await pass(200, ...wires);
  ben.view.compose("ni");
  ben.view.endComposition();
  await pass(100, ...wires);
  assert.deepEqual(ben.carets, ["a1 6"]);
}));

test("a co-writer's caret stays in its place while this writer types and clicks, and goes when they leave the script", () => together(async (ana, ben, wires) => {
  ana.awareness.setLocalStateField("cursor", at("a1", 4));
  await pass(100, ...wires);
  ben.editor.setSelection({ paragraphId: "a1", offset: 0 });
  // Ana does not answer: her connection is slow.
  for (const [i, letter] of [..."Dry "].entries()) {
    ben.view.type(letter);
    await pass(100, ben.wire);
    assert.deepEqual(ben.carets, [`a1 ${5 + i}`]);
  }
  ben.editor.setSelection({ paragraphId: "a2", offset: 0 });
  await pass(100, ben.wire);
  assert.deepEqual(ben.carets, ["a1 8"]);
  ana.awareness.setLocalStateField("cursor", null);
  await pass(100, ...wires);
  assert.deepEqual(ben.carets, []);
}));

test("after a lost connection, a co-writer's caret is drawn in a line that was started meanwhile", () => together(async (ana, ben, wires) => {
  for (const [away, id] of [[ana, "new 1"], [ben, "new 2"]] as const) {
    away.wire.cut();
    await pass(1000, ...wires);
    ana.doc.insertParagraph(3, { id, type: "action", runs: [{ text: "Wind." }] });
    ana.awareness.setLocalStateField("cursor", at(id, 5));
    await pass(1000, ...wires);
    away.wire.restore();
    // A slow link: what the relay sends arrives in pieces, the carets well before the script.
    for (let i = 0; i < 100; i++) {
      away.wire.carry("up");
      away.wire.carry("down", 1);
      await pass(200, away === ana ? ben.wire : ana.wire);
    }
    assert.deepEqual(ben.carets, [`${id} 5`]);
  }
}));

test("Join waits for a script that is still arriving, but not for a relay that says nothing or a host who is gone", async () => {
  begin(1);
  const room = new Room(SCRIPT, { writers: 1, pick: chance(2) }), slow = await openWindow(room.keys), silent = await openWindow(room.keys);
  const late = await joining(slow), never = await joining(silent);
  // The connection opens and the relay speaks. The script is the next thing it sends.
  slow.wire.carry("up");
  slow.wire.carry("down", 2);
  await pass(16_000);
  assert.match(never.says, /^Could not reach the session/);
  await pass(60_000);
  assert.equal(late.says, "");
  await pass(200, slow.wire);
  assert.equal(late.says, "joined");
  for (const window of [slow, silent]) await window.close();
  room.close();

  const empty = relay.createRoom(), early = await openWindow(empty), alone = await joining(early);
  await pass(14_000, early.wire);
  assert.equal(alone.says, "");
  await pass(2_000, early.wire);
  assert.match(alone.says, /^Could not reach the session/);
  await early.close();
  relay.closeRoom(empty.room);
});

test("Join says why a relay turned it away, and takes a key that can only read as read-only", async (t) => {
  begin(1);
  const team = await createRelay({ allowClaim: true }), key = randomId();
  t.after(() => team.close());
  const reader = await openWindow({ room: await deriveRoom(key), key: await deriveReadKey(key) }, team), early = await joining(reader);
  await pass(16_000, reader.wire);
  assert.equal(early.says, "Could not join: the session is not open yet. Try again later.");
  await reader.close();

  // The invite lost its end, which said "access=read".
  const room = new Room(SCRIPT, { writers: 1, pick: chance(2) }), cut = await openWindow({ ...room.keys, key: room.keys.readKey }), joined = await joining(cut);
  await pass(200, room.peers[0]!.wire, cut.wire);
  assert.equal(joined.says, "joined");
  assert.ok(cut.collab.state.readOnly && cut.app.session.readOnly);
  await cut.close();
  room.close();
});

test("the host's name for the script does not replace the name this writer saved it under", () => together(async (ana, ben, wires) => {
  ben.app.session.markSaved("/x/My Copy.screenplay", "screenplay", "My Copy");
  ana.awareness.setLocalStateField("doc", { name: "Pilot" });
  await pass(100, ...wires);
  assert.deepEqual([ben.app.session.name, ben.app.session.dirty], ["My Copy", false]);
}));

test("a writer with a co-writer's color takes another, and tells them", () => together(async (ana, ben, wires) => {
  const me = () => ben.collab.state.participants[0]!;
  const { color, clientId } = me();
  // Someone with a lower client ID than any real one.
  const { awareness } = (ben.collab as unknown as { live: { awareness: Room["peers"][0]["awareness"] } }).live;
  awareness.states.set(1, { user: { name: "Cy", color } });
  awareness.emit("change", [{ added: [1], updated: [], removed: [] }, "remote"]);
  await pass(100, ...wires);
  assert.notEqual(me().color, color);
  assert.equal(ana.awareness.getStates().get(clientId)!.user.color, me().color);
  assert.equal(ben.collab.state.participants.find((person) => person.name === "Cy")!.color, color);
}));

test("a writer whose last changes did not get out hears it when the session ends", () => together(async (ana, ben, wires, room) => {
  await pass(2_000, ...wires);
  assert.equal(ben.collab.undelivered, false);
  ben.wire.cut();
  ben.view.type("x");
  await pass(1_000, ...wires);
  assert.equal(ben.collab.undelivered, true);
  relay.closeRoom(room.keys.room);
  ben.wire.restore();
  await pass(60_000, ben.wire);
  assert.deepEqual([ben.collab.state.mode, ben.app.activity[0]?.message], ["idle", "The host stopped sharing. The script stays open here. Your latest changes didn’t reach the other writers."]);
}));

test("a writer who comes back to a relay that has lost the session is told", () => together(async (ana, ben, wires, room) => {
  await pass(2_000, ...wires);
  ben.wire.cut();
  await pass(1_000, ...wires);
  room.restartRelay();
  ben.wire.restore();
  await pass(60_000, ben.wire);
  assert.equal(ben.collab.state.status, "connected");
  assert.match(ben.app.activity[0]?.message ?? "", /^The relay lost this session/);
}));

/** Two edits in a row by someone else, from the script as it is now. */
function twoEdits(doc: ScreenplayDoc): [Uint8Array, Uint8Array] {
  const copy = ScreenplayDoc.fromUpdate(Y.encodeStateAsUpdate(doc.ydoc)), updates: Uint8Array[] = [];
  copy.ydoc.clientID = 77;
  copy.ydoc.on("update", (update: Uint8Array) => updates.push(update));
  copy.insertText("a1", 0, "Dry. ");
  copy.insertText("a1", 5, "Hot. ");
  return updates as [Uint8Array, Uint8Array];
}

test("a writer whose script lacks something is told while connected, until it comes", () => together(async (ana, ben, wires) => {
  const [first, second] = twoEdits(ana.doc);
  ana.doc.applyUpdate(second, "folder");
  await pass(5_000, ...wires);
  assert.equal(ben.app.session.doc.isWaiting, true);
  assert.equal(ben.collab.state.incomplete, false, "it can still be on its way");
  await pass(6_000, ...wires);
  assert.deepEqual([ben.collab.state.status, ben.collab.state.incomplete], ["connected", true]);
  assert.match(ben.app.activity[0]?.message ?? "", /haven’t arrived, so this script is incomplete/);
  ben.view.type("x");
  await pass(1_000, ...wires);
  assert.equal(ben.app.activity.length, 1, "told once");
  ana.doc.applyUpdate(first, "folder");
  await pass(200, ...wires);
  assert.equal(ben.collab.state.incomplete, false);
  assert.match(ben.app.session.doc.body.toString(), /Dry\. Hot\. /);
  assert.equal(ben.app.session.doc.body.toString(), ana.text);
}));
