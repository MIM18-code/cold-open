// Races that random sessions (fuzz.test.ts) once lost, each as the few steps that matter.
import { advance, begin, chance } from "./world.ts";

import assert from "node:assert/strict";
import { after, test } from "node:test";
import { changeScriptNote, isOmitted, moveScene, moveSection, omitScene, plainText, scriptNotes, unomitScene } from "@screenplay/engine";
import { play, SCRIPT, Session } from "./plan.ts";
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

test("two writers restore one break and keep typing on that line when new lines arrive above and below", () => {
  for (const reverse of [false, true]) {
    begin(346);
    const room = new Room({ titlePage: [], paragraphs: [{ id: "p", type: "action", runs: [{ text: "Hello" }] }] },
      { writers: 2, readers: 1, pick: chance(2) });
    try {
      const a = room.writers[reverse ? 1 : 0]!, b = room.writers[reverse ? 0 : 1]!;
      a.session.edit(() => a.doc.deleteParagraph("p"));
      b.session.edit(() => b.doc.insertText("p", 5, " world"));
      room.settle();
      assert.equal(a.doc.body.toString(), " world");
      const id = a.doc.paragraphs()[0]!.id;
      b.session.undo.stopCapturing();
      a.session.edit(() => {
        a.doc.setType(id, "sceneHeading");
        a.doc.insertParagraph(0, { type: "action", runs: [{ text: "Before." }] });
        a.doc.insertParagraph(2, { type: "action", runs: [{ text: "After." }] });
        a.doc.insertText(id, 0, "Hello");
      });
      b.session.edit(() => b.doc.insertText(id, 6, "!"));
      const check = (suffix: string) => {
        room.settle();
        assert.deepEqual(lines(a.doc), ["action:Before.", "sceneHeading:Hello world" + suffix, "action:After."]);
        assert.equal(a.doc.paragraphs()[1]!.id, id);
        checkAgreement(room);
      };
      check("!");
      b.session.undo.undo(); check("");
      b.session.undo.redo(); check("!");
    } finally { room.close(); }
  }
});

test("undoing changes to adjacent omitted scenes keeps each scene's paragraph ID", () => {
  for (const seed of [1, 3]) {
    begin(seed);
    const room = new Room(SCRIPT, { writers: 3, pick: chance(seed ^ 0x2545f491) });
    try {
      const [ana, ben, cleo] = room.writers as [Peer, Peer, Peer];
      ben.session.edit(() => omitScene(ben.doc, "h1"));
      cleo.session.edit(() => omitScene(cleo.doc, "h2"));
      ben.wire.carry("up");
      cleo.session.undo.undo();
      ana.wire.carry("down");
      const omitted = ana.doc.paragraphs().find(isOmitted)!;
      ana.session.edit(() => unomitScene(ana.doc, omitted.id));
      ana.session.undo.undo();
      room.settle();
      assert.deepEqual(ana.doc.paragraphs().slice(1, 3), [omitted, SCRIPT.paragraphs.find(p => p.id === "h2")]);
      checkAgreement(room, false);
    } finally { room.close(); }
  }
});

test("a type change follows just the edited copy when a section move gives it back its original ID", () => meet(2, (room, a, b) => {
  const [ana, ben] = a.doc.ydoc.clientID > b.doc.ydoc.clientID ? [a, b] : [b, a];
  const session = new Session(room);
  ana.session.edit(() => moveScene(ana.doc, "h2", null));
  ben.session.edit(() => moveSection(ben.doc, "one", null));
  ben.session.undo.stopCapturing();
  ana.wire.carry("up");
  ben.wire.carry("down");
  const copies = () => ben.doc.paragraphs().filter(p => plainText(p.runs).startsWith("Milk drips."));
  const copy = copies()[1]!;
  assert.match(copy.id, /^y\d+-/);
  ana.session.edit(() => moveSection(ana.doc, "two", "one"));
  session.edit(ben, s => s.edit(() => s.doc.setType(copy.id, "dialogue")));
  room.settle();
  const check = (type: string) => {
    assert.equal(copies()[0]!.id, "a2");
    assert.deepEqual(copies().map(p => p.type), [type, "action"]);
    session.checkFormatting();
    checkAgreement(room, false);
  };
  check("dialogue");
  ben.session.undo.undo(); room.settle(); check("action");
  ben.session.undo.redo(); room.settle(); check("dialogue");
  // Simulate a leak without giving this field to the session. The same type on another line must still fail.
  room.peers[0]!.doc.setType("a1", "dialogue");
  assert.throws(() => session.checkFormatting(), /a line has a type or field/);
}));

test("of several copies of a scene, two apps don't each keep one that the other takes out", () => play(6059, [
  ["cutText", 27637, 37963, 61734, 61437], ["backspace", 22204, 57607, 39731, 60952], ["moveScene", 64380, 60981, 53029, 7592], ["cut", 34665, 22397, 22647, 37295],
  ["moveLines", 23419, 61097, 55436, 19334], ["undo", 12863, 39954, 27512, 40479], ["moveScene", 32893, 48241, 44031, 46967], ["undo", 64832, 52807, 4649, 30977], ["undo", 7661, 40361, 57904, 22360],
]));
