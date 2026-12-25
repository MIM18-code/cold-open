// The script's own formatting in its Y.Text (body-text.ts): what one writer sets never runs on because of another's edit.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Y from "yjs";

import { ownMarkers } from "../src/body-text.ts";
import { moveScene, plainText, sceneBlocks, ScreenplayDoc, setSceneColor, type Paragraph } from "../src/index.ts";

const LINES: Paragraph[] = ([
  ["h1", "sceneHeading", "INT. BARN - DAY"], ["a1", "action", "Hay falls slowly down."], ["h2", "sceneHeading", "EXT. YARD - DAY"],
  ["a2", "action", "Hens scatter."], ["h3", "sceneHeading", "INT. SILO - NIGHT"], ["a3", "action", "Dust settles."],
] as const).map(([id, type, text]) => ({ id, type, runs: [{ text }], ...(type === "sceneHeading" ? { sceneId: id } : {}) }));

interface Pair { a: ScreenplayDoc; b: ScreenplayDoc; undo: Y.UndoManager; sync: () => void }

/** Runs with either writer having the lower client ID, which decides who comes first at one place. */
function writers(run: (pair: Pair) => void): void {
  for (const [first, second] of [[10, 20], [20, 10]]) {
    const origin = new Y.Doc();
    origin.clientID = 1;
    const base = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: LINES }, origin).encodeState();
    const [a, b] = [first!, second!].map((client) => {
      const doc = ScreenplayDoc.fromUpdate(base);
      doc.ydoc.clientID = client;
      return doc;
    }) as [ScreenplayDoc, ScreenplayDoc];
    const sync = () => {
      for (let round = 0; round < 2; round++) for (const [to, from] of [[b, a], [a, b]] as const) to.applyUpdate(Y.encodeStateAsUpdate(from.ydoc, Y.encodeStateVector(to.ydoc)), "remote");
      assert.deepEqual(a.toScript(), b.toScript());
    };
    run({ a, b, undo: new Y.UndoManager([a.body, a.meta], { captureTimeout: 0 }), sync });
  }
}

/** Each line as "id:type:text", with its bold text in stars and any other field after it. */
const lines = (doc: ScreenplayDoc) => doc.paragraphs().map(({ id, type, runs, sceneId, ...rest }) =>
  [id, type, runs.map((run) => run.bold ? `*${run.text}*` : run.text).join("") + (Object.keys(rest).length ? ` ${JSON.stringify(rest)}` : "")].join(":"));
const line = (doc: ScreenplayDoc, id: string) => lines(doc).find((text) => text.startsWith(`${id}:`));
const unchanged = (doc: ScreenplayDoc, ...ids: string[]) => {
  for (const id of ids) {
    const { type, runs, sceneId } = LINES.find((paragraph) => paragraph.id === id)!;
    assert.deepEqual(doc.paragraph(id), { id, type, runs, ...(sceneId ? { sceneId } : {}) });
  }
};
/** Each character with its attributes: toDelta() also starts a new piece at a marker that changes nothing. */
const characters = (body: Y.Text) => (body.toDelta() as { insert: string; attributes?: object }[]).flatMap(({ insert, attributes = {} }) =>
  [...insert].map((char) => char + JSON.stringify(Object.entries(attributes).sort())));
const markers = ({ body }: ScreenplayDoc) => {
  let count = 0;
  for (let item = body._start; item; item = item.right) if (!item.deleted && item.content instanceof Y.ContentFormat) count++;
  return count;
};

test("a change that keeps some text as it is goes on after it, also with no attributes given", () => {
  const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [{ id: "a", type: "action", runs: [{ text: "ABCDE" }] }] });
  doc.body.applyDelta([{ retain: 1 }, { retain: 2, attributes: {} }, { delete: 1 }]);
  assert.equal(plainText(doc.paragraphs()[0]!.runs), "ABDE");
});

test("one writer's edits do what they do in any Y.Text", () => {
  for (let seed = 1; seed <= 300; seed++) {
    let state = seed;
    const pick = (count: number) => Math.floor((state = (state * 1664525 + 1013904223) % 4294967296) / 4294967296 * count);
    const attributes = () => Object.fromEntries(["bold", "color", "id"].filter(() => pick(2)).map((key) => [key, pick(4) ? pick(3) + 1 : null]));
    const [own, plain] = [new Y.Doc().getText(), new Y.Doc().getText()];
    ownMarkers(own);
    const deltas: unknown[] = [];
    const copy = new Y.Doc().getText();
    own.observe((event) => { deltas.push(event.delta); copy.applyDelta(event.delta); });
    for (let step = 0; step < 40; step++) {
      const at = pick(own.length + 1), length = pick(own.length - at + 1), given = attributes(), text = "abcdefgh".slice(0, 1 + pick(4));
      const edit = [
        (body: Y.Text) => body.insert(at, text, { ...given }),
        (body: Y.Text) => { if (length) body.delete(at, length); },
        (body: Y.Text) => { if (length) body.format(at, length, { ...given }); },
        (body: Y.Text) => body.applyDelta([...(at ? [{ retain: at }] : []), { insert: text, attributes: { ...given } }, ...(length ? [{ delete: length }] : []), { insert: "z" }]),
      ][pick(4)]!;
      edit(own);
      edit(plain);
      assert.deepEqual(characters(own), characters(plain), `seed ${seed}, step ${step}`);
      // Observers are told of the text, not of formatting alone.
      assert.equal(copy.toString(), own.toString());
    }
    own.delete(0, own.length);
    assert.equal(own.length, 0);
  }
});

test("an edit that starts near the last one writes what it writes from the start of the script", () => {
  for (let seed = 1; seed <= 8; seed++) {
    let state = seed;
    const pick = (count: number) => Math.floor((state = (state * 1664525 + 1013904223) % 4294967296) / 4294967296 * count);
    const edits = Array.from({ length: 120 }, (_, i) => ({ what: pick(12), at: pick(3) ? 24_000 / 120 * i + pick(400) : pick(24_000), length: 1 + pick(90), value: pick(4) ? pick(3) + 1 : null }));
    const texts = [true, false].map((isNear) => {
      const doc = new Y.Doc(), body = doc.getText();
      doc.clientID = 1;
      ownMarkers(body);
      for (let i = 0; i < 400; i++) body.applyDelta([{ retain: body.length }, { insert: "\n", attributes: { id: i } }, { insert: "A line of the script that is long enough to count.".slice(i % 9) }]);
      doc.transact((transaction) => {
        for (const { what, at, length, value } of edits) {
          // After an edit at the start, the next one goes from there.
          if (!isNear) body.applyDelta([{ retain: 1 }]);
          const split = (index: number) => Y.getItemCleanStart(transaction, Y.createRelativePositionFromTypeIndex(body, index).item!);
          const start = Math.min(at, body.length - 200), attributes = { [what % 2 ? "bold" : "id"]: value };
          if (what < 3) body.insert(start, "word", what ? undefined : attributes);
          else if (what < 5) body.insert(start, "\n", { id: `new ${at}` });
          else if (what < 7) body.delete(start, length);
          else if (what < 9) body.format(start, length, attributes);
          else if (what < 11) body.applyDelta([{ retain: start }, { delete: length }, { insert: "other words" }, { retain: length }, { retain: length, attributes }]);
          // As Undo and a co-writer's changes do, without going through the text's own functions.
          else split(start >> 1).delete(transaction);
          if (start > 5_200) split(start - 5_000 - length);
        }
      });
      const items: unknown[] = [];
      for (let item = body._start; item; item = item.right) for (let i = 0; i < item.length; i++)
        items.push([item.id.client, item.id.clock + i, item.deleted, item.content instanceof Y.ContentFormat && !item.deleted ? [item.content.key, item.content.value] : ""]);
      return items;
    });
    assert.deepEqual(texts[0], texts[1], `seed ${seed}`);
  }
});

test("a deleted line takes its markers along, and Undo brings them back", () => {
  writers(({ a, undo }) => {
    const before = markers(a), text = lines(a);
    a.format("a1", 4, 5, { bold: true });
    undo.stopCapturing();
    a.deleteParagraph("a1");
    assert.ok(markers(a) < before);
    undo.undo();
    assert.equal(line(a, "a1"), "a1:action:Hay *falls* slowly down.");
    undo.undo();
    assert.deepEqual(lines(a), text);
    assert.equal(markers(a), before);
  });
});

test("two deletions at the same moment, or Undo after a co-writer's, leave the formatting of all other lines alone", () => {
  writers(({ a, b, sync }) => {
    a.format("a1", 4, 5, { bold: true });
    a.format("a1", 10, 6, { bold: true });
    sync();
    a.deleteText("a1", 4, 6);
    b.deleteText("a1", 9, 7);
    sync();
    assert.equal(line(a, "a1"), "a1:action:Hay  down.");
    unchanged(a, "h2", "a2", "h3", "a3");
  });
  writers(({ a, b, undo, sync }) => {
    a.format("a1", 4, 5, { bold: true });
    b.format("a1", 10, 6, { bold: true });
    sync();
    undo.stopCapturing();
    b.deleteText("a1", 9, 1);
    sync();
    undo.undo();
    sync();
    assert.equal(line(a, "a1"), "a1:action:Hay falls*slowly* down.");
    unchanged(a, "h2", "a2", "h3", "a3");
  });
});

test("Undo of a field or a mark that a co-writer has changed since does not give it to the lines below", () => {
  writers(({ a, b, undo, sync }) => {
    setSceneColor(a, "h1", "#ff0000");
    sync();
    setSceneColor(b, "h1", "#00ff00");
    sync();
    undo.undo();
    sync();
    unchanged(a, "a1", "h2", "a2", "h3", "a3");
  });
  writers(({ a, b, undo, sync }) => {
    a.format("a1", 0, 22, { bold: true });
    sync();
    b.format("a1", 4, 5, { bold: false });
    sync();
    undo.undo();
    sync();
    unchanged(a, "h2", "a2", "h3", "a3");
  });
});

test("an emptied line keeps its type, and so does the line below it, whatever a co-writer does there", () => {
  for (const edit of [
    (doc: ScreenplayDoc) => void doc.splitParagraph("a1", 0),
    (doc: ScreenplayDoc) => doc.deleteParagraph("a1"),
    (doc: ScreenplayDoc) => doc.setType("a1", "transition"),
    (doc: ScreenplayDoc) => void moveScene(doc, "h3", "h2"),
  ]) writers(({ a, b, sync }) => {
    a.deleteText("a1", 0, 22);
    edit(b);
    sync();
    unchanged(a, "h1", "h2", "a2", "h3", "a3");
  });
});

test("Backspace on an empty line leaves the line below it alone in a script that beta 43 wrote", () => {
  const old = new Y.Doc(), body = old.getText("body");
  Y.applyUpdate(old, ScreenplayDoc.fromScript({ titlePage: [], paragraphs: LINES }).encodeState());
  // Return twice, a whole line put into the first of the two, and Return after that.
  const at = body.toString().indexOf("\nEXT."), after = "Say it again.";
  body.insert(at, "\n", { id: "n1", type: "dialogue" });
  body.insert(at + 1, "\n", { id: "n2", type: "dialogue" });
  body.insert(at + 2, "I never said that.", {});
  body.insert(at + 1, after, {});
  body.insert(at + 1 + after.length, "\n", { id: "n3", type: "dialogue" });
  const doc = ScreenplayDoc.fromUpdate(Y.encodeStateAsUpdate(old));
  assert.equal(line(doc, "n3"), "n3:dialogue:");
  doc.mergeWithPrevious("n3");
  assert.equal(line(doc, "n2"), "n2:dialogue:I never said that.");
  unchanged(doc, "a1", "h2", "a2");
});

test("a change to a line stays on it when a co-writer puts lines above it at the same moment", () => {
  writers(({ a, b, sync }) => {
    a.setType("h2", "action");
    b.splitParagraph("a1", 22);
    moveScene(b, "h3", "h2");
    sync();
    assert.equal(a.paragraph("h2").type, "action");
    unchanged(a, "a1", "h3", "a3");
  });
  writers(({ a, b, sync }) => {
    setSceneColor(a, "h2", "#ff0000");
    moveScene(b, "h3", "h2");
    sync();
    unchanged(a, "h1", "a1", "h3", "a3", "a2");
    assert.notDeepEqual(a.paragraph("h2"), LINES[2]);
  });
});

test("a scene that a co-writer drops below a line being set in bold is not bold", () => {
  writers(({ a, b, sync }) => {
    a.format("a1", 10, 12, { bold: true });
    moveScene(b, "h3", "h2");
    sync();
    assert.deepEqual(sceneBlocks(a.paragraphs()).map((scene) => scene.sceneId), ["h1", "h3", "h2"]);
    assert.equal(line(a, "a1"), "a1:action:Hay falls *slowly down.*");
    unchanged(a, "h3", "a3", "h2", "a2");
  });
});

test("what a co-writer types at the end of a line stays there when Undo brings back the deleted line below", () => {
  writers(({ a, b, undo, sync }) => {
    a.deleteParagraph("a2");
    sync();
    b.insertText("h2", 15, "!");
    sync();
    undo.undo();
    sync();
    assert.equal(plainText(a.paragraph("h2").runs), "EXT. YARD - DAY!");
    unchanged(a, "a2");
  });
});

// Yjs does so at the start of the text and beside deleted text.
test("a reader whose Yjs tidies its own copy, as Backlot's does, still has the script after Undo", () => writers(({ a, b, undo, sync }) => {
  const reader = new Y.Doc(), text = reader.getText("body");
  const follow = () => {
    sync();
    Y.applyUpdate(reader, Y.encodeStateAsUpdate(a.ydoc, Y.encodeStateVector(reader)), "remote");
    assert.deepEqual(characters(text), characters(a.body));
  };
  follow();
  b.format("a2", 0, 12, { bold: true });
  follow();
  const count = markers(a), before = a.toScript();
  for (const changes of [
    [() => a.setType("h1", "action")],
    [() => a.setType("a1", "dialogue"), () => a.deleteText("h1", 12, 3)],
    [() => a.format("a2", 0, 12, { bold: false }), () => a.deleteParagraph("h2")],
    [() => a.deleteRange({ paragraphId: "h1", offset: 4 }, { paragraphId: "a2", offset: 5 })],
  ]) {
    for (const change of changes) { change(); follow(); }
    assert.ok(markers(a) <= count, "nothing hidden is left");
    for (const _ of changes) { undo.undo(); follow(); }
    assert.deepEqual(a.toScript(), before);
  }
}));

test("reading a change never edits the script", () => {
  writers(({ a, b, sync }) => {
    let updates = 0;
    b.body.observe((event) => { void event.delta; void event.changes; });
    b.ydoc.on("update", (_update, origin) => { if (origin !== "remote") updates++; });
    a.format("a1", 0, 9, { bold: true });
    a.setType("a2", "general");
    a.insertParagraph(3, { type: "general", runs: [{ text: "New." }] });
    sync();
    assert.equal(updates, 0);
  });
});
