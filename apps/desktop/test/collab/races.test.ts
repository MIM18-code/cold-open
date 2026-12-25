// Races that random sessions (fuzz.test.ts) once lost, each as the few steps that matter.
import { advance, begin, chance } from "./world.ts";

import assert from "node:assert/strict";
import { after, test } from "node:test";
import { changeScriptNote, moveScene, scriptNotes } from "@screenplay/engine";
import { play, SCRIPT } from "./plan.ts";
import { checkAgreement, checkPresence, lines, relay, Room, type Peer } from "./room.ts";

after(() => relay.close());

function meet(writers: number, run: (room: Room, ...peers: Peer[]) => void): void {
  begin(1);
  const room = new Room(SCRIPT, { writers, pick: chance(2) });
  try { run(room, ...room.peers); } finally { room.close(); }
}
const type = ({ session }: Peer, id: string, offset: number, text: string) =>
  [...text].forEach((letter, i) => session.edit(() => session.doc.insertText(id, offset + i, letter)));

test("after a dropped connection everyone sees each other again at once", () => meet(3, (room, ana, ben) => {
  ana.wire.cut();
  room.settle();
  assert.deepEqual(ana.sees, ["Ben", "Cleo"]);
  assert.deepEqual(ben.sees, ["Ana", "Cleo"]);
  const reader = room.join(true);
  room.settle();
  // The relay hears of the old connection only after the new one is up.
  for (const { wire } of [ben, reader]) wire.cut({ relayHears: 5_000 });
  room.settle();
  checkPresence(room);
}));

test("a restarted relay passes on an edit that came before the script it was made in", () => meet(2, (room, ana, ben) => {
  room.restartRelay();
  for (const { wire } of [ana, ben]) wire.carry("down");
  advance(2_000);
  // Both are connected again, and the relay knows neither script yet.
  for (const { wire } of [ana, ben]) { wire.carry("up"); wire.carry("down", 1); }
  ana.wire.carry("up");
  type(ben, "a1", 0, "Dry ");
  ben.wire.carry("up");
  room.settle();
  assert.match(lines(ana.doc)[2]!, /^action:Dry Hay falls/);
  checkAgreement(room);
}));

test("a note is on the same words for a writer who hears of a move and of a cut in the moved scene at once", () => meet(3, (room, ana, ben, cleo) => {
  const range = { from: { paragraphId: "a2", offset: 0 }, to: { paragraphId: "a2", offset: 12 } };
  ana.session.edit(() => changeScriptNote(ana.doc, null, { text: "Why?", author: "Ana", color: "" }, range));
  room.settle();
  ana.session.edit(() => moveScene(ana.doc, "h2", "h1"));
  ana.wire.carry("up");
  ben.wire.carry("down");
  ana.session.edit(() => ana.doc.deleteText("a2", 5, 7));
  room.settle();
  for (const { doc } of [ana, ben, cleo]) assert.deepEqual(scriptNotes(doc).map(({ state, from, to }) => [state, from?.offset, to?.offset]), [["anchored", 0, 5]]);
  checkAgreement(room);
}));

test("a stray copy that a writer deletes does not take the letters out of the line they are in", () => meet(2, (room, ana, ben) => {
  // Ana moves the scene Ben is typing in, and then the one his first letters were left in, before his copy puts them right.
  type(ben, "a2", 0, "xyz");
  ana.session.edit(() => moveScene(ana.doc, "h2", "h1"));
  ana.wire.carry("up");
  ben.wire.carry("up", 2);
  ana.wire.carry("down");
  ben.wire.carry("down");
  const stray = ana.doc.paragraphs().find(({ runs }) => runs.some(({ text }) => text.includes("xy")))!, text = stray.runs.map(({ text }) => text).join("");
  assert.notEqual(stray.id, "a2");
  ana.session.edit(() => moveScene(ana.doc, "h1", "h4"));
  ben.wire.carry("up");
  ana.wire.carry("down");
  assert.ok(lines(ana.doc).some((line) => line.startsWith("action:xyzMilk drips.")));
  ana.session.edit(() => ana.doc.deleteText(stray.id, text.indexOf("xy"), 2));
  room.settle();
  assert.ok(lines(ana.doc).some((line) => line.startsWith("action:xyzMilk drips.")));
  assert.equal(lines(ana.doc).filter((line) => line.includes("xy")).length, 1);
  checkAgreement(room);
}));

test("of several copies of a scene, two apps don't each keep one that the other takes out", () => play(6059, [
  ["cutText", 27637, 37963, 61734, 61437], ["backspace", 22204, 57607, 39731, 60952], ["moveScene", 64380, 60981, 53029, 7592], ["cut", 34665, 22397, 22647, 37295],
  ["moveLines", 23419, 61097, 55436, 19334], ["undo", 12863, 39954, 27512, 40479], ["moveScene", 32893, 48241, 44031, 46967], ["undo", 64832, 52807, 4649, 30977], ["undo", 7661, 40361, 57904, 22360],
]));
