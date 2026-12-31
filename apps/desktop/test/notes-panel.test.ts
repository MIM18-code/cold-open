import assert from "node:assert/strict";
import test from "node:test";
import { changeScriptNote, parseFdx, ScreenplayDoc, writeFdx, type Paragraph } from "@screenplay/engine";
import { DocumentSession } from "../src/renderer/core/session.ts";
import { countItems, filterItems, leftOut, noteAt, noteItems, sameItems, shortColor } from "../src/renderer/features/rewrite/notes.ts";
import { anchorAt, createRecord, putRecord, records, type ProjectRecord } from "../src/renderer/features/rewrite/records.ts";

const PARAGRAPHS: Paragraph[] = [
  { id: "h", sceneId: "s1", type: "sceneHeading", runs: [{ text: "INT. PIER - DAY" }] },
  { id: "a", type: "action", runs: [{ text: "Gulls circle a stalled crane." }] },
  { id: "c", type: "character", runs: [{ text: "NOOR" }] },
  { id: "d", type: "dialogue", runs: [{ text: "It moved last night." }] },
  { id: "z", type: "action", runs: [{ text: "The crane groans." }] },
];
const at = (paragraphId: string, offset: number) => ({ paragraphId, offset });
function script() {
  const s = new DocumentSession(ScreenplayDoc.fromScript({ titlePage: [], paragraphs: structuredClone(PARAGRAPHS) }));
  const add = (kind: ProjectRecord["kind"], text: string, from?: [string, number, number], extra: Partial<ProjectRecord> = {}, title = "") => {
    const record = createRecord(kind, title, text, { ...(from ? { anchor: anchorAt(s.doc, at(from[0], from[1]), at(from[0], from[2])) } : {}), author: "Dana", ...extra });
    s.edit(() => putRecord(s.doc, record));
    return record;
  };
  const pin = (text: string, from: [string, number], to: [string, number]) => s.edit(() => changeScriptNote(s.doc, null, { text, author: "Mo", color: "#ff0000" }, { from: at(...from), to: at(...to) }));
  return { s, doc: s.doc, add, pin };
}
const texts = (items: { text: string }[]) => items.map((i) => i.text);

test("script notes and records share one list in script order, with general notes after them, newest first", () => {
  const { doc, add, pin } = script();
  add("note", "older general", undefined, { });
  const newer = add("note", "newer general");
  doc.meta.set("workbench.record." + newer.id, { ...(doc.meta.get("workbench.record." + newer.id) as object), created: "2999-01-01T00:00:00.000Z" });
  pin("last line", ["z", 4], ["z", 9]);
  add("note", "on the crane", ["a", 23, 28]);
  pin("on the gulls", ["a", 0], ["a", 5]);
  add("alternative", "It moved again.", ["d", 0, 0]);
  add("beat", "not listed");
  const items = noteItems(doc);
  assert.deepEqual(texts(items), ["on the gulls", "on the crane", "It moved again.", "last line", "newer general", "older general"]);
  assert.deepEqual(items.map((i) => i.quote), ["Gulls", "crane", "It moved last night.", "crane", "", ""]);
  assert.equal(items[2]!.speaker, "NOOR");
  assert.equal(items[0]!.color, "#ff0000");
});

test("filters and counts follow where a note lives, and resolved notes stay out until asked for", () => {
  const { doc, add, pin } = script();
  pin("page", ["a", 0], ["a", 5]);
  add("note", "pinned record", ["d", 0, 2]);
  add("note", "general");
  add("note", "done", undefined, { resolved: true });
  add("cut", "", ["z", 0, 3], { paragraphs: [{ id: "x", type: "action", runs: [{ text: "Lost words." }] }] });
  add("bookmark", "", ["h", 0, 0], {}, "Start here");
  const items = noteItems(doc), only = (filter: any, query = "", showResolved = false) => filterItems(items, { filter, query, showResolved });
  assert.deepEqual(countItems(items, false), { all: 5, page: 2, general: 1, cut: 1, bookmark: 1, alternative: 0 });
  assert.equal(countItems(items, true).general, 2);
  assert.deepEqual(texts(only("page")), ["page", "pinned record"]);
  assert.deepEqual(texts(only("general")), ["general"]);
  assert.deepEqual(texts(only("general", "", true)).sort(), ["done", "general"]);
  assert.equal(only("all", "lost WORDS").length, 1);
  assert.equal(only("all", "start here").length, 1);
});

test("replies stay with their note, and one whose note is gone is listed on its own", () => {
  const { s, doc, add } = script();
  const parent = add("note", "parent");
  add("note", "reply", undefined, { parentId: parent.id });
  assert.deepEqual(texts(noteItems(doc)), ["parent"]);
  assert.deepEqual(texts(noteItems(doc)[0]!.replies), ["reply"]);
  s.edit(() => doc.meta.delete("workbench.record." + parent.id));
  assert.deepEqual(texts(noteItems(doc)), ["reply"]);
});

test("a note whose passage was deleted comes first and is marked lost", () => {
  const { s, doc, pin } = script();
  pin("on the gulls", ["a", 0], ["a", 5]);
  pin("on the last line", ["z", 0], ["z", 17]);
  s.edit(() => doc.deleteParagraph("z"));
  const items = noteItems(doc);
  assert.deepEqual(items.map((i) => [i.text, i.lost]), [["on the last line", true], ["on the gulls", false]]);
});

test("the note at the caret is the tightest one around it, and a clicked note on the same passage keeps its place", () => {
  const { doc, add, pin } = script();
  pin("across", ["a", 0], ["d", 5]);
  pin("gulls", ["a", 0], ["a", 5]);
  add("note", "crane", ["a", 23, 28]);
  const items = noteItems(doc), find = (id: string, offset: number, prefer?: string) => noteAt(doc, items, at(id, offset), prefer)?.text;
  assert.equal(find("a", 3), "gulls");
  assert.equal(find("a", 25), "crane");
  assert.equal(find("c", 1), "across");
  assert.equal(find("a", 3, items.find((i) => i.text === "across")!.key), "across");
  assert.equal(find("z", 1), undefined);
  assert.equal(find("gone", 0), undefined);
});

test("only records a format has no place for are counted as left out", () => {
  const { doc, add, pin } = script();
  pin("page", ["a", 0], ["a", 5]);
  add("alternative", "It moved again.", ["d", 0, 0]);
  assert.equal(leftOut(doc, noteItems(doc), "fdx").size, 0);
  add("alternative", "Gulls wheel.", ["a", 0, 29]);
  add("note", "general");
  const items = noteItems(doc);
  assert.equal(leftOut(doc, items, "fdx").size, 2);
  assert.equal(leftOut(doc, items, "fountain").size, 4);
  assert.equal(leftOut(doc, items, "screenplay").size, 0);
});

test("listing notes changes nothing: the script notes a Final Draft file came with are written back as they were", () => {
  const xml = '<FinalDraft DocumentType="Script" Template="No" Version="5"><Content><Paragraph Type="Action"><Text>Gulls circle a stalled crane.</Text></Paragraph></Content>' +
    '<ScriptNotes><ScriptNote Range="0,5" Color="#ffff99990000" WriterName="Mo" Custom="kept"><Paragraph><Text>Why gulls?</Text></Paragraph></ScriptNote></ScriptNotes></FinalDraft>';
  const doc = ScreenplayDoc.fromScript(parseFdx(xml)), before = writeFdx(doc.toScript()), state = doc.encodeState();
  const items = noteItems(doc);
  assert.deepEqual(items.map((i) => [i.text, i.author, i.color, i.quote]), [["Why gulls?", "Mo", "#ff9900", "Gulls"]]);
  assert.deepEqual(doc.encodeState(), state);
  assert.equal(writeFdx(doc.toScript()), before);
  assert.match(before, /<ScriptNote Range="0,5" Color="#ffff99990000" WriterName="Mo" Custom="kept">/);
});

test("typing away from the notes leaves the list as it was; editing a pinned passage doesn't", () => {
  const { s, doc, pin } = script();
  pin("page", ["a", 0], ["a", 5]);
  const before = noteItems(doc);
  s.edit(() => doc.insertText("z", 0, "Slowly, "));
  assert.equal(sameItems(before, noteItems(doc)), true);
  s.edit(() => doc.insertText("a", 2, "x"));
  assert.equal(sameItems(before, noteItems(doc)), false);
  assert.equal(records(doc).length, 0);
});

test("Final Draft's twelve-digit colors become CSS colors", () => {
  assert.equal(shortColor("#ffff99990000"), "#ff9900");
  assert.equal(shortColor("#A1b2C3"), "#A1b2C3");
  assert.equal(shortColor("red"), undefined);
});
