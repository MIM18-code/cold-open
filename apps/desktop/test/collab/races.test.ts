// Races that random sessions (fuzz.test.ts) once lost, each as the few steps that matter.
import { advance, begin, chance } from "./world.ts";

import assert from "node:assert/strict";
import { after, test } from "node:test";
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
