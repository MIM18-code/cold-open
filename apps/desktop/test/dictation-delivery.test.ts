import assert from "node:assert/strict";
import { test } from "node:test";
import { plainText, ScreenplayDoc, type Paragraph } from "@screenplay/engine";
import type { EditorBridge, Selection } from "../src/renderer/core/editor-bridge.ts";
import { DocumentSession } from "../src/renderer/core/session.ts";
import { captureDelivery, deliverElements, scriptEnd } from "../src/renderer/features/dictation/delivery.ts";

const paragraph = (id: string, text: string): Paragraph => ({ id, type: "action", runs: [{ text }] });
const session = (rows = [paragraph("first", "Earlier."), paragraph("last", "Later.")]) =>
  new DocumentSession(ScreenplayDoc.fromScript({ titlePage: [], paragraphs: rows }));
const elements = [{ type: "action" as const, text: "A dog waits outside.", uncertainty: "" }];
const editor = (selection: Selection): EditorBridge => ({ getSelection: () => selection }) as EditorBridge;
const text = (s: DocumentSession) => s.script().paragraphs.map(p => plainText(p.runs));

test("a collapsed caret in earlier text appends; later edits are kept and one undo removes only the take", () => {
  const s = session();
  const target = captureDelivery(s, editor({ anchor: { paragraphId: "first", offset: 2 }, head: { paragraphId: "first", offset: 2 } }));
  s.edit(() => s.doc.insertText("last", 6, " Still here."));
  const before = structuredClone(s.script());
  const caret = deliverElements(s, target, elements);
  assert.deepEqual(text(s), ["Earlier.", "Later. Still here.", "A dog waits outside."]);
  assert.deepEqual(caret, scriptEnd(s));
  s.undo.undo();
  assert.deepEqual(s.script(), before);
  s.undo.undo();
  assert.deepEqual(text(s), ["Earlier.", "Later."]);
});

test("repeated takes append in order and an empty last paragraph is filled", () => {
  const s = session([paragraph("first", "Earlier."), paragraph("last", "")]);
  const target = captureDelivery(s, null);
  deliverElements(s, target, elements);
  deliverElements(s, target, [{ ...elements[0]!, text: "The dog sits." }]);
  assert.deepEqual(text(s), ["Earlier.", "A dog waits outside.", "The dog sits."]);
  assert.equal(s.doc.paragraph("last").id, "last");
  s.undo.undo();
  assert.deepEqual(text(s), ["Earlier.", "A dog waits outside."]);
});

test("only the original highlighted passage is replaced, preserving surrounding text and marks", () => {
  const s = session([{ id: "first", type: "action", runs: [{ text: "Keep ", bold: true }, { text: "replace me" }, { text: " too.", italic: true }] }, paragraph("last", "Later.")]);
  const target = captureDelivery(s, editor({ anchor: { paragraphId: "first", offset: 5 }, head: { paragraphId: "first", offset: 15 } }));
  const before = structuredClone(s.script());
  deliverElements(s, target, elements);
  assert.deepEqual(text(s), ["Keep ", "A dog waits outside.", " too.", "Later."]);
  assert.equal(s.script().paragraphs[0]!.runs[0]!.bold, true);
  assert.equal(s.script().paragraphs[2]!.runs[0]!.italic, true);
  s.undo.undo();
  assert.deepEqual(s.script(), before);
});

test("editing a highlighted source, changing documents or becoming read-only refuses replacement", () => {
  const s = session();
  const target = captureDelivery(s, editor({ anchor: { paragraphId: "first", offset: 0 }, head: { paragraphId: "first", offset: 8 } }));
  s.edit(() => s.doc.insertText("first", 0, "Changed. "));
  const before = structuredClone(s.script());
  assert.throws(() => deliverElements(s, target, elements), /passage changed/);
  assert.deepEqual(s.script(), before);
  assert.throws(() => deliverElements(session(), target, elements), /document changed/);
  s.setReadOnly(true);
  assert.throws(() => captureDelivery(s, null), /read-only/);
  assert.throws(() => deliverElements(s, target, elements), /document changed/);
});

test("a take after a waiting cue fills it, and the next take by the same speaker gets its own cue", () => {
  const line = (text: string) => [{ type: "character" as const, text: "MAYA", uncertainty: "" }, { type: "dialogue" as const, text, uncertainty: "" }];
  for (const rows of [[{ ...paragraph("cue", "MAYA"), type: "character" as const }],
    [{ ...paragraph("cue", "MAYA"), type: "character" as const }, { ...paragraph("empty", ""), type: "dialogue" as const }]]) {
    const s = session(rows);
    const target = captureDelivery(s, null);
    deliverElements(s, target, line("The bus is late."));
    deliverElements(s, target, line("It is always late."));
    assert.deepEqual(s.script().paragraphs.map(p => [p.type, plainText(p.runs)]),
      [["character", "MAYA"], ["dialogue", "The bus is late."], ["character", "MAYA"], ["dialogue", "It is always late."]]);
  }
});

test("a take goes above the empty last line the writer has moved to, and after one with words on it", () => {
  const s = session([paragraph("first", "Earlier."), paragraph("mine", "")]);
  const target = captureDelivery(s, null);
  deliverElements(s, target, elements, "mine");
  assert.deepEqual(text(s), ["Earlier.", "A dog waits outside.", ""]);
  assert.equal(s.script().paragraphs.at(-1)!.id, "mine");
  s.edit(() => s.doc.insertText("mine", 0, "She wa"));
  deliverElements(s, target, elements, "mine");
  assert.deepEqual(text(s), ["Earlier.", "A dog waits outside.", "She wa", "A dog waits outside."]);
  // Also when it is the only line there is.
  const blank = session([paragraph("only", "")]);
  deliverElements(blank, captureDelivery(blank, null), elements, "only");
  assert.deepEqual(text(blank), ["A dog waits outside.", ""]);
  assert.equal(blank.script().paragraphs.at(-1)!.id, "only");
  // One the writer is not on is where the take was to go.
  const start = session([paragraph("only", "")]);
  deliverElements(start, captureDelivery(start, null), elements);
  assert.deepEqual(text(start), ["A dog waits outside."]);
});

test("before END OF ACT too, a take goes above the empty line the writer is on, and that line keeps its place", () => {
  const act: Paragraph = { id: "act", type: "newAct", runs: [{ text: "ACT ONE" }] }, end: Paragraph = { id: "end", type: "endOfAct", runs: [{ text: "END OF ACT ONE" }] };
  const s = session([paragraph("first", "Earlier."), paragraph("mine", ""), end]);
  const before = structuredClone(s.script());
  deliverElements(s, captureDelivery(s, null), elements, "mine");
  assert.deepEqual(s.script().paragraphs.map((p) => [p.id === "mine", plainText(p.runs)]), [[false, "Earlier."], [false, "A dog waits outside."], [true, ""], [false, "END OF ACT ONE"]]);
  s.undo.undo();
  assert.deepEqual(s.script(), before);
  // Nothing else in the act yet: the take is still inside it.
  const bare = session([act, paragraph("mine", ""), end]);
  deliverElements(bare, captureDelivery(bare, null), elements, "mine");
  assert.deepEqual(text(bare), ["ACT ONE", "A dog waits outside.", "", "END OF ACT ONE"]);
  // A line below the act's end is the writer's own as well.
  const below = session([paragraph("first", "Earlier."), end, paragraph("mine", "")]);
  deliverElements(below, captureDelivery(below, null), elements, "mine");
  assert.deepEqual(text(below), ["Earlier.", "A dog waits outside.", "END OF ACT ONE", ""]);
});

test("empty lines made since the take began are not filled, wherever the caret is now", () => {
  const end: Paragraph = { id: "end", type: "endOfAct", runs: [{ text: "END OF ACT ONE" }] };
  for (const tail of [[], [end]]) {
    const s = session([paragraph("first", "Earlier."), ...tail]), target = captureDelivery(s, null);
    s.edit(() => { s.doc.insertParagraph(1, paragraph("one", "")); s.doc.insertParagraph(2, paragraph("two", "")); });
    deliverElements(s, target, elements, tail.length ? "two" : undefined);
    assert.deepEqual(s.script().paragraphs.slice(0, 4).map((p) => plainText(p.runs) || p.id), ["Earlier.", "A dog waits outside.", "one", "two"]);
  }
  // The one that was there is still filled, above the writer's new one.
  const s = session([paragraph("first", "Earlier."), paragraph("waiting", "")]), target = captureDelivery(s, null);
  s.edit(() => s.doc.insertParagraph(2, paragraph("mine", "")));
  deliverElements(s, target, elements, "mine");
  assert.deepEqual(s.script().paragraphs.map((p) => [p.id, plainText(p.runs)]), [["first", "Earlier."], ["waiting", "A dog waits outside."], ["mine", ""]]);
});

test("a take does not come between a name the writer has just typed and the line under it", () => {
  const s = session([paragraph("first", "Earlier.")]), target = captureDelivery(s, null);
  s.edit(() => {
    s.doc.insertParagraph(1, { id: "cue", type: "character", runs: [{ text: "MAYA" }] });
    s.doc.insertParagraph(2, { id: "mine", type: "dialogue", runs: [] });
  });
  deliverElements(s, target, elements, "mine");
  assert.deepEqual(text(s), ["Earlier.", "A dog waits outside.", "MAYA", ""]);
  // A name that waited when the take began gets the take's line, above the one the writer has started.
  const waiting = session([{ id: "cue", type: "character", runs: [{ text: "MAYA" }] }]), line = captureDelivery(waiting, null);
  waiting.edit(() => waiting.doc.insertParagraph(1, { id: "mine", type: "dialogue", runs: [] }));
  deliverElements(waiting, line, [{ type: "dialogue", text: "The bus is late.", uncertainty: "" }], "mine");
  assert.deepEqual(text(waiting), ["MAYA", "The bus is late.", ""]);
});

test("what the writer adds to a speech while a take runs stays with its speaker", () => {
  const say = (type: "character" | "dialogue" | "parenthetical", text: string) => ({ type, text, uncertainty: "" });
  const row = (id: string, type: Paragraph["type"], text = ""): Paragraph => ({ id, type, runs: text ? [{ text }] : [] });
  const cue = row("cue", "character", "MAYA"), said = row("said", "dialogue", "Hello."), aside = row("aside", "parenthetical", "(whispering)"), mine = row("mine", "dialogue"), act = row("act", "endOfAct", "END OF ACT ONE");
  const leo = [say("character", "LEO"), say("dialogue", "Hi.")];
  const deliver = (there: Paragraph[], added: Paragraph[], take: typeof leo, tail: Paragraph[] = []) => {
    const s = session([...there, ...tail]), target = captureDelivery(s, null);
    s.edit(() => added.forEach((line, i) => s.doc.insertParagraph(there.length + i, line)));
    const before = structuredClone(s.script());
    const caret = deliverElements(s, target, take, "mine"), result = text(s);
    assert.equal(plainText(s.doc.paragraph(caret.paragraphId).runs), take.at(-1)!.text);
    s.undo.undo();
    assert.deepEqual(s.script(), before);
    return result;
  };
  for (const tail of [[], [act]]) {
    const end = tail.map(({ runs }) => plainText(runs));
    assert.deepEqual(deliver([cue], [aside, mine], leo, tail), ["MAYA", "(whispering)", "", "LEO", "Hi.", ...end]);
    assert.deepEqual(deliver([cue], [mine], leo, tail), ["MAYA", "", "LEO", "Hi.", ...end]);
    assert.deepEqual(deliver([cue, said], [aside, mine], leo, tail), ["MAYA", "Hello.", "(whispering)", "", "LEO", "Hi.", ...end]);
    // Empty lines after the speech stay the writer's, below the take.
    assert.deepEqual(deliver([cue], [aside, mine, row("next", "action")], leo, tail), ["MAYA", "(whispering)", "", "LEO", "Hi.", "", ...end]);
  }
  // Words of her own, with or without her name, still go straight under her name.
  assert.deepEqual(deliver([cue], [aside, mine], [say("dialogue", "Late.")]), ["MAYA", "Late.", "(whispering)", ""]);
  assert.deepEqual(deliver([cue], [aside, mine], [say("character", "MAYA"), say("dialogue", "Late.")]), ["MAYA", "Late.", "(whispering)", ""]);
  assert.deepEqual(deliver([cue], [aside, mine], [say("dialogue", "Late."), ...leo]), ["MAYA", "(whispering)", "", "Late.", "LEO", "Hi."]);
  // A whole speech of the writer's own goes below the take.
  assert.deepEqual(deliver([paragraph("first", "Rain.")], [cue, aside, mine], leo), ["Rain.", "LEO", "Hi.", "MAYA", "(whispering)", ""]);
});

test("a script that ends with an End of Act line keeps the take inside the act", () => {
  const end: Paragraph = { id: "end", type: "endOfAct", runs: [{ text: "END OF ACT ONE" }] };
  const s = session([paragraph("first", "Earlier."), end]);
  assert.deepEqual(scriptEnd(s), { paragraphId: "first", offset: 8 });
  const target = captureDelivery(s, null);
  deliverElements(s, target, elements);
  deliverElements(s, target, [{ ...elements[0]!, text: "The dog sits." }]);
  assert.deepEqual(text(s), ["Earlier.", "A dog waits outside.", "The dog sits.", "END OF ACT ONE"]);
  assert.equal(s.script().paragraphs.at(-1)!.type, "endOfAct");
  s.undo.undo();
  assert.deepEqual(text(s), ["Earlier.", "A dog waits outside.", "END OF ACT ONE"]);
  // Nothing between the act's two lines: the take stays after them, as before.
  const empty = session([{ id: "act", type: "newAct", runs: [{ text: "ACT ONE" }] }, end]);
  assert.equal(scriptEnd(empty)!.paragraphId, "end");
});
