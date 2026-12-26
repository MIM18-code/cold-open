// What someone types while a co-writer moves the scene goes along with it, in the script, in Track Changes and in Undo.
import assert from "node:assert/strict";
import { test } from "node:test";
import { moveScene, moveSection, plainText, ScreenplayDoc, setSceneColor, type ElementType, type Paragraph } from "@screenplay/engine";
import * as Y from "yjs";
import { decodeNative, encodeNative } from "../src/renderer/core/fileformat.ts";
import { DocumentSession } from "../src/renderer/core/session.ts";
import { sceneCopies } from "../src/renderer/core/scene-copies.ts";
import { holdSelection, relativeAt, selectionNow, type Held } from "../src/renderer/features/editor/positions.ts";
import { anchorAt, createRecord, putRecord, records, resolveAnchor } from "../src/renderer/features/rewrite/records.ts";
import { changes, decide, fragmentText, setTracking, watchChanges } from "../src/renderer/features/track-changes/model.ts";

const line = (id: string, type: ElementType, text: string): Paragraph =>
  ({ id, type, runs: text ? [{ text }] : [], ...(type === "sceneHeading" ? { sceneId: id } : {}), ...(type === "section" ? { depth: 1 } : {}) });
const SCRIPT = [
  line("one", "section", "One"), line("h1", "sceneHeading", "BARN"), line("a1", "action", "Hay falls."), line("h2", "sceneHeading", "DAIRY"), line("a2", "action", "Milk drips."),
  line("two", "section", "Two"), line("h3", "sceneHeading", "SILO"), line("a3", "action", "Dust settles."), line("h4", "sceneHeading", "YARD"), line("a4", "action", "Hens scatter."),
];
const read = (session: DocumentSession) => session.doc.paragraphs().map(p => plainText(p.runs));

/** Two writers with Track Changes on. Each one's updates wait until deliver() takes some of them to the other. */
function writers(paragraphs = SCRIPT, joWins = false) {
  const first = ScreenplayDoc.fromScript({ titlePage: [], paragraphs });
  const jo = new DocumentSession(first), bea = new DocumentSession(ScreenplayDoc.fromUpdate(first.encodeState()));
  [jo.doc.ydoc.clientID, bea.doc.ydoc.clientID] = joWins ? [20, 10] : [10, 20];
  const waiting = new Map<DocumentSession, Uint8Array[]>([[jo, []], [bea, []]]);
  const deliver = (to: DocumentSession, count = Infinity) => { for (const update of waiting.get(to)!.splice(0, count)) to.doc.applyUpdate(update, "net"); };
  const sync = () => {
    for (let round = 0; waiting.get(jo)!.length || waiting.get(bea)!.length; round++) {
      assert.ok(round < 10, "the writers go on answering each other");
      deliver(jo); deliver(bea);
    }
    assert.deepEqual(jo.script(), bea.script());
  };
  for (const [writer, other] of [[jo, bea], [bea, jo]] as const) {
    writer.doc.ydoc.on("update", (update: Uint8Array, origin: unknown) => { if (origin !== "net") waiting.get(other)!.push(update); });
    watchChanges(writer, () => writer === jo ? "Jo" : "Bea");
  }
  setTracking(jo, true); sync();
  jo.undo.clear(); bea.undo.clear();
  const move = (writer: DocumentSession, id: string, before: string | null) => {
    writer.undo.stopCapturing();
    writer.edit(() => { (id === "one" || id === "two" ? moveSection : moveScene)(writer.doc, id, before); });
    writer.undo.stopCapturing();
  };
  return { jo, bea, deliver, sync, move, close: () => { for (const s of [jo, bea]) { s.destroy(); s.doc.ydoc.destroy(); } } };
}
type Writers = ReturnType<typeof writers>;

const type = ({ doc }: DocumentSession, id: string, at: number, text: string, marks = {}) => doc.insertText(id, at, text, marks);
const after = (doc: ScreenplayDoc, id: string, at: number, ...lines: [ElementType, string][]) => {
  for (const [kind, text] of lines) { id = doc.splitParagraph(id, at, kind); doc.insertText(id, 0, text); at = text.length; }
};

const CASES: Record<string, { given?: (w: Writers) => void; typing: (w: Writers) => void; moving?: (w: Writers) => void; result: string }> = {
  "in the middle of a line": { typing: ({ jo }) => type(jo, "a2", 4, " slowly"), result: "One|BARN|Hay falls.|Two|SILO|Dust settles.|YARD|Hens scatter.|DAIRY|Milk slowly drips." },
  "at the end of a line": { typing: ({ jo }) => type(jo, "a2", 11, " Slowly."), result: "One|BARN|Hay falls.|Two|SILO|Dust settles.|YARD|Hens scatter.|DAIRY|Milk drips. Slowly." },
  "in the heading": { typing: ({ jo }) => type(jo, "h2", 0, "OLD "), result: "One|BARN|Hay falls.|Two|SILO|Dust settles.|YARD|Hens scatter.|OLD DAIRY|Milk drips." },
  "in several places": {
    typing: ({ jo }) => { type(jo, "h2", 5, " - DAY"); type(jo, "a2", 4, " slowly"); type(jo, "a2", 18, "!"); },
    result: "One|BARN|Hay falls.|Two|SILO|Dust settles.|YARD|Hens scatter.|DAIRY - DAY|Milk slowly drips.!",
  },
  "a line in the middle of a line": { typing: ({ jo }) => after(jo.doc, "a2", 4, ["action", "It"]), result: "One|BARN|Hay falls.|Two|SILO|Dust settles.|YARD|Hens scatter.|DAIRY|Milk|It drips." },
  "a cue, dialogue and a scene of its own": {
    typing: ({ jo }) => after(jo.doc, "a2", 11, ["character", "ANN"], ["dialogue", "Enough."], ["sceneHeading", "LOFT"], ["action", "Owls."]),
    result: "One|BARN|Hay falls.|Two|SILO|Dust settles.|YARD|Hens scatter.|DAIRY|Milk drips.|ANN|Enough.|LOFT|Owls.",
  },
  "with a typo taken out again": {
    typing: ({ jo }) => { type(jo, "a2", 4, " slwo"); jo.doc.deleteText("a2", 7, 2); type(jo, "a2", 7, "owly"); },
    result: "One|BARN|Hay falls.|Two|SILO|Dust settles.|YARD|Hens scatter.|DAIRY|Milk slowly drips.",
  },
  "in two scenes that move": {
    typing: ({ jo }) => { type(jo, "a1", 3, "!"); type(jo, "a2", 4, "?"); }, moving: ({ bea, move }) => { move(bea, "h2", null); move(bea, "h1", null); },
    result: "One|Two|SILO|Dust settles.|YARD|Hens scatter.|DAIRY|Milk? drips.|BARN|Hay! falls.",
  },
  "in a section": {
    typing: ({ jo }) => { type(jo, "one", 3, "!"); type(jo, "a1", 3, "!"); type(jo, "a2", 11, "?"); }, moving: ({ bea, move }) => move(bea, "one", null),
    result: "Two|SILO|Dust settles.|YARD|Hens scatter.|One!|BARN|Hay! falls.|DAIRY|Milk drips.?",
  },
  "in a scene that moves twice": {
    typing: ({ jo }) => type(jo, "a2", 4, "!"), moving: ({ bea, move }) => { move(bea, "h2", null); move(bea, "h2", "h1"); move(bea, "h2", "h4"); },
    result: "One|BARN|Hay falls.|Two|SILO|Dust settles.|DAIRY|Milk! drips.|YARD|Hens scatter.",
  },
  "after a co-writer took words out there": {
    given: ({ bea }) => bea.edit(() => bea.doc.deleteText("a2", 4, 6)), typing: ({ jo }) => type(jo, "a2", 4, " spills"),
    result: "One|BARN|Hay falls.|Two|SILO|Dust settles.|YARD|Hens scatter.|DAIRY|Milk spills.",
  },
  "where a scene is dropped": {
    typing: ({ jo }) => type(jo, "a2", 11, " Slowly."), moving: ({ bea, move }) => move(bea, "h4", "h1"),
    result: "One|YARD|Hens scatter.|BARN|Hay falls.|DAIRY|Milk drips. Slowly.|Two|SILO|Dust settles.",
  },
  "at the end of the line above a dropped scene": {
    typing: ({ jo }) => type(jo, "a1", 10, " Slowly."), moving: ({ bea, move }) => move(bea, "h4", "h2"),
    result: "One|BARN|Hay falls. Slowly.|YARD|Hens scatter.|DAIRY|Milk drips.|Two|SILO|Dust settles.",
  },
};

for (const [name, { given, typing, moving = ({ bea, move }: Writers) => move(bea, "h2", null), result }] of Object.entries(CASES)) test(`typing ${name} follows the move`, () => {
  for (const joWins of [false, true]) for (const undo of [false, true]) {
    const all = writers(SCRIPT, joWins), { jo, bea, sync } = all;
    const other = writers(SCRIPT, joWins);
    given?.(other); other.sync(); moving(other); other.sync();
    const untyped = read(other.jo);
    other.close();
    try {
      given?.(all); sync();
      jo.edit(() => typing(all));
      moving(all); sync();
      assert.equal(read(jo).join("|"), result);
      assert.equal(new Set(jo.doc.paragraphs().map(p => p.id)).size, jo.doc.paragraphs().length);
      assert.deepEqual([jo.moveConflicts, bea.moveConflicts], [[], []]);
      assert.ok(changes(jo.doc).every(c => c.range), "every change has its place");
      if (!undo) {
        decide(jo, changes(jo.doc), "reject"); sync();
        assert.deepEqual(read(jo), SCRIPT.map(p => plainText(p.runs)));
        continue;
      }
      // Its Undo step takes all of it out, and Redo puts it back there.
      const typed = jo.script(), text = read(jo);
      jo.undo.undo(); sync();
      assert.ok(changes(jo.doc).every(c => c.move || c.author === "Bea"), "nothing of Jo's is left to review");
      assert.deepEqual(read(jo), untyped);
      jo.undo.redo(); sync();
      assert.deepEqual(read(jo), text);
      // Redo of a line that was moved since brings back its text and line break, without its type and ID.
      if (text.length === SCRIPT.length) assert.deepEqual(jo.script(), typed);
    } finally { all.close(); }
  }
});

test("typing goes on in the moved scene as one change, with its formatting, and follows the next move", () => {
  const all = writers(), { jo, bea, deliver, sync, move } = all;
  try {
    jo.edit(() => type(jo, "a2", 4, " sl", { bold: true })); deliver(bea);
    jo.edit(() => type(jo, "a2", 7, "o", { bold: true }));
    move(bea, "h2", null); deliver(jo);
    assert.equal(plainText(jo.doc.paragraph("a2").runs), "Milk slo drips.");
    jo.edit(() => type(jo, "a2", 8, "w", { bold: true }));
    move(bea, "h2", "h1"); sync();
    jo.edit(() => type(jo, "a2", 9, "ly", { bold: true })); sync();
    assert.deepEqual(jo.doc.paragraph("a2").runs, [{ text: "Milk" }, { text: " slowly", bold: true }, { text: " drips." }]);
    assert.deepEqual(changes(jo.doc).filter(c => !c.move).map(c => c.added), [" slowly"]);
  } finally { all.close(); }
});

test("both writers type in the scene that the other one moves", () => {
  const all = writers(), { jo, bea, sync, move } = all;
  try {
    jo.edit(() => type(jo, "a2", 4, "!")); bea.edit(() => type(bea, "a3", 4, "?"));
    move(bea, "h2", "h4"); move(jo, "h3", "h1"); sync();
    assert.equal(read(jo).join("|"), "One|SILO|Dust? settles.|BARN|Hay falls.|Two|DAIRY|Milk! drips.|YARD|Hens scatter.");
    decide(bea, changes(bea.doc), "reject"); sync();
    assert.deepEqual(read(jo), SCRIPT.map(p => plainText(p.runs)));
  } finally { all.close(); }
});

test("two scenes moved next to each other at the same moment don't follow each other", () => {
  const all = writers(), { jo, bea, sync, move } = all;
  try {
    move(jo, "h1", null); move(bea, "h3", null); sync();
    assert.equal(new Set(read(jo)).size, SCRIPT.length);
    assert.deepEqual([jo.moveConflicts, bea.moveConflicts], [[], []]);
  } finally { all.close(); }
});

test("competing moves leave one undoable scene, including later typing", () => {
  for (const tracked of [true, false]) for (const joWins of [true, false]) for (const first of [true, false]) {
    const all = writers(SCRIPT, joWins), { jo, bea, sync, deliver, move } = all;
    try {
      if (!tracked) { setTracking(jo, false); sync(); jo.undo.clear(); }
      move(jo, "h2", "h1"); move(bea, "h2", null);
      deliver(first ? jo : bea); sync();
      assert.equal(read(jo).filter(x => x === "DAIRY").length, 1);
      assert.equal(jo.undo.undoStack.length, 1);
      assert.equal(bea.undo.undoStack.length, 0);
      assert.deepEqual(sceneCopies(jo.doc), []);
      bea.edit(() => type(bea, "a2", 4, " slowly")); sync();
      undo(jo); sync();
      const text = SCRIPT.map(p => p.id === "a2" ? "Milk slowly drips." : plainText(p.runs));
      assert.deepEqual(read(jo), text);
      jo.undo.redo(); sync();
      assert.equal(milk(jo), "Milk slowly drips.");
      undo(bea); sync();
      assert.equal(milk(jo), "Milk drips.");
      assert.equal(read(jo).length, SCRIPT.length);
    } finally { all.close(); }
  }
});

test("a competing move still withdraws after a long offline session without losing the newer moves or their Undo", () => {
  for (const first of ["jo", "bea"] as const) {
    const all = writers(), { jo, bea, move, sync } = all;
    try {
      move(jo, "h2", "h1"); move(bea, "h2", null);
      for (let i = 0; i < 12; i++) move(bea, "h4", i % 2 ? "h2" : "h1");
      all[first].doc.applyUpdate(all[first === "jo" ? "bea" : "jo"].doc.encodeState(), "net");
      sync();
      assert.equal(read(jo).filter(x => x === "DAIRY").length, 1);
      assert.deepEqual(sceneCopies(jo.doc), []);
      assert.equal(bea.undo.undoStack.length, 12);
      undo(bea); sync();
      assert.ok(read(jo).indexOf("YARD") < read(jo).indexOf("BARN"));
      assert.equal(read(jo).length, SCRIPT.length);
      bea.undo.redo(); sync();
      assert.ok(read(jo).indexOf("YARD") > read(jo).indexOf("SILO"));
    } finally { all.close(); }
  }
});

test("competing copies edited before a long offline session still show both versions on reopening", () => {
  const all = writers(), { jo, bea, move, sync } = all;
  try {
    move(jo, "h2", "h1"); move(bea, "h2", null);
    jo.edit(() => type(jo, "a2", 4, " slowly"));
    bea.edit(() => type(bea, "a2", 4, " quietly"));
    for (let i = 0; i < 12; i++) {
      move(jo, "h3", i % 2 ? "h4" : "h1");
      move(bea, "h4", i % 2 ? "h2" : "h1");
    }
    jo.doc.applyUpdate(bea.doc.encodeState(), "net");
    bea.doc.applyUpdate(jo.doc.encodeState(), "net");
    sync();
    const { doc } = decodeNative(encodeNative(jo.doc));
    try {
      const [conflict] = sceneCopies(doc);
      assert.equal(conflict?.identical, false);
      assert.equal(plainText(conflict.original[1]!.runs), "Milk slowly drips.");
      assert.equal(plainText(conflict.copy[1]!.runs), "Milk quietly drips.");
    } finally { doc.ydoc.destroy(); }
  } finally { all.close(); }
});

test("a third writer's styled typing follows the scene when their copy is withdrawn", () => {
  for (const at of [0, 4]) {
    const { jo, bea, move, sync, close } = writers();
    move(jo, "h2", "h1"); move(bea, "h2", null);
    const cam = new DocumentSession(ScreenplayDoc.fromUpdate(bea.doc.encodeState()));
    try {
      // Cam only saw Bea's move. The other writers resolve the two identical copies before receiving Cam's edit.
      cam.edit(() => type(cam, "a2", at, "ICE", { bold: true }));
      const expected = cam.doc.paragraph("a2").runs;
      sync();
      cam.doc.applyUpdate(bea.doc.encodeState(), "net");
      const deliver = () => {
        const update = cam.doc.encodeState();
        for (const writer of [jo, bea]) writer.doc.applyUpdate(update, "net");
        sync();
      };
      deliver();
      assert.equal(read(jo).length, SCRIPT.length);
      assert.deepEqual(jo.doc.paragraph("a2").runs, expected);
      assert.deepEqual(jo.script(), cam.script());
      cam.undo.undo(); deliver();
      assert.equal(milk(jo), "Milk drips.");
      cam.undo.redo(); deliver();
      assert.deepEqual(jo.doc.paragraph("a2").runs, expected);
    } finally { cam.destroy(); cam.doc.ydoc.destroy(); close(); }
  }
});

test("a note on the withdrawn copy stays on the same word in the surviving scene", () => {
  const all = writers(), { jo, bea, move, sync } = all;
  try {
    move(jo, "h2", "h1"); move(bea, "h2", null);
    bea.edit(() => putRecord(bea.doc, { ...createRecord("note", "Bea", "Why?"),
      anchor: anchorAt(bea.doc, { paragraphId: "a2", offset: 5 }, { paragraphId: "a2", offset: 10 }) }));
    sync();
    assert.equal(read(jo).length, SCRIPT.length);
    const opened = decodeNative(encodeNative(jo.doc)).doc;
    for (const doc of [jo.doc, bea.doc, opened]) assert.deepEqual(resolveAnchor(doc, records(doc)[0]!.anchor), { paragraphId: "a2", from: 5, to: 10 });
    opened.ydoc.destroy();
  } finally { all.close(); }
});

test("competing moves preserve rewrites and formatting, with different versions still flagged after reopening", () => {
  for (const who of ["jo", "bea", "both", "format"]) {
    const all = writers(), { jo, bea, sync, move } = all;
    try {
      move(jo, "h2", "h1"); move(bea, "h2", null);
      if (who === "jo" || who === "both") jo.edit(() => type(jo, "a2", 4, " slowly"));
      if (who === "bea" || who === "both") bea.edit(() => type(bea, "a2", 4, " quietly"));
      if (who === "format") bea.edit(() => bea.doc.format("a2", 0, 4, { italic: true }));
      sync();
      const opened = decodeNative(encodeNative(jo.doc)).doc;
      for (const doc of [jo.doc, bea.doc, opened]) {
        const [conflict] = sceneCopies(doc);
        if (who === "jo") {
          // The matching second copy was withdrawn before the later edit to the first arrived.
          assert.ok(!conflict);
          assert.equal(plainText(doc.paragraph("a2").runs), "Milk slowly drips.");
          continue;
        }
        assert.equal(conflict?.identical, false);
        assert.equal(plainText(conflict.original[1]!.runs), who === "both" ? "Milk slowly drips." : "Milk drips.");
        assert.equal(plainText(conflict.copy[1]!.runs), who === "bea" || who === "both" ? "Milk quietly drips." : "Milk drips.");
        if (who === "format") assert.equal(conflict.copy[1]!.runs[0]!.italic, true);
      }
      opened.ydoc.destroy();
    } finally { all.close(); }
  }
});

test("a new first scene and a scene moved to the top at the same moment are both there, with no notice", () => {
  for (const joWins of [true, false]) {
    const all = writers(undefined, joWins), { jo, bea, sync, move } = all;
    try {
      jo.edit(() => jo.doc.insertParagraph(0, { type: "sceneHeading", runs: [{ text: "GATE" }] }));
      move(bea, "h2", "one"); sync();
      assert.deepEqual(read(jo).sort(), ["GATE", ...SCRIPT.map(p => plainText(p.runs))].sort());
      assert.deepEqual([jo.moveConflicts, bea.moveConflicts], [[], []]);
    } finally { all.close(); }
  }
});

test("what was typed in a scene goes back with it when the move is undone", () => {
  const all = writers(), { jo, bea, deliver, sync, move } = all;
  try {
    jo.edit(() => type(jo, "a2", 4, " slo")); move(bea, "h2", null); deliver(jo);
    jo.edit(() => type(jo, "a2", 8, "wly")); deliver(bea);
    bea.undo.undo(); sync();
    assert.deepEqual(read(jo), SCRIPT.map(p => p.id === "a2" ? "Milk slowly drips." : plainText(p.runs)));
    decide(jo, changes(jo.doc), "reject"); sync();
    assert.deepEqual(read(jo), SCRIPT.map(p => plainText(p.runs)));
  } finally { all.close(); }
});

const undo = (writer: DocumentSession) => { writer.undo.stopCapturing(); writer.undo.undo(); };
/** Steps that each reach the other writer before the next one. */
const UNDONE: Record<string, { steps: ((w: Writers) => void)[]; result: string }> = {
  "of a move leaves what was typed below the scene in its lines": {
    steps: [({ bea, move }) => move(bea, "h1", "h4"), ({ jo }) => jo.edit(() => { type(jo, "h2", 5, "!"); type(jo, "a2", 4, "?"); }), ({ bea }) => undo(bea)],
    result: "One|BARN|Hay falls.|DAIRY!|Milk? drips.|Two|SILO|Dust settles.|YARD|Hens scatter.",
  },
  "twice takes out only the writer's own words": {
    steps: [({ jo }) => jo.edit(() => type(jo, "a2", 4, "ABC")), ({ jo }) => { jo.undo.stopCapturing(); jo.edit(() => jo.doc.deleteText("a2", 5, 1)); }, ({ jo }) => undo(jo),
      ({ bea }) => bea.edit(() => type(bea, "a2", 7, "bea")), ({ bea, move }) => move(bea, "h2", null), ({ jo }) => undo(jo)],
    result: "One|BARN|Hay falls.|Two|SILO|Dust settles.|YARD|Hens scatter.|DAIRY|Milkbea drips.",
  },
  "of a deletion brings the words back in the scene that has moved": {
    steps: [({ jo }) => jo.edit(() => { jo.doc.deleteText("a2", 5, 5); type(jo, "a2", 5, "pours"); }), ({ bea, move }) => move(bea, "h2", null), ({ jo }) => undo(jo)],
    result: "One|BARN|Hay falls.|Two|SILO|Dust settles.|YARD|Hens scatter.|DAIRY|Milk drips.",
  },
  "of a move takes what both wrote in the scene back with it": {
    steps: [({ jo, move }) => move(jo, "h2", null), ({ bea }) => bea.edit(() => type(bea, "a2", 4, " B")), ({ jo }) => jo.edit(() => type(jo, "a2", 0, "J ")), ({ bea, move }) => move(bea, "h1", null),
      ({ jo }) => undo(jo), ({ jo }) => undo(jo)],
    result: "One|DAIRY|Milk B drips.|Two|SILO|Dust settles.|YARD|Hens scatter.|BARN|Hay falls.",
  },
  "and Redo of typing find the scene that has moved in between": {
    steps: [({ jo }) => jo.edit(() => type(jo, "a2", 4, " slo")), ({ jo }) => { jo.undo.stopCapturing(); jo.edit(() => type(jo, "a2", 8, "wly")); }, ({ jo }) => { undo(jo); undo(jo); },
      ({ bea, move }) => move(bea, "h2", null), ({ jo }) => { jo.undo.redo(); jo.undo.redo(); }],
    result: "One|BARN|Hay falls.|Two|SILO|Dust settles.|YARD|Hens scatter.|DAIRY|Milk slowly drips.",
  },
  "of Accept brings the change back where the scene is now": {
    steps: [({ jo }) => jo.edit(() => type(jo, "a2", 4, " slowly")), ({ jo }) => { jo.undo.stopCapturing(); decide(jo, changes(jo.doc), "accept"); }, ({ bea, move }) => move(bea, "h2", null), ({ jo }) => undo(jo)],
    result: "One|BARN|Hay falls.|Two|SILO|Dust settles.|YARD|Hens scatter.|DAIRY|Milk slowly drips.",
  },
};
for (const [name, { steps, result }] of Object.entries(UNDONE)) test(`Undo ${name}`, () => {
  const all = writers(), { jo, sync } = all;
  try {
    for (const step of steps) { step(all); sync(); }
    assert.equal(read(jo).join("|"), result);
    assert.ok(changes(jo.doc).every(c => c.range), "every change has its place");
    decide(jo, changes(jo.doc), "reject"); sync();
    assert.deepEqual(read(jo), SCRIPT.map(p => plainText(p.runs)));
  } finally { all.close(); }
});

test("a caret shares one anchor, while both ends of a range follow their own letters", () => {
  const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: SCRIPT });
  const at = (offset: number) => ({ paragraphId: "a1", offset });
  const hold = (from: number, to: number) => holdSelection(doc, { anchor: at(from), head: at(to) })!;
  const start = hold(0, 0), end = hold(10, 10), forward = hold(0, 3), backward = hold(3, 0);
  assert.equal(start.anchor, start.head);
  assert.equal(end.anchor, end.head);
  assert.notEqual(forward.anchor, forward.head);
  const peer = ScreenplayDoc.fromUpdate(doc.encodeState());
  peer.splitParagraph("a1", 10);
  peer.insertText("a1", 0, "Dry ");
  doc.applyUpdate(peer.encodeState());
  const here = (held: Held) => Object.values(selectionNow(doc.ydoc, held)!).map(index => doc.positionAt(index));
  assert.deepEqual(here(start), [at(0), at(0)]);
  assert.deepEqual(here(end), [at(14), at(14)]);
  assert.deepEqual(here(forward), [at(4), at(7)]);
  assert.deepEqual(here(backward), [at(7), at(4)]);
});

test("a caret and an accent stay in the scene that moves, and a selection doesn't grow over what is in between", () => {
  const { jo, bea, sync, move, close } = writers(), { doc } = jo, at = (paragraphId: string, offset: number) => doc.bodyIndex({ paragraphId, offset });
  try {
    const drawn = Y.snapshot(doc.ydoc), place = (paragraphId: string, offset: number) => ({ paragraphId, offset });
    const select = (...[anchor, head]: ReturnType<typeof place>[]) => holdSelection(doc, { anchor: anchor!, head: head! })!;
    const end = relativeAt(doc.body, drawn, at("a2", 11)), accent: Held = { anchor: end, head: end, length: 0 };
    const caret = select(place("a2", 11), place("a2", 11)), inside = select(place("a2", 0), place("a2", 4)), across = select(place("a1", 4), place("a2", 4));
    move(bea, "h2", null); sync();
    const now = (held: Held) => Object.values(selectionNow(doc.ydoc, held)!);
    assert.deepEqual([now(accent), now(caret), now(inside)], [[at("a2", 11), at("a2", 11)], [at("a2", 11), at("a2", 11)], [at("a2", 0), at("a2", 4)]]);
    assert.deepEqual(now(across), [at("a1", 4), at("a1", 10)]);
  } finally { close(); }
});

test("a read-only window keeps the notice and writes nothing", () => {
  const all = writers(), { jo, bea, deliver, move } = all;
  try {
    jo.edit(() => type(jo, "a2", 4, "!")); move(bea, "h2", null);
    jo.setReadOnly(true); deliver(jo);
    const { length } = jo.doc.ydoc.store.clients.get(jo.doc.ydoc.clientID)!;
    assert.deepEqual(jo.moveConflicts.map(c => c.text), ["!"]);
    assert.equal(read(bea).join("|").includes("!"), false);
    assert.equal(jo.doc.ydoc.store.clients.get(jo.doc.ydoc.clientID)!.length, length);
  } finally { all.close(); }
});

test("a move by an older beta, which doesn't say what its copy is, leaves a notice", () => {
  const all = writers(), { jo, bea, sync, move } = all, set = bea.doc.meta.set.bind(bea.doc.meta);
  try {
    bea.doc.meta.set = <T>(key: string, value: T) => {
      if (key.startsWith("move.")) for (const record of value as { copy?: unknown }[]) delete record.copy;
      return set(key, value) as T;
    };
    jo.edit(() => type(jo, "a2", 4, "!")); move(bea, "h2", null); sync();
    assert.equal(plainText(jo.doc.paragraph("a2").runs), "Milk drips.");
    assert.deepEqual(jo.moveConflicts.map(c => [c.text, c.heading, c.paragraphId]), [["!", "DAIRY", "a2"]]);
  } finally { all.close(); }
});

const milk = (session: DocumentSession) => read(session)[read(session).indexOf("DAIRY") + 1];

test("words deleted at the moment of a move stay deleted, and Undo brings them back in the new place", () => {
  for (const tracked of [false, true]) for (const replacement of ["", "Cream"]) {
    const all = writers(), { jo, bea, move, sync } = all;
    try {
      if (!tracked) setTracking(jo, false);
      sync(); jo.undo.clear();
      jo.edit(() => { jo.doc.deleteText("a2", 0, 4); type(jo, "a2", 0, replacement); });
      move(bea, "h2", null); sync();
      assert.equal(milk(jo), `${replacement} drips.`);
      const words = changes(jo.doc).filter(change => !change.move);
      assert.deepEqual(words.map(c => [fragmentText(c.removed), c.added, !!c.range]), tracked ? [["Milk", replacement, true]] : []);
      if (tracked) {
        decide(jo, words, "reject"); sync();
        assert.equal(milk(jo), "Milk drips.");
        undo(jo); sync();
      }
      undo(jo); sync();
      assert.equal(milk(jo), "Milk drips.");
      jo.undo.redo(); sync();
      assert.equal(milk(jo), `${replacement} drips.`);
      assert.equal(jo.moveConflicts.length, 0);
    } finally { all.close(); }
  }
});

test("letters deleted before and after a move in one step come back in their order", () => {
  const all = writers(), { jo, bea, move, sync } = all;
  try {
    jo.edit(() => jo.doc.deleteText("a2", 4, 6));
    move(bea, "h2", null); sync();
    jo.edit(() => jo.doc.deleteText("a2", 3, 1)); sync();
    assert.equal(milk(jo), "Mil.");
    undo(jo); sync();
    assert.equal(milk(jo), "Milk drips.");
  } finally { all.close(); }
});

test("a deletion in a scene that moved can be rejected after Undo and Redo", () => {
  for (const replacement of ["", "X"]) {
    const all = writers(), { jo, bea, move, sync } = all;
    try {
      jo.edit(() => { jo.doc.deleteText("a2", 2, 2); type(jo, "a2", 2, replacement); }); sync();
      move(bea, "h2", null); sync();
      undo(jo); sync();
      assert.equal(milk(jo), "Milk drips.");
      jo.undo.redo(); sync();
      assert.equal(milk(jo), `Mi${replacement} drips.`);
      decide(jo, changes(jo.doc), "reject"); sync();
      assert.equal(milk(jo), "Milk drips.");
    } finally { all.close(); }
  }
});

test("Undo finds a line after a co-writer moved its scene more often than is recorded", () => {
  const all = writers(), { jo, bea, move, sync } = all;
  try {
    jo.edit(() => type(jo, "a2", 4, " slowly")); sync();
    jo.undo.stopCapturing(); jo.edit(() => jo.doc.deleteText("a2", 0, 4)); sync();
    for (let i = 0; i < 12; i++) { move(bea, "h2", i % 2 ? "h1" : null); sync(); }
    for (const text of ["Milk slowly drips.", "Milk drips."]) { undo(jo); sync(); assert.equal(milk(jo), text); }
    assert.equal(read(jo).join("|"), "One|DAIRY|Milk drips.|BARN|Hay falls.|Two|SILO|Dust settles.|YARD|Hens scatter.");
  } finally { all.close(); }
});

test("a line typed at the end of a scene stays there when the move is undone before the writer's own app has followed it", () => {
  for (const joWins of [false, true]) for (const isSeen of [false, true]) {
    const all = writers(SCRIPT, joWins), { jo, bea, move, deliver, sync } = all;
    try {
      jo.edit(() => after(jo.doc, "a2", 11, ["action", "Quiet."]));
      const typed = read(jo);
      move(bea, "h2", "h1");
      if (isSeen) deliver(bea);
      undo(bea);
      jo.doc.applyUpdate(bea.doc.encodeState(), "net"); sync();
      assert.deepEqual(read(jo), typed);
    } finally { all.close(); }
  }
});

for (const later of [0, 12]) test(`a note stays on the edited second word after a move, ${later} other moves and reopening`, () => {
  const all = writers([...SCRIPT.slice(0, 4), line("a2", "action", "red red"), ...SCRIPT.slice(5)]), { jo, bea, move, sync } = all;
  try {
    jo.edit(() => putRecord(jo.doc, { ...createRecord("note", "Jo", "Why?"), anchor: anchorAt(jo.doc, { paragraphId: "a2", offset: 4 }, { paragraphId: "a2", offset: 7 }) }));
    sync(); move(bea, "h2", null); sync();
    jo.edit(() => jo.doc.replaceText("a2", 5, 6, "o")); sync();
    for (let i = 0; i < later; i++) move(bea, "h4", i % 2 ? "h2" : "h1");
    sync();
    const { doc: opened } = decodeNative(encodeNative(jo.doc));
    const place = (doc: ScreenplayDoc) => resolveAnchor(doc, records(doc)[0]!.anchor);
    assert.deepEqual(place(opened), place(jo.doc));
    assert.equal(place(opened)?.from, 4);
    opened.ydoc.destroy();
  } finally { all.close(); }
});

test("a whole offline session arrives together, including the move before the last eight", () => {
  for (const same of [true, false]) {
    const all = writers(), { jo, bea, move, sync } = all;
    try {
      jo.edit(() => type(jo, "a2", 4, " slowly"));
      move(bea, "h2", null);
      for (let i = 0; i < 20; i++) move(bea, same ? "h2" : "h4", i % 2 ? null : "h1");
      jo.doc.applyUpdate(bea.doc.encodeState(), "net");
      sync();
      assert.equal(milk(jo), "Milk slowly drips.");
      assert.deepEqual([jo.moveConflicts, bea.moveConflicts], [[], []]);
      undo(jo); sync();
      assert.equal(milk(jo), "Milk drips.");
    } finally { all.close(); }
  }
});

test("a co-writer's Undo of a deletion keeps the original typing undoable", () => {
  for (const moved of [false, true]) for (const tracked of [false, true]) {
    const all = writers(), { jo, bea, move, sync } = all;
    try {
      if (!tracked) { setTracking(jo, false); sync(); jo.undo.clear(); }
      jo.edit(() => type(jo, "a2", 4, " slowly")); sync();
      if (moved) { move(bea, "h2", null); sync(); }
      bea.edit(() => bea.doc.deleteText("a2", 4, 7)); sync();
      undo(bea); sync();
      assert.equal(milk(jo), "Milk slowly drips.");
      undo(jo); sync();
      assert.equal(milk(jo), "Milk drips.");
      assert.ok(changes(jo.doc).every(c => c.move));
      jo.undo.redo(); sync();
      assert.equal(milk(jo), "Milk slowly drips.");
      if (tracked) assert.ok(changes(jo.doc).some(c => c.added === " slowly" && c.range));
    } finally { all.close(); }
  }
});

const CUTS: Record<string, (doc: ScreenplayDoc) => void> = {
  "a word": doc => doc.deleteText("a2", 0, 5), "a line": doc => doc.deleteParagraph("a2"), "a line break": doc => doc.mergeWithPrevious("a2"),
  "a scene": doc => { for (const id of ["h2", "a2"]) doc.deleteParagraph(id); },
};
const reject = (session: DocumentSession) => decide(session, changes(session.doc), "reject");
const BROUGHT_BACK: Record<string, (w: Writers) => void> = {
  "rejected by both": ({ jo, bea }) => { reject(jo); reject(bea); },
  "undone while the co-writer rejects it": ({ jo, bea }) => { undo(jo); reject(bea); },
  "undone after the co-writer has rejected it": ({ jo, bea, sync }) => { reject(bea); sync(); undo(jo); },
  "undone after the co-writer has taken back the rejection": ({ jo, bea, sync }) => { reject(bea); sync(); undo(bea); sync(); undo(jo); },
};
for (const [name, bringBack] of Object.entries(BROUGHT_BACK)) test(`a deletion that is ${name} is back once`, () => {
  for (const [what, cut] of Object.entries(CUTS)) for (const joWins of [true, false]) {
    const all = writers(SCRIPT, joWins), { jo, sync } = all;
    try {
      jo.edit(() => cut(jo.doc)); sync();
      bringBack(all); sync();
      assert.deepEqual([read(jo), changes(jo.doc).filter(c => !c.kept)], [SCRIPT.map(p => plainText(p.runs)), []], what);
    } finally { all.close(); }
  }
});

test("what two writers cut and undo at the same moment is back once, also when its scene moves", () => {
  for (const [what, cut] of Object.entries(CUTS)) for (const joWins of [true, false]) for (const moved of [false, true]) {
    const all = writers(SCRIPT, joWins), { jo, bea, move, sync } = all;
    try {
      jo.edit(() => cut(jo.doc)); bea.edit(() => cut(bea.doc)); sync();
      if (moved) { move(bea, what === "a scene" ? "h1" : "h2", null); sync(); undo(bea); }
      undo(jo); undo(bea); sync();
      assert.deepEqual(read(jo), SCRIPT.map(p => plainText(p.runs)), what);
    } finally { all.close(); }
  }
});

test("neighboring deletions by two writers come back in their order, whoever undoes first", () => {
  for (const joWins of [true, false]) for (const order of [["jo", "bea"], ["bea", "jo"]] as const) {
    const all = writers(SCRIPT, joWins), { jo, bea, sync } = all;
    try {
      jo.edit(() => jo.doc.deleteText("a4", 0, 5)); sync();
      bea.edit(() => bea.doc.deleteText("a4", 0, 4)); sync();
      for (const who of order) { undo(all[who]); sync(); }
      assert.equal(read(jo).at(-1), "Hens scatter.");
    } finally { all.close(); }
  }
});

test("typing that was undone stays out when a co-writer moves its scene, also after another edit", () => {
  const all = writers(), { jo, bea, move, sync } = all;
  try {
    jo.edit(() => type(jo, "a2", 4, " slowly")); sync();
    undo(jo);
    jo.edit(() => type(jo, "a4", 0, "X"));
    move(bea, "h2", null); sync();
    assert.equal(milk(jo), "Milk drips.");
  } finally { all.close(); }
});

test("a scene is not lost when a writer cuts the copy that the other one's app has just kept", () => {
  for (const [what, cut] of Object.entries(CUTS)) for (const tracked of [true, false]) {
    const all = writers(), { jo, bea, deliver, move, sync } = all;
    try {
      if (!tracked) setTracking(jo, false);
      jo.edit(() => putRecord(jo.doc, { ...createRecord("note", "Jo", "Why?"),
        anchor: anchorAt(jo.doc, { paragraphId: "a2", offset: 0 }, { paragraphId: "a2", offset: 4 }) })); sync();
      bea.undo.clear();
      move(jo, "h2", null); move(bea, "h2", "h1"); const moved = read(bea);
      deliver(bea);
      assert.equal(sceneCopies(bea.doc).length, 1);
      // Jo's app takes out his copy. Bea, who has not heard of that, cuts hers.
      deliver(jo);
      bea.undo.stopCapturing(); bea.edit(() => cut(bea.doc)); sync();
      assert.deepEqual(read(jo), moved, what);
      assert.deepEqual(resolveAnchor(jo.doc, records(jo.doc)[0]!.anchor), { paragraphId: "a2", from: 0, to: 4 }, what);
      assert.deepEqual([...changes(jo.doc).filter(c => !c.move && !c.kept), ...jo.moveConflicts, ...bea.moveConflicts], [], what);
      if (tracked) reject(jo); else { undo(bea); undo(bea); }
      sync();
      assert.deepEqual(read(jo), SCRIPT.map(p => plainText(p.runs)), what);
    } finally { all.close(); }
  }
});

test("a scene that a writer moves and deletes stays deleted when a co-writer moved it too", () => {
  const all = writers(), { jo, bea, deliver, move, sync } = all, updates: Uint8Array[] = [];
  jo.doc.ydoc.on("update", update => { updates.push(update); });
  try {
    move(jo, "h2", null); move(bea, "h2", "h1"); deliver(jo);
    bea.edit(() => CUTS["a scene"]!(bea.doc));
    // Bea hears of his copy and that his app has taken it out at once.
    bea.doc.applyUpdate(Y.mergeUpdates(updates), "net"); sync();
    assert.equal(read(jo).join("|"), "One|BARN|Hay falls.|Two|SILO|Dust settles.|YARD|Hens scatter.");
  } finally { all.close(); }
});

test("a co-writer's Undo of two deletions, one of them rejected already, keeps the original typing undoable", () => {
  const all = writers(), { jo, bea, sync } = all;
  try {
    jo.edit(() => type(jo, "a2", 4, " slowly")); sync();
    bea.edit(() => { bea.doc.deleteText("a1", 0, 3); bea.doc.deleteText("a2", 4, 7); }); sync();
    decide(jo, changes(jo.doc).filter(c => c.paragraphId === "a1"), "reject"); sync();
    undo(bea); sync();
    assert.deepEqual([read(jo)[2], milk(jo)], ["Hay falls.", "Milk slowly drips."]);
    undo(jo); undo(jo); sync();
    assert.equal(milk(jo), "Milk drips.");
  } finally { all.close(); }
});

test("a mark set or cleared offline follows the moved characters and its own Undo step", () => {
  for (const bold of [true, false]) for (const seen of [true, false]) {
    const all = writers(), { jo, bea, move, sync, deliver } = all;
    try {
      if (!bold) { jo.edit(() => jo.doc.format("a2", 0, 4, { bold: true })); sync(); jo.undo.clear(); }
      jo.edit(() => jo.doc.format("a2", 0, 4, { bold }));
      if (seen) deliver(bea);
      bea.edit(() => bea.doc.format("a2", 5, 5, { italic: true }));
      move(bea, "h2", null);
      sync();
      const check = (on: boolean) => {
        assert.deepEqual(jo.doc.paragraph("a2").runs, on
          ? [{ text: "Milk", bold: true }, { text: " " }, { text: "drips", italic: true }, { text: "." }]
          : [{ text: "Milk " }, { text: "drips", italic: true }, { text: "." }]);
        assert.deepEqual(jo.doc.paragraph("a1").runs, [{ text: "Hay falls." }]);
        assert.ok(changes(jo.doc).every(c => c.move));
      };
      check(bold);
      undo(jo); sync(); check(!bold);
      jo.undo.redo(); sync(); check(bold);
    } finally { all.close(); }
  }
});

const LOOKS: Record<string, (doc: ScreenplayDoc) => void> = {
  "an element": doc => doc.setType("a2", "lyrics"), "an alignment": doc => doc.setField("a2", "alignment", "right"),
  "a scene number": doc => doc.setField("h2", "sceneNumber", "7"), "a scene color": doc => setSceneColor(doc, "h2", "#E5484D"),
  "a mark": doc => doc.format("a2", 0, 4, { bold: true }), "a revision mark": doc => doc.formatRuns("a2", 0, 4, { "fdx:RevisionID": "2" }),
};
/** The moved scene. */
const dairy = ({ doc }: DocumentSession) => ["h2", "a2"].map(id => doc.paragraph(id));

for (const [name, change] of Object.entries(LOOKS)) test(`${name} given to a line is undone and redone, also after a co-writer's move of it`, () => {
  for (const moment of ["unseen", "seen", "undone", "undone unseen"]) {
    const all = writers(SCRIPT, moment === "seen"), { jo, bea, move, sync } = all;
    try {
      const plain = dairy(jo);
      jo.edit(() => type(jo, "a4", 0, "X")); sync(); jo.undo.stopCapturing();
      jo.edit(() => change(jo.doc)); const changed = dairy(jo);
      if (moment !== "unseen") sync();
      if (moment.startsWith("undone")) undo(jo);
      if (moment === "undone") sync();
      move(bea, "h2", "h1"); sync();
      for (const redo of moment.startsWith("undone") ? [true, false] : [false, true, false]) {
        assert.deepEqual(dairy(jo), redo ? plain : changed, moment);
        if (redo) jo.undo.redo(); else undo(jo);
        sync();
      }
      assert.deepEqual([dairy(jo), read(jo).at(-1)], [plain, "XHens scatter."], moment);
    } finally { all.close(); }
  }
});

test("what a co-writer changed about the lines of a moved scene stays when the move is undone and redone", () => {
  for (const joWins of [true, false]) {
    const all = writers(SCRIPT, joWins), { jo, bea, move, sync } = all;
    try {
      jo.edit(() => jo.doc.setField("a2", "alignment", "right")); sync();
      move(bea, "h2", null); sync();
      undo(jo); jo.edit(() => { for (const change of [LOOKS["an element"]!, LOOKS["a mark"]!, LOOKS["a scene number"]!]) change(jo.doc); }); sync();
      const changed = dairy(jo);
      undo(bea); sync(); assert.deepEqual([read(jo)[3], ...dairy(jo)], ["DAIRY", ...changed]);
      bea.undo.redo(); sync(); assert.deepEqual([read(jo).at(-2), ...dairy(jo)], ["DAIRY", ...changed]);
      undo(jo); sync(); assert.deepEqual(dairy(jo).map(({ type, runs }) => [type, runs]), SCRIPT.slice(3, 5).map(({ type, runs }) => [type, runs]));
    } finally { all.close(); }
  }
});

const bold = (session: DocumentSession) => session.doc.paragraphs().flatMap(p => p.runs.filter(run => run.bold).map(run => run.text));

test("Undo of a move leaves out what a co-writer deleted, brought back and deleted again", () => {
  for (const joWins of [true, false]) {
    const all = writers(SCRIPT, joWins), { jo, bea, move, sync } = all;
    try {
      jo.edit(() => jo.doc.deleteText("a2", 4, 6)); move(bea, "h2", null); sync();
      undo(jo); sync(); jo.undo.redo(); sync();
      undo(bea); sync();
      assert.equal(read(bea).join("|"), "One|BARN|Hay falls.|DAIRY|Milk.|Two|SILO|Dust settles.|YARD|Hens scatter.");
      bea.undo.redo(); sync();
      assert.equal(read(bea).slice(-2).join("|"), "DAIRY|Milk.");
    } finally { all.close(); }
  }
});

test("a mark that goes along with a part of its text leaves the other part to the co-writer", () => {
  for (const together of [true, false]) {
    const all = writers(), { jo, bea, move, sync } = all;
    try {
      jo.edit(() => jo.doc.format("a2", 0, 10, { bold: true }));
      bea.undo.stopCapturing();
      let id = "";
      bea.edit(() => { id = bea.doc.splitParagraph("a2", 5, "sceneHeading"); });
      move(bea, bea.doc.paragraph(id).sceneId!, "h1");
      bea.doc.applyUpdate(jo.doc.encodeState(), "net");
      if (!together) jo.doc.applyUpdate(bea.doc.encodeState(), "net");
      bea.edit(() => bea.doc.format("a2", 0, 5, { bold: false }));
      jo.doc.applyUpdate(bea.doc.encodeState(), "net"); sync();
      assert.deepEqual([bold(jo), read(jo)[1]], [["drips"], "drips."]);
    } finally { all.close(); }
  }
});

test("Undo of a mark that was set and cleared again leaves a co-writer's own", () => {
  const all = writers(), { jo, bea, move, sync } = all;
  try {
    for (const italic of [true, false]) jo.edit(() => jo.doc.format("a2", 0, 4, { italic }));
    sync(); move(bea, "h2", "h1"); bea.edit(() => bea.doc.format("a2", 0, 11, { italic: true })); sync();
    undo(jo); sync();
    assert.deepEqual(jo.doc.paragraph("a2").runs, [{ text: "Milk drips.", italic: true }]);
  } finally { all.close(); }
});

test("Redo of a mark leaves the words that a co-writer had cleared before Undo", () => {
  const all = writers(), { jo, bea, move, sync } = all;
  try {
    jo.edit(() => jo.doc.format("a2", 0, 10, { bold: true })); sync();
    move(bea, "h2", null); bea.edit(() => bea.doc.format("a2", 0, 4, { bold: false })); sync();
    undo(jo); sync(); assert.deepEqual(bold(jo), []);
    move(bea, "h2", "h1"); sync();
    jo.undo.redo(); sync(); assert.deepEqual(bold(jo), [" drips"]);
    undo(jo); sync(); assert.deepEqual(bold(jo), []);
  } finally { all.close(); }
});

test("a line keeps its ID through two writers' moves after its element was changed and changed back", () => {
  for (const joWins of [true, false]) {
    const all = writers(SCRIPT, joWins), { jo, bea, move, sync } = all;
    try {
      const ids = jo.doc.paragraphs().map(p => p.id);
      jo.edit(() => jo.doc.setType("a2", "lyrics")); sync();
      move(bea, "h2", "h1"); sync();
      undo(jo); sync();
      move(jo, "h1", "h2"); sync();
      undo(bea); sync();
      assert.deepEqual(jo.doc.paragraphs().map(p => p.id).sort(), ids.sort());
    } finally { all.close(); }
  }
});

const MOVED = "One|BARN|Hay falls.|Two|SILO|Dust settles.|YARD|Hens scatter.|DAIRY|";
const CROSSING: Record<string, { steps: (w: Writers) => void; result: string }> = {
  "a word taken out and brought back stands there once": {
    steps: ({ jo, bea, move }) => { jo.edit(() => jo.doc.deleteText("a2", 0, 4)); undo(jo); move(bea, "h2", null); }, result: MOVED + "Milk drips.",
  },
  "two Undos in a row put both words back": {
    steps: ({ jo, bea, move, sync }) => {
      for (const at of [5, 0]) { jo.undo.stopCapturing(); jo.edit(() => jo.doc.deleteText("a2", at, 5)); }
      move(bea, "h2", null); sync(); undo(jo); sync(); undo(jo);
    }, result: MOVED + "Milk drips.",
  },
  "Redo is still there after a move": {
    steps: ({ jo, bea, move, sync }) => {
      jo.edit(() => jo.doc.deleteText("a2", 0, 5)); sync(); undo(jo); move(bea, "h2", null); sync(); jo.undo.redo();
    }, result: MOVED + "drips.",
  },
  "a word comes back while the move is undone": {
    steps: ({ jo, bea, move, sync }) => { jo.edit(() => jo.doc.deleteText("a2", 0, 4)); move(bea, "h2", null); sync(); undo(jo); undo(bea); },
    result: "One|BARN|Hay falls.|DAIRY|Milk drips.|Two|SILO|Dust settles.|YARD|Hens scatter.",
  },
  "the first words of a line stay above a scene dropped below it": {
    steps: ({ jo, bea, move, sync }) => {
      let id = "";
      jo.edit(() => { id = jo.doc.splitParagraph("a1", 10, "action"); }); sync(); jo.edit(() => type(jo, id, 0, "O")); jo.edit(() => type(jo, id, 1, "wls.")); move(bea, "h4", "h2");
    }, result: "One|BARN|Hay falls.|Owls.|YARD|Hens scatter.|DAIRY|Milk drips.|Two|SILO|Dust settles.",
  },
  "a move directly after typing takes the co-writer's words back with it": {
    steps: ({ jo, bea, sync }) => {
      jo.edit(() => type(jo, "a1", 10, "!")); jo.edit(() => { moveScene(jo.doc, "h2", null); }); sync(); bea.edit(() => type(bea, "a2", 11, "?")); sync(); undo(jo);
    }, result: "One|BARN|Hay falls.|DAIRY|Milk drips.?|Two|SILO|Dust settles.|YARD|Hens scatter.",
  },
};
for (const [name, { steps, result }] of Object.entries(CROSSING)) test(`when writing and a move cross: ${name}`, () => {
  for (const tracked of [false, true]) for (const joWins of [false, true]) {
    const all = writers(SCRIPT, joWins);
    try {
      if (!tracked) setTracking(all.jo, false);
      all.sync(); all.jo.undo.clear();
      steps(all); all.sync();
      assert.equal(read(all.jo).join("|"), result);
      assert.equal(all.jo.moveConflicts.length, 0);
    } finally { all.close(); }
  }
});

test("Return, words and a move by either writer are undone and redone with the elements of all lines", () => {
  for (const isBea of [false, true]) {
    const all = writers(), { jo, bea, move, sync } = all;
    try {
      setTracking(jo, false); sync(); jo.undo.clear();
      let id = "";
      const states = [jo.doc.paragraphs()], step = (change: () => void) => { jo.undo.stopCapturing(); jo.edit(change); sync(); states.push(jo.doc.paragraphs()); };
      const isAt = (state: number) => assert.deepEqual(jo.doc.paragraphs().map(p => [p.type, plainText(p.runs)]).sort(), states[state]!.map(p => [p.type, plainText(p.runs)]).sort());
      step(() => { id = jo.doc.splitParagraph("h2", 5, "action"); });
      step(() => type(jo, id, 0, "Owls."));
      move(isBea ? bea : jo, "h2", null); sync();
      if (!isBea) { undo(jo); isAt(2); }
      for (const state of [1, 0]) { undo(jo); sync(); isAt(state); }
      for (const state of [1, 2]) { jo.undo.redo(); sync(); isAt(state); }
    } finally { all.close(); }
  }
});

test("a deletion can be rejected after the scene below it has moved", () => {
  for (const lines of [[], ["a1"], ["h1", "a1"], ["one", "h1", "a1"]]) {
    const all = writers(), { jo, bea, move, sync } = all;
    try {
      const before = read(jo);
      jo.edit(() => { if (lines.length) for (const id of lines) jo.doc.deleteParagraph(id); else jo.doc.deleteText("a1", 3, 7); });
      move(bea, "h2", null); sync();
      decide(bea, changes(bea.doc), "reject"); sync();
      assert.deepEqual(read(jo), before);
    } finally { all.close(); }
  }
});

test("Undo of Reject All puts the words back in the scene that had moved", () => {
  const all = writers(), { jo, move } = all;
  try {
    move(jo, "h2", null);
    jo.edit(() => jo.doc.splitParagraph("h2", 2));
    jo.edit(() => jo.doc.deleteRange({ paragraphId: "a4", offset: 13 }, { paragraphId: "h2", offset: 2 }));
    const before = read(jo);
    decide(jo, changes(jo.doc), "reject");
    undo(jo);
    assert.deepEqual(read(jo), before);
  } finally { all.close(); }
});

test("a note at the end of a line stays there when a scene is dropped below it", () => {
  const all = writers(), { jo, bea, move, sync } = all;
  try {
    jo.edit(() => putRecord(jo.doc, { ...createRecord("note", "Jo", "Why?"), anchor: anchorAt(jo.doc, { paragraphId: "a1", offset: 10 }) }));
    sync(); move(bea, "h4", "h2"); sync();
    assert.deepEqual(resolveAnchor(jo.doc, records(jo.doc)[0]!.anchor), { paragraphId: "a1", from: 10, to: 10 });
    jo.edit(() => { jo.doc.deleteText("a1", 0, 10); type(jo, "a1", 0, "Hay burns."); }); sync();
    for (const { doc } of [jo, bea]) assert.deepEqual(resolveAnchor(doc, records(doc)[0]!.anchor), { paragraphId: "a1", from: 10, to: 10 });
  } finally { all.close(); }
});

const LINE_ENDS: Record<string, { line?: string; typing: (jo: DocumentSession) => void; adding: (w: Writers) => void; result: string; undone: string }> = {
  "a word stays in its line": {
    typing: jo => type(jo, "a2", 11, " Slowly."), adding: ({ bea }) => after(bea.doc, "a2", 11, ["character", "ANN"], ["dialogue", "Enough."]),
    result: "DAIRY|Milk drips. Slowly.|ANN|Enough.", undone: "DAIRY|Milk drips.|ANN|Enough.",
  },
  "a word stays in an empty line": {
    line: "", typing: jo => type(jo, "a2", 0, "Rain."), adding: ({ bea }) => after(bea.doc, "a2", 0, ["sceneHeading", "LOFT"], ["action", "Owls."]),
    result: "DAIRY|Rain.|LOFT|Owls.", undone: "DAIRY||LOFT|Owls.",
  },
  "the lines typed below it stay below it": {
    typing: jo => { type(jo, "a2", 11, " Slowly."); after(jo.doc, "a2", 19, ["character", "ANN"], ["dialogue", "Enough."]); },
    adding: ({ bea }) => after(bea.doc, "a2", 11, ["sceneHeading", "LOFT"], ["action", "Owls."]),
    result: "DAIRY|Milk drips. Slowly.|ANN|Enough.|LOFT|Owls.", undone: "DAIRY|Milk drips.|LOFT|Owls.",
  },
  "a word stays in its line when the new line's writer moves the scene": {
    typing: jo => after(jo.doc, "a2", 11, ["action", "Owls."]), adding: ({ bea, move }) => { bea.edit(() => type(bea, "a2", 11, " Slowly.")); move(bea, "h2", "h1"); },
    result: "DAIRY|Milk drips. Slowly.|Owls.", undone: "DAIRY|Milk drips. Slowly.",
  },
};
for (const [name, { line: start = "Milk drips.", typing, adding, result, undone }] of Object.entries(LINE_ENDS)) test(`when two writers type at the end of a line, ${name}`, () => {
  for (const joWins of [false, true]) {
    const all = writers(SCRIPT.map(p => p.id === "a2" ? line("a2", "action", start) : p), joWins), { jo, bea, sync } = all;
    const milking = () => { const lines = read(jo), at = lines.indexOf("DAIRY"); return lines.slice(at, at + result.split("|").length).join("|"); };
    try {
      jo.edit(() => typing(jo)); bea.edit(() => adding(all)); sync();
      assert.equal(milking(), result);
      assert.equal(jo.moveConflicts.length + bea.moveConflicts.length, 0);
      undo(jo); sync();
      assert.ok(milking().startsWith(undone), milking());
      jo.undo.redo(); sync();
      assert.equal(milking(), result);
    } finally { all.close(); }
  }
});

test("a word goes back to its line without the line below it, where a third writer has written", () => {
  const { jo, bea, sync, close } = writers(SCRIPT, true);
  const cam = new DocumentSession(ScreenplayDoc.fromUpdate(jo.doc.encodeState()));
  try {
    jo.edit(() => { type(jo, "a2", 11, " Slowly."); after(jo.doc, "a2", 19, ["action", "Owls."]); });
    cam.doc.applyUpdate(jo.doc.encodeState(), "net");
    cam.edit(() => type(cam, cam.doc.paragraphs()[cam.doc.indexOf("a2") + 1]!.id, 5, " Hoot."));
    jo.doc.applyUpdate(cam.doc.encodeState(), "net");
    bea.edit(() => after(bea.doc, "a2", 11, ["action", "Rain."]));
    bea.doc.applyUpdate(cam.doc.encodeState(), "net"); sync();
    cam.doc.applyUpdate(jo.doc.encodeState(), "net");
    for (const writer of [jo, bea, cam]) assert.equal(read(writer).slice(4, 7).join("|"), "Milk drips. Slowly.|Rain.|Owls. Hoot.");
  } finally { cam.destroy(); cam.doc.ydoc.destroy(); close(); }
});

test("a word typed in a co-writer's new line stays in it when a third writer moves the scene", () => {
  for (const seen of [true, false]) {
    const { jo, bea, deliver, sync, close } = writers(), cam = new DocumentSession(ScreenplayDoc.fromUpdate(jo.doc.encodeState()));
    try {
      cam.edit(() => { moveScene(cam.doc, "h2", "h1"); });
      jo.edit(() => after(jo.doc, "h2", 5, ["action", "Owls."])); deliver(bea);
      const { id } = bea.doc.paragraphs()[4]!;
      bea.edit(() => { type(bea, id, 5, " Hoot."); after(bea.doc, id, 11, ["action", "Rain."]); });
      if (seen) deliver(jo);
      const move = cam.doc.encodeState();
      for (const writer of [bea, jo]) writer.doc.applyUpdate(move, "net");
      sync();
      assert.equal(read(jo).join("|"), "One|DAIRY|Owls. Hoot.|Rain.|Milk drips.|BARN|Hay falls.|Two|SILO|Dust settles.|YARD|Hens scatter.");
      undo(bea); sync();
      assert.equal(read(jo).slice(0, 4).join("|"), "One|DAIRY|Owls.|Milk drips.");
    } finally { cam.destroy(); cam.doc.ydoc.destroy(); close(); }
  }
});

test("a cue and its speech below a co-writer's new line keep their elements when both arrive with a move", () => {
  const { jo, bea, deliver, sync, close } = writers(), cam = new DocumentSession(ScreenplayDoc.fromUpdate(jo.doc.encodeState()));
  try {
    jo.edit(() => after(jo.doc, "h2", 5, ["action", "Owls."])); deliver(bea);
    const { id } = bea.doc.paragraphs()[4]!;
    bea.edit(() => { type(bea, id, 2, "XX"); after(bea.doc, id, 7, ["character", "ANNA"], ["dialogue", "Rain."]); });
    cam.edit(() => { moveScene(cam.doc, "h2", "h1"); });
    cam.doc.applyUpdate(bea.doc.encodeState(), "net");
    jo.doc.applyUpdate(cam.doc.encodeState(), "net"); bea.doc.applyUpdate(cam.doc.encodeState(), "net"); sync();
    assert.deepEqual(jo.doc.paragraphs().slice(1, 6).map((p) => [p.type, plainText(p.runs)]),
      [["sceneHeading", "DAIRY"], ["action", "OwXXls."], ["character", "ANNA"], ["dialogue", "Rain."], ["action", "Milk drips."]]);
  } finally { cam.destroy(); cam.doc.ydoc.destroy(); close(); }
});

test("Undo of a new line leaves the next line's element, with a co-writer there", () => {
  const all = writers(), { jo, sync } = all;
  try {
    let id = "";
    jo.edit(() => { id = jo.doc.splitParagraph("h1", 4, "action"); }); sync();
    jo.undo.stopCapturing(); jo.edit(() => type(jo, id, 0, "O")); sync();
    undo(jo); sync(); undo(jo); sync();
    assert.deepEqual(jo.doc.paragraphs().map(p => p.type), SCRIPT.map(p => p.type));
  } finally { all.close(); }
});

/** Repeatable random numbers below a limit. */
function random(seed: number): (below: number) => number {
  return below => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

test("random typing and moves with late updates lose and double nothing, and Reject All gives the original", () => {
  for (let seed = 0; seed < 150; seed++) {
    const pick = random(seed), all = writers(SCRIPT.map(p => ({ ...p, runs: [] })), !!(seed % 2)), { jo, bea, deliver, sync, move } = all;
    try {
      // Every letter is a different one, so each can be followed. Text is only typed next to the writer's own or the script's.
      let next = 0x4e00;
      const letters = new Map<string, DocumentSession | undefined>(), before = new Map<string, string>();
      const letter = (writer?: DocumentSession) => { const c = String.fromCharCode(next++); letters.set(c, writer); return c; };
      jo.doc.ydoc.transact(() => { for (const { id } of SCRIPT) jo.doc.insertText(id, 0, letter() + letter() + letter()); }); sync();
      const start = read(jo);
      for (let step = 0; step < 14; step++) {
        const writer = pick(2) ? jo : bea, action = pick(10);
        if (action < 6) {
          const paragraphs = writer.doc.paragraphs(), { id, runs } = paragraphs[pick(paragraphs.length)]!, text = plainText(runs), at = pick(text.length + 1);
          if ([text[at - 1], text[at]].some(c => c && ![undefined, writer].includes(letters.get(c)))) continue;
          for (let i = 0; i <= pick(3); i++) {
            const c = letter(writer), left = plainText(writer.doc.paragraph(id).runs)[at + i - 1];
            if (left) before.set(c, left);
            writer.edit(() => writer.doc.insertText(id, at + i, c));
            if (!pick(3)) deliver(writer === jo ? bea : jo, 1 + pick(2));
          }
        } else if (action < 8) {
          const kind = pick(4) ? "sceneHeading" : "section", heads = bea.doc.paragraphs().filter(p => p.type === kind).map(p => p.id);
          const id = heads[pick(heads.length)]!, others = [...heads.filter(other => other !== id), null];
          move(bea, id, others[pick(others.length)]!);
        } else deliver(writer, 1 + pick(6));
      }
      sync();
      const end = read(jo).join("|");
      for (const c of letters.keys()) assert.equal(end.split(c).length, 2, `seed ${seed}: ${c} is in the script once`);
      // Only what was typed later can be between a letter and the one it was typed after.
      for (const [c, left] of before) {
        const between = end.slice(end.indexOf(left) + 1, end.indexOf(c));
        assert.ok(end.indexOf(left) < end.indexOf(c) && [...between].every(other => letters.get(other)), `seed ${seed}: ${c} is after ${left}`);
      }
      assert.equal(new Set(jo.doc.paragraphs().map(p => p.id)).size, SCRIPT.length);
      assert.deepEqual([jo.moveConflicts, bea.moveConflicts], [[], []]);
      decide(jo, changes(jo.doc), "reject"); sync();
      assert.deepEqual(read(jo), start, `seed ${seed}`);
    } finally { all.close(); }
  }
});

/**
 * What the script should be, worked out without Yjs. Deleted letters keep their place next to the letter before them, and a
 * move leaves empty places that Undo fills again. Typed letters are only known by the one they were typed after.
 */
class Model {
  places: { key: string; empty: boolean }[];
  readonly dead = new Set<string>();
  readonly typed = new Map<string, { after: string; unseen: Set<string> }>();
  constructor(keys: string[]) { this.places = keys.map(key => ({ key, empty: false })); }
  place(key: string) { return this.places.findIndex(place => place.key === key && !place.empty); }
  script() { return this.places.filter(place => !place.empty).map(place => place.key); }

  /** Each step says what one Undo or Redo does, and returns false when there is nothing left for it to do. */
  letters(keys: string[], added: boolean, isReturn = false): (redo: boolean) => boolean {
    return redo => {
      const alive = redo === added;
      keys = keys.filter(key => this.dead.has(key) === alive);
      for (const key of keys) if (alive) this.dead.delete(key); else this.dead.add(key);
      return isReturn || keys.length > 0;
    };
  }

  move(from: string, end: string | undefined, before: string | null): () => boolean {
    const keys = this.script(), moved = keys.slice(keys.indexOf(from), end ? keys.indexOf(end) : undefined);
    let other = moved.map(key => ({ key, empty: true }));
    this.places.splice(before ? this.place(before) : this.places.length, 0, ...other);
    const step = () => {
      const now = moved.map(key => this.places[this.place(key)]!);
      now.forEach((place, i) => { place.empty = true; other[i]!.empty = false; });
      other = now;
      return true;
    };
    step();
    return step;
  }

  /** What is wrong with a script, or nothing. */
  check(text: string[]): string | undefined {
    const known = this.script().filter(key => !this.dead.has(key)), at = new Map(text.map((key, i) => [key, i]));
    const found = text.filter(key => !this.typed.has(key) && key !== "\n");
    if (String(found) !== String(known)) return `the script's own text is ${found} and not ${known}`;
    for (const [key, { after, unseen }] of this.typed) {
      if (this.dead.has(key) === at.has(key)) return `${key} is ${at.has(key) ? "back" : "gone"}`;
      let left = after;
      while (this.dead.has(left)) left = this.typed.get(left)?.after ?? this.script()[this.script().indexOf(left) - 1]!;
      const between = at.has(key) ? text.slice(at.get(left)! + 1, at.get(key)) : [];
      if (at.has(key) && (at.get(left)! > at.get(key)! || between.some(other => other !== "\n" && !this.typed.has(other) && !unseen.has(other)))) return `${key} isn't after ${left} but after ${text[at.get(key)! - 1]}`;
    }
  }
}

/** Undo and Redo by both writers, of typing, Return, deletions and moves. */
function session(seed: number, late = false): string | undefined {
  const pick = random(seed), all = writers(SCRIPT.map(p => ({ ...p, runs: [] })), !!(seed % 2)), { jo, bea, deliver, sync, move } = all;
  try {
    let next = 0x4e00;
    const owners = new Map<string, DocumentSession>(), letter = () => String.fromCharCode(next++), originals = SCRIPT.map(({ id }) => `#${id}`);
    const read = ({ doc }: DocumentSession) => doc.paragraphs().flatMap(p => [originals.includes(`#${p.id}`) ? `#${p.id}` : "\n", ...plainText(p.runs)]);
    jo.doc.ydoc.transact(() => { for (const { id } of SCRIPT) jo.doc.insertText(id, 0, letter() + letter() + letter()); }); sync();
    const model = new Model(read(jo)), steps = new Map([jo, bea].map(writer => [writer, { undo: [], redo: [] } as Record<"undo" | "redo", ((redo: boolean) => boolean)[]>])), log: string[] = [];
    for (let i = 0; i < 16; i++) {
      const writer = pick(2) ? jo : bea, name = writer === jo ? "Jo" : "Bea", { doc } = writer, { undo, redo } = steps.get(writer)!, action = pick(12);
      const paragraphs = doc.paragraphs(), { id, runs } = paragraphs[pick(paragraphs.length)]!, text = plainText(runs), at = pick(text.length + 1);
      let step: ((redo: boolean) => boolean) | undefined;
      writer.undo.stopCapturing();
      if (action < 4) {
        const now = read(writer), start = doc.bodyIndex({ paragraphId: id, offset: at }) - 1, keys = Array.from({ length: 1 + pick(3) }, letter), isReturn = !pick(4) && start > 0;
        // Return at the start of a line puts the new one above it.
        const left = now.slice(0, start + (isReturn && !at && text ? 0 : 1)).findLast(key => key !== "\n")!;
        keys.forEach((key, j) => owners.set(key, writer) && model.typed.set(key, { after: j ? keys[j - 1]! : left, unseen: new Set(model.dead) }));
        writer.edit(() => doc.insertText(isReturn ? doc.splitParagraph(id, at, "action") : id, isReturn ? 0 : at, keys.join("")));
        step = model.letters(keys, true, isReturn);
        log.push(`${name} types ${isReturn ? "Return " : ""}${keys.join("")} after ${left}`);
      } else if (action < 6 && at < text.length) {
        const keys = [...text.slice(at, at + 1 + pick(3))];
        // Letters that both writers delete and restore are others to each of them, also without moves.
        if (keys.some(key => (owners.get(key) ?? writer) !== writer)) continue;
        for (const key of keys) owners.set(key, writer);
        writer.edit(() => doc.deleteText(id, at, keys.length));
        step = model.letters(keys, false);
        step(true);
        log.push(`${name} deletes ${keys.join("")}`);
      } else if (action < 8) {
        const kind = pick(4) ? "sceneHeading" : "section", heads = paragraphs.filter(p => p.type === "section" || p.type === kind);
        const from = heads.filter(p => p.type === kind)[pick(kind === "section" ? 2 : 4)]!, end = heads[heads.indexOf(from) + 1], to = [...heads, undefined][pick(heads.length + 1)];
        if (to === from || to === end) continue;
        move(writer, from.id, to?.id ?? null);
        step = model.move(`#${from.id}`, end && `#${end.id}`, to ? `#${to.id}` : null);
        log.push(`${name} moves ${from.id} before ${to?.id}`);
      } else {
        const back = action < 10 || !redo.length, [stack, other] = back ? [undo, redo] : [redo, undo];
        for (let last; (last = stack.pop());) if (last(!back)) { other.push(last); break; }
        writer.undo[back ? "undo" : "redo"]();
        log.push(`${name} ${back ? "undoes" : "redoes"}`);
      }
      if (step) undo.push(step), redo.length = 0;
      if (late && pick(3)) deliver(pick(2) ? jo : bea, 1 + pick(4)); else sync();
      const wrong = late ? undefined : model.check(read(jo));
      if (wrong) return `seed ${seed}: ${wrong}\n${log.join("\n")}`;
    }
    sync();
    const wrong = model.check(read(jo)) ?? ([jo, bea].some(writer => writer.moveConflicts.length) ? "a notice" : undefined);
    if (wrong) return `seed ${seed}: ${wrong}\n${log.join("\n")}`;
  } finally { all.close(); }
}

test("Undo and Redo by both writers, between moves, change exactly what the writer did", () => {
  for (let seed = 0; seed < 300; seed++) assert.equal(session(seed), undefined);
});
