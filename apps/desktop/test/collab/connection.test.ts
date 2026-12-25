// What a writer's RelayClient knows of its connection: whether it is still there, whether everything typed has arrived,
// and whether the relay still has what it had.
import { advance, begin, chance } from "./world.ts";

import assert from "node:assert/strict";
import { after, test } from "node:test";
import { SCRIPT } from "./plan.ts";
import { checkAgreement, lines, relay, Room, type Peer } from "./room.ts";

after(() => relay.close());

function meet(writers: number, run: (room: Room, ...peers: Peer[]) => void): void {
  begin(1);
  const room = new Room(SCRIPT, { writers, pick: chance(2) });
  try { run(room, ...room.peers); } finally { room.close(); }
}
const type = ({ session }: Peer, text: string) => session.edit(() => session.doc.insertText("a1", 0, text));

/** Time passes for these peers, and what they send arrives. */
function pass(ms: number, ...peers: Peer[]): void {
  for (let t = 0; t < ms; t += 500) {
    for (const { wire } of peers) wire.carry("up");
    for (const { wire } of peers) wire.carry("down");
    advance(500);
  }
}

/** Every timer started while this runs waits at least a minute, as in windows that are covered. */
function covered(run: () => void): void {
  const { setTimeout, setInterval } = globalThis;
  const slow = (start: typeof setTimeout) => ((run: () => void, ms = 0) => start(run, Math.max(ms, 60_000))) as never;
  Object.assign(globalThis, { setTimeout: slow(setTimeout), setInterval: slow(setInterval as never) });
  try { run(); } finally { Object.assign(globalThis, { setTimeout, setInterval }); }
}

test("a connection that goes silent without closing is given up, and what was typed into it still arrives", () => meet(2, (room, ana, ben) => {
  pass(300_000, ana, ben);
  assert.equal(ana.client.status, "connected", "a quiet room is not a silent connection");
  ana.wire.cut({ writerHears: 200_000, relayHears: 45_000 });
  type(ana, "Dry ");
  pass(60_000, ana, ben);
  assert.equal(ana.client.status, "reconnecting");
  assert.ok(ana.client.undelivered);
  room.settle();
  assert.match(lines(ben.doc)[2]!, /^action:Dry /);
  checkAgreement(room);
}));

test("covered windows keep a good connection, notice a dead one, and stay in everyone's list", () => meet(2, (room, ana, ben) => covered(() => {
  const cleo = room.join(), dev = room.join();
  room.settle();
  for (let i = 0; i < 40; i++) {
    pass(5_000, ana, ben, cleo, dev);
    assert.deepEqual(ana.sees, ["Ben", "Cleo", "Dev"]);
    assert.equal(cleo.client.status, "connected");
  }
  // With only covered windows left the relay drops them in turn, and they say at once that they are still there.
  ana.client.destroy();
  ben.client.destroy();
  pass(300_000, ana, ben, cleo, dev);
  assert.deepEqual([cleo.client.status, dev.client.status, cleo.sees, dev.sees], ["connected", "connected", ["Dev"], ["Cleo"]]);
  cleo.wire.cut({ writerHears: 400_000, relayHears: 45_000 });
  pass(120_000, cleo, dev);
  assert.equal(cleo.client.status, "reconnecting");
})));

test("a writer knows whether everything typed has reached the relay", () => meet(2, (room, ana, ben) => {
  pass(2_000, ana, ben);
  assert.equal(ana.client.undelivered, false);
  type(ana, "Dry ");
  assert.ok(ana.client.undelivered);
  ana.wire.carry("up");
  assert.ok(ana.client.undelivered, "the relay has it, but has not said so");
  pass(2_000, ana, ben);
  assert.equal(ana.client.undelivered, false);
  assert.equal(ben.client.undelivered, false, "what others write is not Ben's to deliver");
  ana.awareness.setLocalStateField("cursor", { at: 1 });
  ana.wire.carry("up");
  type(ana, "So ");
  ana.wire.carry("down");
  assert.ok(ana.client.undelivered, "the presence that came back was older than the edit");
  pass(2_000, ana, ben);

  ana.wire.cut();
  pass(1_000, ana);
  assert.equal(ana.client.undelivered, false);
  type(ana, "Very ");
  pass(60_000, ana);
  assert.ok(ana.client.undelivered);
  ana.wire.restore();
  pass(60_000, ana, ben);
  assert.equal(ana.client.status, "connected");
  assert.equal(ana.client.undelivered, false);

  // The host stops sharing while Ana is away, and she finds out when she is back.
  ana.wire.cut();
  type(ana, "Not ");
  relay.closeRoom(room.keys.room);
  ana.wire.restore();
  pass(60_000, ana);
  assert.equal(ana.client.status, "ended");
  assert.ok(ana.client.undelivered);
}));

test("a read-only copy has nothing to deliver, whatever changes in it", () => meet(1, (room) => {
  const reader = room.join(true);
  reader.doc.ydoc.getMap("own").set("seen", true);
  assert.equal(reader.client.undelivered, false);
  reader.wire.carry("up");
  reader.wire.carry("down", 2);
  assert.equal(reader.client.undelivered, false, "nor when the relay asks for what it lacks");
  room.settle();
  reader.wire.cut();
  room.settle();
  assert.deepEqual([reader.client.status, reader.client.undelivered, reader.client.forgotten], ["connected", false, false]);
}));

for (const last of ["", "Dry "]) test(`a writer ${last ? "cut off in mid-word" : "who was away"} is told that the relay has lost what others wrote meanwhile`, () => meet(3, (room, ana, ben, cleo) => {
  pass(2_000, ana, ben, cleo);
  let told: boolean | undefined;
  ana.client.onStatus((status) => { if (status === "connected") told = ana.client.forgotten; });
  if (last) type(ana, last);
  ana.wire.cut();
  type(ben, "Lost ");
  pass(2_000, ana, ben);
  for (const peer of [ben, cleo]) { peer.client.destroy(); pass(500, peer); }
  room.restartRelay();
  ana.wire.restore();
  pass(60_000, ana);
  assert.doesNotMatch(lines(ana.doc)[2]!, /Lost /);
  assert.equal(told, true);

  // Nobody can have written anything while a relay restarts under a writer who is connected.
  room.restartRelay();
  pass(60_000, ana);
  assert.equal(ana.client.status, "connected");
  assert.equal(told, false);

  const dev = room.join();
  pass(2_000, ana, dev);
  ana.wire.cut();
  type(dev, "Kept ");
  pass(2_000, ana, dev);
  ana.wire.restore();
  pass(60_000, ana, dev);
  assert.match(lines(ana.doc)[2]!, /Kept /);
  assert.equal(told, false);
}));
