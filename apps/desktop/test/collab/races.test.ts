// Races that random sessions (fuzz.test.ts) once lost, each as the few steps that matter.
import { advance, begin, chance } from "./world.ts";

import assert from "node:assert/strict";
import { after, test } from "node:test";
import * as Y from "yjs";
import { changeScriptNote, isOmitted, moveParagraphs, moveScene, moveSection, omitScene, plainText, scriptNotes, setSceneColor, unomitScene } from "@screenplay/engine";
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

test("overlapping moves undone before syncing leave one heading with its original links and a third writer's edit", () => {
  for (const seed of [1, 2, 21]) for (const edit of ["color", "typing", "style"]) {
    begin(seed);
    const room = new Room(SCRIPT, { writers: 3, pick: chance(seed ^ 0x2545f491) });
    try {
      const [ana, ben, cleo] = room.writers as [Peer, Peer, Peer];
      ana.session.edit(() => moveScene(ana.doc, "h2", null));
      ben.session.edit(() => moveParagraphs(ben.doc, "d1", "h2", "c1"));
      cleo.session.edit(() => {
        if (edit === "color") setSceneColor(cleo.doc, "h2", "#E5484D");
        if (edit === "typing") cleo.doc.insertText("h2", 3, "!");
        if (edit === "style") cleo.doc.format("h2", 1, 4, { bold: true });
      });
      const expected = cleo.doc.paragraphs();
      ana.session.undo.undo();
      ben.session.undo.undo();
      // The first move can reach a writer before its Undo.
      if (seed % 3 === 0) { ana.wire.carry("up"); ben.wire.carry("down"); }
      if (seed % 3 === 1) { ben.wire.carry("up"); cleo.wire.carry("up"); ana.wire.carry("down"); }
      room.settle();
      checkAgreement(room, false);
      assert.deepEqual(ana.doc.paragraphs(), expected);
      const writer = seed % 2 ? ana : ben;
      writer.session.undo.redo();
      room.settle();
      writer.session.undo.undo();
      room.settle();
      checkAgreement(room, false);
      assert.deepEqual(writer.doc.paragraphs(), expected);
    } finally { room.close(); }
  }
});

test("typing and formatting after two Undos stay at the right offsets when the heading is reunited", () => {
  for (const seed of [1, 3, 21]) for (const style of [true, false]) {
    begin(seed);
    const room = new Room(SCRIPT, { writers: 3, pick: chance(seed ^ 0x2545f491) });
    try {
      const [ana, ben, cleo] = room.writers as [Peer, Peer, Peer];
      ana.session.edit(() => moveScene(ana.doc, "h2", null));
      ben.session.edit(() => moveParagraphs(ben.doc, "h2", "h2", "c1"));
      ana.session.undo.undo();
      ben.session.undo.undo();
      if (style) ana.session.edit(() => ana.doc.format("h2", 3, 6, { italic: true }));
      else {
        type(ana, "h2", 3, "!");
        type(ben, "h2", 8, "?");
      }
      const expected = ana.doc.paragraphs().map(p => p.id === "h2" && !style
        ? { ...p, runs: [{ text: plainText(p.runs).replace("DAIRY", "DAI?RY") }] } : p);
      ben.wire.carry("up"); cleo.wire.carry("up"); ana.wire.carry("down");
      room.settle();
      checkAgreement(room, false);
      assert.deepEqual(ana.doc.paragraphs(), expected);
    } finally { room.close(); }
  }
});

for (const at of ["no typing", "before the cut text", "after the cut text"]) test(`a scene inserted above a cut, ${at}, keeps the moved words once`, () => meet(2, (room, ana, ben) => {
  ana.session.edit(() => moveSection(ana.doc, "two", "one"));
  ana.wire.carry("up");
  ana.session.edit(() => moveScene(ana.doc, "h3", "h1"));

  // Ben cuts across two headings. The first move puts the end of the second heading before the first line break.
  ben.session.edit(() => ben.doc.deleteRange({ paragraphId: "h2", offset: 16 }, { paragraphId: "h3", offset: 10 }));
  ben.wire.carry("down");
  const suffix = "- NIGHT갈";
  assert.equal(ben.doc.body.toString().slice(0, ben.doc.lead()), suffix);
  const prefix = at === "no typing" ? "" : "A gust. ";
  if (prefix) ben.session.edit(() => ben.doc.insertText("a3", at === "before the cut text" ? 0 : suffix.length, prefix));
  ben.session.undo.stopCapturing();
  ben.session.edit(() => ben.doc.insertParagraph(0, { id: "new", type: "sceneHeading", runs: [{ text: "INT. NEW" }] }));
  room.settle();
  checkAgreement(room, true);
  assert.equal(ana.text.split(suffix).length - 1, 1);
  assert.equal(plainText(ana.doc.paragraph("new").runs), "INT. NEW");
  assert.equal(plainText(ana.doc.paragraph("a3").runs), prefix + "Dust settles.갉");

  const before = ana.doc.paragraphs();
  ben.session.undo.undo();
  room.settle();
  checkAgreement(room, true);
  assert.deepEqual(ana.doc.paragraphs(), before.slice(1));
  ben.session.undo.redo();
  room.settle();
  checkAgreement(room, true);
  assert.deepEqual(ana.doc.paragraphs(), before);
}));

test("undoing a cut keeps the restored line's type when the other writer deletes their copy (11105896)", () => meet(2, (room, ana, ben) => {
  const before = ben.doc.paragraphs();
  ben.session.edit(() => ben.doc.deleteParagraph("a4"));
  ana.session.edit(() => ana.doc.setType("a4", "dialogue"));
  ana.session.undo.undo();
  ana.wire.carry("up");
  ben.wire.carry("down");
  ben.session.undo.undo();
  ana.session.edit(() => ana.doc.deleteParagraph("a4"));
  room.settle();
  assert.deepEqual(ana.doc.paragraphs(), before);
  checkAgreement(room);
}));

test("an undone type change and an undone scene move keep the action and the new typing (12204986)", () => meet(3, (room, ana, ben, cleo) => {
  const action = ana.doc.paragraph("a2");
  ana.session.edit(() => moveSection(ana.doc, "two", "one"));
  cleo.session.edit(() => cleo.doc.setType("a2", "transition"));
  cleo.session.undo.undo();
  ben.session.edit(() => moveScene(ben.doc, "h2", null));
  type(ana, "h2", 3, " WEST");
  cleo.wire.carry("up");
  ben.wire.carry("down");
  ben.session.undo.undo();
  room.settle();
  assert.deepEqual(ana.doc.paragraph("a2"), action);
  assert.match(plainText(ana.doc.paragraph("h2").runs), /^EXT WEST\. DAIRY/);
  checkAgreement(room);
}));

test("undoing grouped line moves then their section closes the character cue's ID (11202844)", () => meet(2, (room, ana, ben) => {
  const session = new Session(room), before = ana.doc.paragraphs();
  ben.session.edit(() => moveSection(ben.doc, "one", null));
  ben.session.undo.stopCapturing();
  ben.session.edit(() => moveParagraphs(ben.doc, "h3", "h3", "c1"));
  ben.session.edit(() => moveParagraphs(ben.doc, "h3", "c1", "a4"));
  for (let round = 0; round < 2; round++) {
    if (round) { ben.session.undo.redo(); ben.session.undo.redo(); }
    ben.session.undo.undo();
    ben.session.undo.undo();
    room.settle();
    assert.deepEqual(ana.doc.paragraphs(), before);
    session.checkFormatting();
    checkAgreement(room);
  }
}));

test("a type change survives a move and its Undo received in one update (11500446)", () => meet(2, (room, ana, ben) => {
  ben.session.edit(() => ben.doc.setType("d1", "parenthetical"));
  // The old marker's deletion arrives first. Ana sees the new marker only after moving the line.
  ana.doc.applyUpdate(Y.encodeStateAsUpdate(ben.doc.ydoc, Y.encodeStateVector(ben.doc.ydoc)), "net");
  ana.session.edit(() => moveScene(ana.doc, "h1", null));
  ana.doc.applyUpdate(ben.doc.encodeState(), "net");
  ana.session.undo.undo();
  ben.doc.applyUpdate(ana.doc.encodeState(), "net");
  for (const step of ["edit", "undo", "redo"] as const) {
    if (step !== "edit") ben.session.undo[step]();
    room.settle();
    assert.equal(ana.doc.paragraph("d1").type, step === "undo" ? "dialogue" : "parenthetical");
    checkAgreement(room);
  }
}));

test("a line cut and restored while its new type is on its way keeps a type when the co-writer moves its scene and cuts it (82010531)", () => {
  // Without the cut, the moved copy still has the new type.
  for (const isCut of [true, false]) meet(2, (room, ana, ben) => {
    const session = new Session(room);
    for (const { wire } of [ana, ben]) wire.cut();
    session.edit(ben, s => s.edit(() => s.doc.insertText("a1", 0, "Dry ")));
    session.edit(ben, s => s.edit(() => s.doc.setType("a3", "dialogue")));
    // A sync folder brings the second edit first: the old type is gone and the new one waits.
    ana.doc.applyUpdate(room.written.at(-1)!.update, "folder");
    assert.ok(ana.doc.isWaiting);
    session.edit(ana, s => s.edit(() => s.doc.deleteParagraph("a3")));
    session.edit(ana, s => s.undo.undo(), true);
    assert.equal(ana.doc.paragraph("a3").type, "action");
    session.edit(ben, s => s.edit(() => void moveScene(s.doc, "h3", "h2")));
    if (isCut) session.edit(ben, s => s.edit(() => s.doc.deleteRange({ paragraphId: "h3", offset: 4 }, { paragraphId: "a3", offset: plainText(s.doc.paragraph("a3").runs).length })));
    room.settle();
    assert.deepEqual(ana.doc.paragraphs().filter(p => plainText(p.runs).startsWith("Dust settles.")).map(p => p.type), [isCut ? "action" : "dialogue"]);
    session.checkFormatting();
    checkAgreement(room, false);
  });
});

test("undoing a paste into a section leaves the co-writer's split outside its depth markers (12110793)", () => {
  for (const splitArrivesFirst of [false, true]) meet(2, (room, ana, ben) => {
    const title = plainText(ana.doc.paragraph("one").runs);
    ana.session.edit(() => {
      ana.doc.deleteText("one", 0, title.length);
      ana.doc.insertParagraphsAt({ paragraphId: "one", offset: 0 }, [{ id: "p", type: "parenthetical", runs: [{ text: "XY" }] }]);
    });
    ana.wire.carry("up");
    ben.wire.carry("down");
    ben.session.edit(() => ben.doc.splitParagraph("one", 1));
    const split = ben.doc.paragraphs()[1]!;
    if (splitArrivesFirst) { ben.wire.carry("up"); ana.wire.carry("down"); }
    ana.session.undo.undo();
    room.settle();
    assert.equal(ana.doc.paragraph("one").depth, 1);
    assert.deepEqual(ana.doc.paragraph(split.id), { ...split, runs: [{ text: title }] });
    checkAgreement(room);
  });
});

test("cutting text after a second move leaves it in the other visible copy", () => play(2369, [
  // Ben moves one of the two copies again, then cuts from it. Cleo has put its words back with their line.
  ["enter", 38825, 23076, 12248, 2705], ["wait", 47405, 39777, 20104, 51946],
  ["section", 25193, 60594, 59958, 14616], ["up", 7061, 9993, 12365, 47917],
  ["down", 7837, 21633, 33260, 43939], ["moveScene", 8973, 18725, 1933, 9489],
  ["moveScene", 53950, 27517, 44029, 21780], ["up", 4092, 25626, 23302, 12587],
  ["cutText", 64933, 53736, 65288, 14051], ["down", 7481, 29365, 32762, 26266],
  ["moveSection", 53358, 1800, 31259, 56492], ["join", 33599, 21260, 57889, 55463],
  ["type", 3150, 2830, 14450, 53240], ["undo", 26858, 55521, 13589, 18262],
  ["undo", 6398, 48695, 4255, 12686], ["up", 46628, 1276, 44419, 30758],
  ["moveScene", 15525, 10027, 30781, 42906], ["paste", 7482, 42062, 9821, 40491],
  ["paste", 814, 11786, 51676, 52275], ["down", 1129, 5401, 10252, 10364],
  ["cutText", 28145, 4527, 17152, 16203], ["enter", 38114, 60739, 29418, 13648],
  ["cutText", 62674, 26724, 36880, 50455],
]));

test("moving the survivor and withdrawing a second copy in one update keeps the uncut passage", () => play(735008, [
  ["section", 4632, 15081, 57679, 26891], ["moveScene", 23735, 53035, 53791, 2557],
  ["section", 10919, 46664, 38310, 3230], ["type", 61859, 27396, 56681, 2834],
  ["type", 21456, 48858, 31019, 13838], ["moveSection", 1064, 8726, 34089, 16993],
  ["paste", 4517, 36681, 22785, 47120], ["up", 3335, 14186, 9568, 2220],
  ["down", 3629, 61770, 20568, 15279], ["up", 25400, 12599, 57994, 63347],
  ["down", 47841, 4471, 60014, 24256], ["up", 10728, 53211, 40640, 50180],
  ["moveScene", 56653, 36939, 31172, 39119], ["wait", 5403, 65201, 48307, 17625],
  ["up", 50901, 20596, 31419, 27187], ["down", 51784, 2967, 35508, 61330],
  ["down", 38613, 26902, 10047, 11246], ["wait", 59783, 38062, 52670, 47036],
  ["down", 61516, 12880, 47456, 1252], ["wait", 28891, 1055, 50360, 18410],
  ["paste", 44477, 16764, 35515, 46493], ["up", 58229, 21190, 34025, 17821],
  ["cutText", 47401, 63119, 14206, 52211],
]));

test("two Undos keep the untouched words when a writer rewrote the other visible copy", () => play(756277, [
  ["type", 38740, 58377, 49144, 4312], ["moveLines", 23674, 56831, 35966, 1795],
  ["moveSection", 20865, 10533, 56976, 47397], ["undo", 9781, 45642, 42741, 53895],
  ["up", 16797, 42401, 22870, 15871], ["undo", 20715, 54749, 44529, 30266],
  ["join", 52064, 37101, 25959, 46561], ["down", 29745, 58602, 49844, 61369],
  ["replace", 13372, 31305, 32372, 44185],
]));

test("a cut pending on a restored scene prevents discarding the untouched copy", () => play(757960, [
  ["moveScene", 39692, 13674, 19871, 7597], ["moveScene", 60026, 49682, 37368, 19019],
  ["moveScene", 65355, 15389, 37064, 20294], ["join", 65210, 54979, 53205, 53168],
  ["up", 44708, 52978, 4634, 50498], ["down", 10950, 19485, 27072, 33226],
  ["cutText", 60634, 22077, 8480, 38711], ["undo", 14252, 50461, 2675, 16692],
]));

test("a later Undo cannot repeat a cut from one visible copy on the only one left", () => play(731566, [
  ["moveLines", 44702, 47657, 5269, 55953], ["up", 38642, 40694, 49971, 16644],
  ["moveScene", 19357, 43601, 8133, 63805], ["undo", 28130, 3901, 5817, 4613],
  ["up", 39703, 26783, 53650, 54857], ["down", 49233, 39151, 65136, 33649],
  ["cutText", 55521, 15569, 1437, 12655],
]));

test("of several copies of a scene, two apps don't each keep one that the other takes out", () => play(6059, [
  ["cutText", 27637, 37963, 61734, 61437], ["backspace", 22204, 57607, 39731, 60952], ["moveScene", 64380, 60981, 53029, 7592], ["cut", 34665, 22397, 22647, 37295],
  ["moveLines", 23419, 61097, 55436, 19334], ["undo", 12863, 39954, 27512, 40479], ["moveScene", 32893, 48241, 44031, 46967], ["undo", 64832, 52807, 4649, 30977], ["undo", 7661, 40361, 57904, 22360],
]));

test("a cut in one visible scene leaves the other copy's words after a third simultaneous move", () => play(35297, [
  ["paste", 21817, 14757, 24910, 34140], ["undo", 36505, 61389, 23369, 19776],
  ["moveScene", 43137, 8562, 43250, 10644], ["moveScene", 31006, 55731, 43805, 35286],
  ["moveScene", 16257, 10823, 60966, 18224], ["up", 59107, 14313, 65431, 4961],
  ["up", 28491, 9203, 42333, 50129], ["moveSection", 24064, 35189, 65061, 45955],
  ["down", 33415, 38603, 23557, 56003], ["scene", 16832, 30720, 35634, 30682],
  ["cutText", 47076, 8028, 3155, 47108],
]));

test("typing stays in its line when another writer moves a section containing the stranded text", () => play(38632, [
  ["enter", 58002, 17863, 51367, 63832], ["moveLines", 50387, 25575, 42763, 2914],
  ["paste", 35256, 12312, 42430, 37031], ["enter", 32035, 4002, 47987, 41233],
  ["enter", 63012, 58077, 10149, 60609], ["type", 18421, 52990, 26267, 45068],
  ["paste", 43335, 26684, 63031, 5507], ["synopsis", 22777, 49558, 26725, 35287],
  ["up", 28732, 10639, 912, 20993], ["unsection", 32122, 18105, 49528, 819],
  ["enter", 16388, 6360, 63092, 31509], ["moveScene", 41192, 48224, 57997, 56751],
  ["down", 43100, 9042, 43943, 10703], ["cutText", 29081, 24607, 10579, 28061],
  ["up", 8684, 50890, 52217, 64657], ["down", 32116, 49459, 61081, 49611],
  ["up", 55488, 1442, 31788, 44854], ["moveSection", 18935, 18604, 9620, 37909],
  ["down", 58752, 23898, 31826, 40738], ["up", 27895, 48042, 32848, 6439],
  ["scene", 24647, 23655, 30088, 14939], ["down", 31514, 48389, 31872, 30763],
  ["moveScene", 29657, 48223, 39557, 62140], ["down", 42239, 32150, 12734, 55950],
  ["cutText", 20096, 11263, 33018, 61701], ["down", 44538, 20267, 33310, 15246],
  ["moveScene", 3789, 61065, 33974, 13768],
]));

test("a heading that one Mac names as a copy while another gives it its ID back keeps its scene ID too", () => play(7200146, [
  ["moveSection", 1126, 21581, 46401, 4023], ["section", 7040, 58446, 12963, 15244],
  ["up", 35354, 438, 63432, 63437], ["wait", 50988, 44356, 45538, 21381],
  ["titlePage", 54644, 62267, 25776, 65408], ["down", 47565, 21238, 35001, 1917],
  ["moveScene", 55284, 48297, 2782, 33773], ["wait", 57144, 47804, 55708, 60746],
  ["wait", 10455, 15838, 61669, 48319], ["up", 32293, 54011, 39529, 61514],
  ["moveSection", 49929, 41699, 12432, 12535], ["up", 32577, 62228, 23323, 50240],
  ["undo", 47285, 24736, 5273, 1574], ["up", 59973, 30780, 41769, 28708],
  ["up", 9988, 40479, 28834, 52185], ["down", 31863, 6006, 2685, 31444],
  ["wait", 43483, 8968, 47507, 30986], ["restart", 61249, 27179, 59852, 13978],
]));

test("a cut that is restored, taken back and restored again is in the same place for everyone", () => play(7300731, [
  ["type", 15864, 38174, 46898, 33143], ["type", 38502, 48038, 54730, 26899],
  ["track", 2003, 7126, 27550, 25944], ["type", 131, 38595, 38355, 16821],
  ["paste", 34121, 39130, 65284, 33537], ["enter", 7836, 52889, 50896, 62255],
  ["enter", 3095, 35592, 132, 13496], ["replace", 4623, 24422, 20263, 22784],
  ["scene", 26879, 63507, 38524, 45346], ["track", 28666, 46986, 63161, 58289],
  ["decide", 59833, 64795, 7590, 60615], ["undo", 6889, 43861, 36639, 39533],
  ["backspace", 18724, 64950, 358, 37174], ["undo", 33093, 27181, 22292, 36570],
]));

test("a cut that Undo of a move takes along leaves the words in the copy nobody cut", () => play(7203314, [
  ["cutText", 44202, 62734, 51440, 26759], ["backspace", 14384, 53071, 18178, 63723],
  ["cutText", 49545, 8174, 55115, 34381], ["moveSection", 58096, 14263, 26811, 56417],
  ["moveScene", 64374, 56630, 57920, 60906], ["up", 26950, 4721, 54070, 6736],
  ["undo", 38928, 8258, 18460, 53431], ["up", 20656, 13143, 38767, 63603],
  ["undo", 32066, 24674, 20250, 43882], ["paste", 13653, 45609, 18878, 31980],
  ["scene", 8269, 23565, 46357, 20346], ["enter", 20589, 36232, 10141, 62937],
  ["down", 21629, 12911, 12924, 25890], ["cutText", 48397, 55963, 32257, 18358],
]));

test("two writers whose lines each follow the other one's stop moving them", () => play(8500404, [
  ["moveScene", 56365, 4506, 13921, 62879], ["wait", 27644, 11896, 28366, 36371],
  ["type", 8360, 34440, 58479, 40229], ["element", 59471, 15882, 24232, 21667],
  ["moveScene", 38283, 52155, 52115, 61670], ["up", 16799, 5223, 22934, 25918],
  ["down", 50004, 9681, 2452, 53532], ["enter", 53835, 60473, 24865, 52892],
  ["undo", 15780, 33924, 41202, 17659], ["up", 33150, 54710, 8283, 36808],
  ["moveScene", 5442, 58466, 11960, 43974], ["down", 40659, 59629, 33349, 14186],
  ["moveScene", 35629, 37161, 21514, 38215], ["scene", 40469, 38771, 16861, 42906],
  ["scene", 25626, 141, 28808, 32025], ["down", 2144, 43347, 378, 33452],
  ["wait", 41218, 47925, 37676, 47917], ["up", 46603, 61151, 32257, 17211],
  ["down", 34798, 35037, 2901, 18057], ["moveScene", 36715, 10326, 50209, 15096],
  ["scene", 9176, 9327, 19411, 12891], ["up", 35230, 22301, 13781, 52988],
  ["down", 5461, 39014, 26792, 9184], ["down", 24632, 17694, 31171, 30337],
  ["undo", 19866, 5650, 26755, 3144], ["down", 64465, 7381, 27183, 10720],
  ["wait", 54222, 62914, 47448, 11437], ["backspace", 26530, 7957, 9808, 7661],
  ["scene", 22997, 38052, 15127, 41159], ["paste", 1410, 15534, 31213, 60765],
  ["enter", 28350, 30893, 53629, 16745], ["moveScene", 52902, 48458, 59680, 54554],
  ["unsection", 16818, 60696, 23782, 54228], ["moveScene", 43273, 5377, 32880, 38195],
  ["wait", 54244, 18827, 29336, 43167], ["moveScene", 59140, 61542, 62081, 18187],
  ["enter", 45770, 21512, 18133, 9675], ["type", 564, 1680, 54582, 54418],
  ["moveScene", 50690, 7638, 5893, 14532], ["wait", 2947, 43138, 21640, 22061],
]));

test("a line brought back under its own ID doesn't keep the scene ID of its copy", () => play(8500165, [
  ["enter", 59040, 18525, 5952, 38640], ["cutText", 50987, 12992, 8162, 34915],
  ["element", 17646, 24711, 19470, 57626], ["cutText", 62422, 57129, 55250, 11653],
  ["undo", 33350, 52404, 46156, 60036], ["type", 38871, 8135, 55037, 13068],
  ["element", 63193, 25145, 63152, 5511], ["wait", 7261, 6028, 30975, 10109],
  ["omit", 16263, 40598, 34422, 39532], ["undo", 17730, 47392, 3670, 31906],
  ["element", 60140, 31295, 15068, 32280], ["scene", 26910, 8351, 45651, 13044],
  ["up", 53506, 40451, 13854, 14375], ["omit", 41172, 8971, 16007, 62955],
]));

test("a heading that Undo brings back after a co-writer cut it doesn't take the next line's ID", () => play(9406224, [
  ["scene", 57936, 19075, 48614, 41597], ["cutText", 39667, 55638, 44345, 57506],
  ["up", 13330, 54605, 51706, 32008], ["undo", 37779, 26097, 33330, 33399],
  ["down", 48425, 3905, 1748, 62086], ["cutText", 4044, 14452, 31573, 11287],
  ["cutText", 46343, 63664, 5452, 64249], ["undo", 61381, 22904, 15534, 62011],
]));

test("replacing a line with a stray copy of a co-writer's letter leaves the letter where they typed it", () => play(11405127, [
  ["enter", 41103, 64317, 10224, 7180], ["enter", 40438, 33445, 42118, 59956],
  ["moveScene", 37546, 22417, 61531, 13153], ["type", 21989, 42399, 14123, 38349],
  ["backspace", 27312, 20287, 28787, 27829], ["up", 34413, 11510, 58982, 57395],
  ["up", 63430, 4098, 36512, 60570], ["enter", 59390, 11198, 9262, 48748],
  ["down", 36907, 48286, 35271, 7856], ["down", 60282, 2649, 35774, 55455],
  ["type", 530, 7238, 43978, 61964], ["moveScene", 46506, 62527, 48852, 37524],
  ["up", 3195, 51838, 31545, 8635], ["type", 49193, 16920, 31079, 57161],
  ["enter", 58156, 43415, 64679, 25606], ["moveScene", 56845, 51296, 1695, 1993],
  ["paste", 27056, 8754, 1857, 15664], ["wait", 58055, 36674, 3941, 8012],
  ["undo", 41595, 37303, 33235, 58645], ["enter", 51860, 16078, 29160, 56102],
  ["undo", 46070, 42023, 49486, 28311], ["up", 18367, 3671, 45149, 36509],
  ["backspace", 52558, 11292, 9788, 945], ["down", 50896, 39182, 9305, 57102],
  ["down", 5232, 59055, 38760, 31762], ["enter", 35074, 55316, 9680, 34654],
  ["replace", 37324, 4208, 54486, 33158], ["cut", 64405, 50992, 11541, 63528],
]));
