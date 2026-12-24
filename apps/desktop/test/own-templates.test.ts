// The writer's own templates: what one keeps, what it must leave behind, that every script made from one is a
// document of its own, and that the store takes only plain names and survives damaged files and planted links.
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as Y from "yjs";
import {
  addStructurePoint, applyTag, changeScriptNote, currentRevisionSet, hasSceneNumbers, markInserted, newRevisionSet, NO_REVISIONS, numberScenes, omitScene, paginate, lockPages,
  pageLocks, plainText, readStyle, revisionState, sceneNumbersLocked, scriptNotes, setRevisionState, setSceneNumbersLocked, structurePoints, tagDefinitions,
  templateScript, templateStyle, writeStyle, ScreenplayDoc, type Paragraph,
} from "@screenplay/engine";

import { TemplateStore } from "../src/main/templates/store.ts";
import { decodeNative, encodeNative, mergeNativeFromDisk, sharesHistory } from "../src/renderer/core/fileformat.ts";
import { HISTORY_ID_KEY } from "../src/renderer/core/session.ts";
import { encodeTemplate, sessionFromTemplate } from "../src/renderer/features/document-style/own-templates.ts";
import { historyId } from "../src/renderer/features/history/identity.ts";
import { ownTemplateName, ownTemplateRef, templateName } from "../src/shared/channels/templates.ts";

const SMART = "editor.smartType.v1";
const words = (doc: ScreenplayDoc) => doc.paragraphs().map((p) => [p.type, plainText(p.runs)]);

/** A multi-camera production draft with everything a template must not keep. */
function production(): ScreenplayDoc {
  const style = templateStyle("multiCamera");
  style.page.top = 1.25;
  style.elements.dialogue.left = 2.25;
  const paragraphs: Paragraph[] = [
    { id: "act1", type: "newAct", runs: [{ text: "ACT ONE" }] },
    { id: "s1", sceneId: "s1", type: "sceneHeading", runs: [{ text: "INT. BAKERY - DAY" }] },
    { id: "a1", type: "action", runs: [{ text: "NELL KNEADS " }, { text: "slowly", italic: true }, { text: " ask Pat", note: true }] },
    { id: "n1", type: "note", runs: [{ text: "Private worry about this scene" }] },
    { id: "c1", type: "character", runs: [{ text: "NELL" }], dual: { block: "dd", side: 1 } },
    { id: "d1", type: "dialogue", runs: [{ text: "Morning." }], dual: { block: "dd", side: 1 } },
    { id: "c2", type: "character", runs: [{ text: "OTIS" }], dual: { block: "dd", side: 2 } },
    { id: "d2", type: "dialogue", runs: [{ text: "Is it?" }], dual: { block: "dd", side: 2 } },
    { id: "end1", type: "endOfAct", runs: [{ text: "END OF ACT ONE" }] },
    { id: "act2", type: "newAct", runs: [{ text: "ACT TWO" }] },
    { id: "s2", sceneId: "s2", type: "sceneHeading", runs: [{ text: "INT. CELLAR - NIGHT" }] },
    { id: "a2", type: "action", runs: [{ text: "A secret cut scene." }] },
    { id: "s3", sceneId: "s3", type: "sceneHeading", runs: [{ text: "EXT. ALLEY - NIGHT" }] },
    { id: "a3", type: "action", runs: [{ text: "RAIN." }] },
    { id: "end2", type: "endOfAct", runs: [{ text: "END OF ACT TWO" }] },
  ];
  const fdx = writeStyle({ titlePage: [], paragraphs: [] }, style);
  fdx.after.push(
    { name: "SmartType", attrs: [], children: [{ name: "Characters", attrs: [], children: [{ name: "Character", attrs: [], children: ["NELL"] }] }] },
    { name: "SceneNumberOptions", attrs: [["LeftLocation", "0.75"]], children: [] },
    { name: "TitlePage", attrs: [], children: [{ name: "Content", attrs: [], children: [{ name: "Paragraph", attrs: [["Alignment", "Center"]], children: [
      { name: "Text", attrs: [["RevisionID", "2"], ["Font", "Courier Final Draft"]], children: ["THE BAKERY"] },
      { name: "ScriptNote", attrs: [], children: ["title worry"] },
    ] }] }] },
    { name: "Actors", attrs: [], children: [{ name: "Actor", attrs: [["Name", "Man 1"]], children: [] }] },
  );
  const doc = ScreenplayDoc.fromScript({ titlePage: [{ key: "Title", values: ["The Bakery"] }], paragraphs, fdx, template: "multiCamera" });
  numberScenes(doc);
  setSceneNumbersLocked(doc, true);
  omitScene(doc, "s2");
  const set = newRevisionSet(NO_REVISIONS, { name: "Blue draft" });
  setRevisionState(doc, { sets: [set], currentSetId: set.id, tracking: true, showMarks: true });
  markInserted(doc, doc.body.toString().lastIndexOf("RAIN."), "RAIN", set.id);
  applyTag(doc, { paragraphId: "a3", offset: 0 }, { paragraphId: "a3", offset: 4 }, "Props", "Secret umbrella");
  changeScriptNote(doc, null, { text: "Script note text", author: "M", color: "" }, { from: { paragraphId: "a3", offset: 0 }, to: { paragraphId: "a3", offset: 4 } });
  lockPages(doc, paginate(doc.toScript()));
  addStructurePoint(doc, { name: "Midpoint", position: 0.5, sceneId: "s3" });
  doc.meta.set(SMART, { names: ["NELL", 7], locations: ["BAKERY"], transitions: [], times: [], extensions: [], excluded: ["PAT"], stray: ["X"] });
  doc.meta.set(HISTORY_ID_KEY, "history-of-the-original");
  for (const key of ["backlot.baseline.v1.x", "workbench.record.x", "trackChanges.enabled", "trackChanges.edit.x", "tableRead.cast.x", "phone.receipt.x"]) doc.meta.set(key, "carried");
  return doc;
}

test("the source draft really has what the template must drop", () => {
  const doc = production();
  assert.ok(currentRevisionSet(revisionState(doc)) && pageLocks(doc)?.length && sceneNumbersLocked(doc) && scriptNotes(doc).length && tagDefinitions(doc.toScript()).length);
  const file = JSON.stringify(doc.toScript());
  for (const secret of ["Secret umbrella", "Script note text", "A secret cut scene.", "Private worry", "ask Pat", "Blue draft", "RevisionID", "TagNumber"]) assert.ok(file.includes(secret), secret);
});

for (const keepText of [true, false]) {
  test(`a template ${keepText ? "with" : "without"} the text leaves production data, notes and identities behind`, () => {
    const source = production(), before = JSON.stringify(source.toScript());
    const data = encodeTemplate(source, "Sitcom", keepText);
    assert.equal(JSON.stringify(source.toScript()), before, "the script itself is untouched");
    const { doc, header, historyId: carried } = decodeNative(data);
    const session = sessionFromTemplate(data);
    assert.equal(carried, null);
    assert.equal(header.historyId, null);
    for (const made of [doc, session.doc]) {
      assert.equal(revisionState(made).sets.length, 0);
      assert.equal(pageLocks(made), null);
      assert.equal(sceneNumbersLocked(made), false);
      assert.equal(scriptNotes(made).length, 0);
      assert.equal(made.scriptNoteAnchors.size, 0);
      assert.equal(tagDefinitions(made.toScript()).length, 0);
      assert.deepEqual([...made.meta.keys()].filter((key) => !["schema", "titlePage", "fdx", "template", SMART].includes(key) && !key.startsWith("structurePoint.")), []);
      const ids = new Set(source.paragraphs().map((p) => p.id));
      assert.ok(made.paragraphs().every((p) => !ids.has(p.id) && (!p.sceneId || !ids.has(p.sceneId))));
      assert.equal(sharesHistory(made, encodeNative(source)), false);
    }
    // The file's bytes, which hold deleted text too, not only what the document reads as now.
    const raw = Buffer.concat([Buffer.from(data), Buffer.from(encodeNative(session.doc))]).toString("latin1");
    for (const secret of ["Secret umbrella", "Script note text", "secret cut scene", "Private worry", "ask Pat", "title worry", "Blue draft", "RevisionID", "TagNumber", "ColdOpenLocked", "history-of-the-original", "carried", "Man 1"])
      assert.ok(!raw.includes(secret), secret);
    if (!keepText) for (const text of ["KNEADS", "Morning.", "RAIN"]) assert.ok(!raw.includes(text), text);
  });

  test(`a template ${keepText ? "with" : "without"} the text keeps layout, title page, SmartType and numbering`, () => {
    const source = production(), session = sessionFromTemplate(encodeTemplate(source, "Sitcom", keepText)), script = session.script();
    assert.deepEqual(readStyle(script), readStyle(source.toScript()));
    assert.equal(readStyle(script).page.top, 1.25);
    assert.equal(script.template, "multiCamera");
    assert.deepEqual(script.titlePage, [{ key: "Title", values: ["The Bakery"] }]);
    const nodes = JSON.stringify(script.fdx);
    for (const kept of ["THE BAKERY", '"SmartType"', '"LeftLocation"']) assert.ok(nodes.includes(kept), kept);
    assert.deepEqual(session.doc.meta.get(SMART), { names: ["NELL"], locations: ["BAKERY"], transitions: [], times: [], extensions: [], excluded: ["PAT"] });
    assert.deepEqual(structurePoints(session.doc).map((p) => [p.name, p.position]), [["Midpoint", 0.5]]);
    numberScenes(session.doc);
    assert.equal(session.doc.paragraphs().find((p) => p.type === "sceneHeading")!.sceneNumber, "A");
  });
}

test("the text keeps its elements, formatting and dual dialogue, with scenes numbered afresh", () => {
  const session = sessionFromTemplate(encodeTemplate(production(), "Sitcom", true));
  assert.equal(session.pristine, true);
  assert.equal(session.undo.canUndo(), false);
  assert.equal(session.name, "Untitled");
  assert.deepEqual(words(session.doc), [
    ["newAct", "ACT ONE"], ["sceneHeading", "INT. BAKERY - DAY"], ["action", "NELL KNEADS slowly"], ["character", "NELL"], ["dialogue", "Morning."],
    ["character", "OTIS"], ["dialogue", "Is it?"], ["endOfAct", "END OF ACT ONE"], ["newAct", "ACT TWO"], ["sceneHeading", "EXT. ALLEY - NIGHT"], ["action", "RAIN."], ["endOfAct", "END OF ACT TWO"],
  ]);
  const paragraphs = session.doc.paragraphs();
  assert.ok(paragraphs[2]!.runs.some((run) => run.italic && run.text === "slowly"));
  assert.deepEqual(paragraphs.slice(3, 7).map((p) => p.dual?.side), [1, 1, 2, 2]);
  assert.ok(paragraphs[3]!.dual!.block === paragraphs[6]!.dual!.block && paragraphs[3]!.dual!.block !== "dd");
  assert.deepEqual(paragraphs.filter((p) => p.type === "sceneHeading").map((p) => p.sceneNumber), ["A", "B"]);
  assert.equal(structurePoints(session.doc)[0]!.sceneId, paragraphs[9]!.sceneId);
});

test("without the text, acts keep their headings and one empty line each; no acts leaves one empty scene heading", () => {
  assert.deepEqual(words(sessionFromTemplate(encodeTemplate(production(), "Sitcom", false)).doc), [
    ["newAct", "ACT ONE"], ["sceneHeading", ""], ["endOfAct", "END OF ACT ONE"], ["newAct", "ACT TWO"], ["action", ""], ["endOfAct", "END OF ACT TWO"],
  ]);
  // The built-in structure comes out as it went in.
  const drama = ScreenplayDoc.fromScript(templateScript("oneHourDrama"));
  assert.deepEqual(words(sessionFromTemplate(encodeTemplate(drama, "Drama", false)).doc), words(drama));
  const feature = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
    { id: "s", sceneId: "s", type: "sceneHeading", runs: [{ text: "INT. BARN - DAY" }] }, { id: "a", type: "action", runs: [{ text: "Hay." }] }] });
  const plain = sessionFromTemplate(encodeTemplate(feature, "Feature", false));
  assert.deepEqual(words(plain.doc), [["sceneHeading", ""]]);
  assert.equal(plain.script().fdx, undefined);
  assert.equal(hasSceneNumbers(plain.doc.paragraphs()), false);
  // Pages before the first act heading get a heading of their own.
  const teaser = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
    { id: "s", sceneId: "s", type: "sceneHeading", runs: [{ text: "INT. BARN - DAY" }] }, { id: "n", type: "newAct", runs: [{ text: "ACT ONE" }] }] });
  assert.deepEqual(words(sessionFromTemplate(encodeTemplate(teaser, "Teaser", false)).doc), [["sceneHeading", ""], ["newAct", "ACT ONE"], ["action", ""]]);
});

test("two scripts from one template have their own identities, and co-writing one never reaches the other", () => {
  const data = encodeTemplate(production(), "Sitcom", true);
  const a = sessionFromTemplate(data), b = sessionFromTemplate(data);
  assert.notEqual(a.id, b.id);
  assert.equal(a.historyId, null);
  assert.equal(b.historyId, null);
  const idA = historyId(a, true), idB = historyId(b, true);
  assert.ok(idA && idB && idA !== idB);
  const own = (doc: ScreenplayDoc) => [...Y.decodeStateVector(Y.encodeStateVector(doc.ydoc)).keys()];
  assert.ok(!own(a.doc).some((client) => own(b.doc).includes(client)));
  assert.ok(!own(a.doc).some((client) => own(decodeNative(data).doc).includes(client)));
  const idsB = new Set(b.doc.paragraphs().map((p) => p.id));
  assert.ok(a.doc.paragraphs().every((p) => !idsB.has(p.id)));
  for (const [x, y] of [[a, b], [b, a]] as const) {
    assert.equal(sharesHistory(x.doc, encodeNative(y.doc)), false);
    assert.equal(sharesHistory(x.doc, data), false);
    assert.equal(mergeNativeFromDisk(x.doc, encodeNative(y.doc), "disk"), "unrelated");
  }

  // Each is shared with its own co-writer, who starts from its full state; both sides then write at once.
  const guest = (doc: ScreenplayDoc) => ScreenplayDoc.fromUpdate(Y.encodeStateAsUpdate(doc.ydoc));
  const sync = (x: ScreenplayDoc, y: ScreenplayDoc) => {
    const toY = Y.encodeStateAsUpdate(x.ydoc, Y.encodeStateVector(y.ydoc)), toX = Y.encodeStateAsUpdate(y.ydoc, Y.encodeStateVector(x.ydoc));
    Y.applyUpdate(y.ydoc, toY); Y.applyUpdate(x.ydoc, toX);
  };
  const guestA = guest(a.doc), guestB = guest(b.doc), count = a.doc.paragraphs().length;
  const add = (doc: ScreenplayDoc, text: string) => doc.insertParagraph(doc.paragraphs().length, { type: "action", runs: [{ text }] });
  a.edit(() => add(a.doc, "host A")); add(guestA, "guest A");
  b.edit(() => add(b.doc, "host B")); add(guestB, "guest B");
  sync(a.doc, guestA); sync(b.doc, guestB);
  for (const [host, other, mine, theirs] of [[a.doc, guestA, "A", "B"], [b.doc, guestB, "B", "A"]] as const) {
    assert.deepEqual(words(host), words(other));
    const text = JSON.stringify(words(host));
    assert.equal(host.paragraphs().length, count + 2);
    assert.ok(text.includes(`host ${mine}`) && text.includes(`guest ${mine}`) && !text.includes(`host ${theirs}`) && !text.includes(`guest ${theirs}`));
  }
});

test("a whole script put in the folder by hand still makes a clean new script", () => {
  const source = production(), session = sessionFromTemplate(encodeNative(source, "Draft", "history-of-the-original"));
  assert.equal(session.historyId, null);
  assert.equal(session.doc.meta.has(HISTORY_ID_KEY), false);
  assert.equal(sharesHistory(session.doc, encodeNative(source)), false);
  assert.equal(pageLocks(session.doc), null);
});

test("template names are checked, and a window reference is only ever a checked name", () => {
  assert.equal(templateName("  Half hour – café 🎬 "), "Half hour – café 🎬");
  assert.equal(templateName("Cafe\u0301"), "Caf\u00e9");
  for (const bad of ["", "  ", "../up", "a/b", "a\\b", "C:x", ".hidden", "..", "ends.", "nul", "COM1.x", "line\nbreak", "a\0b", "\u202egnp", "\ud800", "what?", "x".repeat(81), "🎬".repeat(46), 5, null, undefined, {}])
    assert.throws(() => templateName(bad), Error, String(bad));
  assert.equal(ownTemplateName(ownTemplateRef("My show")), "My show");
  for (const bad of ["stage", "my:", "my:../x", "my:a/b", 3, null]) assert.equal(ownTemplateName(bad), null);
});

const setup = () => { const parent = mkdtempSync(join(tmpdir(), "templates-")), root = join(parent, "Templates"); return { parent, root, store: new TemplateStore(root) }; };
const file = (keepText = false) => encodeTemplate(production(), "T", keepText);

test("templates save, list, replace only when told to, rename and delete", async () => {
  const { root, store } = setup(), first = file(), second = file(true);
  assert.deepEqual(await store.list(), []);
  assert.equal(existsSync(root), false, "looking makes no folder");
  assert.equal(await store.save("Show 10", first, false), "saved");
  assert.equal(await store.save("Show 2", first, false), "saved");
  assert.deepEqual(await store.list(), [{ name: "Show 2" }, { name: "Show 10" }]);
  assert.equal(await store.save("show 2", second, false), "exists");
  assert.deepEqual(Buffer.from(await store.read("Show 2")), Buffer.from(first));
  assert.equal(await store.save("show 2", second, true), "saved");
  assert.deepEqual(Buffer.from(await store.read("Show 2")), Buffer.from(second));
  assert.equal(await store.rename("Show 2", "SHOW 10"), "exists");
  assert.equal(await store.rename("Show 2", "Pilot"), "saved");
  assert.equal(await store.rename("Pilot", "PILOT"), "saved");
  await assert.rejects(store.rename("Show 2", "Other"), /no longer there/);
  await assert.rejects(store.read("Show 2"), /no longer there/);
  await store.remove("Show 10");
  await store.remove("Show 10");
  assert.deepEqual(readdirSync(root), ["PILOT.screenplay"]);
  // Two windows saving one new name at once: one of them is told it is taken.
  assert.deepEqual((await Promise.all([store.save("Same", first, false), store.save("Same", second, false)])).sort(), ["exists", "saved"]);
});

test("the store refuses paths, other data and links, and lists damaged files without failing", async () => {
  const { parent, root, store } = setup(), good = file();
  const outside = join(parent, "outside.screenplay");
  writeFileSync(outside, good);
  for (const bad of ["../outside", "/etc/passwd", "a/b", ""]) {
    await assert.rejects(store.read(bad)); await assert.rejects(store.save(bad, good, true)); await assert.rejects(store.remove(bad)); await assert.rejects(store.rename(bad, "x"));
  }
  assert.equal(existsSync(root), false);
  for (const bad of [new Uint8Array(), new TextEncoder().encode("Title: Fountain"), "text", null]) await assert.rejects(store.save("Bad", bad, false), /not a screenplay template/);

  await store.save("Good", good, false);
  await assert.rejects(store.rename("Good", "../Good"));
  writeFileSync(join(root, "Empty.screenplay"), "");
  writeFileSync(join(root, "Noise.screenplay"), "not a screenplay at all");
  writeFileSync(join(root, "Cut.screenplay"), good.subarray(0, 40));
  writeFileSync(join(root, "notes.txt"), "x");
  mkdirSync(join(root, "Folder.screenplay"));
  symlinkSync(outside, join(root, "Link.screenplay"));
  linkSync(outside, join(root, "Hard.screenplay"));
  writeFileSync(join(root, "Huge.screenplay"), good);
  truncateSync(join(root, "Huge.screenplay"), 40 * 1024 * 1024);
  assert.deepEqual(await store.list(), [
    { name: "Cut", damaged: true }, { name: "Empty", damaged: true }, { name: "Good" }, { name: "Hard", damaged: true }, { name: "Huge", damaged: true }, { name: "Noise", damaged: true },
  ]);
  for (const name of ["Cut", "Empty", "Noise", "Huge"]) await assert.rejects(store.read(name), /damaged/);
  await assert.rejects(store.read("Hard"));
  await assert.rejects(store.read("Link"), /no longer there/);
  await store.remove("Noise");
  await store.remove("Hard");
  assert.deepEqual(Buffer.from(readFileSync(outside)), Buffer.from(good));

  // A header that reads well over a broken document is found when the script is made.
  const broken = good.slice(); broken.fill(0xff, broken.length - Math.floor(broken.length / 2));
  await store.save("Broken", broken, false);
  assert.throws(() => sessionFromTemplate(broken));
});

test("a Templates folder swapped for a link is never written or read through", async () => {
  const { parent, root, store } = setup(), elsewhere = join(parent, "elsewhere");
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, "Theirs.screenplay"), file());
  symlinkSync(elsewhere, root);
  assert.deepEqual(await store.list(), []);
  await assert.rejects(store.save("Mine", file(), false));
  await store.remove("Theirs");
  assert.deepEqual(readdirSync(elsewhere), ["Theirs.screenplay"]);
});
