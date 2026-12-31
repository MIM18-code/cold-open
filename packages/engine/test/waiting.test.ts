// Updates that arrive before the ones they build on: Yjs applies what such an update deletes at once and holds the rest.
// Until everything is there no repair may write, and then every copy has to come to the same script.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Y from "yjs";

import { REPAIR_ORIGIN } from "../src/doc.ts";
import { applyDocumentTemplate, changeScriptNote, moveScene, plainText, scriptNotes, ScreenplayDoc, ScriptUndoManager, type Paragraph, type Script } from "../src/index.ts";

const FDX = { rootAttrs: [["DocumentType", "Script"]], contentAttrs: [], before: [], after: [{ name: "PageLayout", attrs: [["TopMargin", "72"]], children: [] }] } as unknown as NonNullable<Script["fdx"]>;
const line = (id: string, type: Paragraph["type"], text: string): Paragraph => ({ id, type, runs: text ? [{ text }] : [], ...(type === "sceneHeading" ? { sceneId: id } : {}) });
const SCRIPT: Script = {
  titlePage: [], fdx: FDX,
  paragraphs: [
    line("h1", "sceneHeading", "INT. OFFICE - DAY"), line("a1", "action", "Nell waits."), line("c1", "character", "NELL"), line("d1", "dialogue", "He is late."),
    line("h2", "sceneHeading", "EXT. YARD - NIGHT"), line("a2", "action", "Rain."),
  ],
};
const isWaiting = ({ ydoc: { store } }: ScreenplayDoc) => !!(store.pendingStructs || store.pendingDs);
const updatesOf = (doc: ScreenplayDoc) => {
  const updates: Uint8Array[] = [];
  doc.ydoc.on("update", (update: Uint8Array) => updates.push(update));
  return updates;
};
/** Copies of one script with these client IDs. Fails when one of them writes on its own while something is missing. */
function copies(...ids: number[]): ScreenplayDoc[] {
  const first = ScreenplayDoc.fromScript(structuredClone(SCRIPT));
  changeScriptNote(first, null, { text: "Too short?", author: "Ana", color: "" }, { from: { paragraphId: "a1", offset: 0 }, to: { paragraphId: "a1", offset: 4 } });
  return ids.map((id) => {
    const doc = ScreenplayDoc.fromUpdate(first.encodeState());
    doc.ydoc.clientID = id;
    doc.ydoc.on("update", (_update: Uint8Array, origin: unknown) => assert.ok(origin !== REPAIR_ORIGIN || !isWaiting(doc), "a repair wrote to an incomplete script"));
    return doc;
  });
}
const exchange = (...docs: ScreenplayDoc[]) => {
  for (let round = 0; round < 3; round++) for (const from of docs) for (const to of docs) if (from !== to) to.applyUpdate(Y.encodeStateAsUpdate(from.ydoc, Y.encodeStateVector(to.ydoc)));
};
const layoutOf = (doc: ScreenplayDoc) => (doc.toScript().fdx?.after ?? []).filter(({ name }) => name === "PageLayout").map(({ attrs }) => attrs);
/** Page Layout changes that and keeps the rest. */
const setLayout = (doc: ScreenplayDoc, margin: string) => {
  const old = structuredClone(doc.stored("fdx") ?? { ...FDX, after: [] }) as typeof FDX;
  doc.meta.set("fdx", { ...old, after: [...old.after.filter(({ name }) => name !== "PageLayout"), { name: "PageLayout", attrs: [["TopMargin", margin]], children: [] }] });
};

test("a note repair does not replace the page layout of a title page edit that is still on its way", () => {
  for (const [ana, ben] of [[1, 2], [2, 1]] as const) {
    const [a, b] = copies(ana, ben) as [ScreenplayDoc, ScreenplayDoc], sent = updatesOf(a);
    a.insertText("a2", 0, "Heavy ");
    a.ydoc.transact(() => a.meta.set("fdx", { ...structuredClone(a.meta.get("fdx") as object), rootAttrs: [["DocumentType", "Script"], ["Version", "5"]] }));
    b.applyUpdate(sent[1]!);
    assert.ok(isWaiting(b));
    b.applyUpdate(sent[0]!);
    exchange(a, b);
    for (const doc of [a, b]) {
      assert.deepEqual(layoutOf(doc), [[["TopMargin", "72"]]]);
      assert.equal(scriptNotes(doc).length, 1);
    }
    assert.deepEqual(a.toScript(), b.toScript());
  }
});

test("a script opened with a part missing is not written to until that is there", () => {
  const [a] = copies(1) as [ScreenplayDoc], file = a.encodeState(), sent = updatesOf(a);
  // As an older version left it: the notes have no anchors yet.
  a.ydoc.transact(() => { a.scriptNoteAnchors.clear(); a.meta.delete("fdx.scriptNoteAnchors"); });
  const old = a.encodeState();
  a.insertText("a1", 0, "Early. ");
  a.setType("h2", "action");
  const later = sent.at(-1)!, opened = ScreenplayDoc.fromUpdate(Y.mergeUpdates([old, later]));
  assert.ok(opened.isWaiting);
  assert.equal(Y.getState(opened.ydoc.store, opened.ydoc.clientID), 0);
  assert.equal(opened.scriptNoteAnchors.size, 0);
  opened.applyUpdate(sent.at(-2)!);
  assert.equal(opened.scriptNoteAnchors.size, 2);
  assert.equal(opened.paragraph("h2").type, "action");
  assert.ok(file.length);
});

test("a line whose new type is on its way reads as the old one, and keeps that and its line break when it moves", () => {
  const [a, b] = copies(1, 2) as [ScreenplayDoc, ScreenplayDoc], sent = updatesOf(a);
  a.ydoc.transact(() => a.body.insert(a.range("a2").end, "\nThunder.", { soft: true }));
  exchange(a, b);
  a.insertText("a2", 0, "Heavy ");
  a.setType("a2", "shot");
  b.applyUpdate(sent.at(-1)!);
  assert.ok(b.isWaiting);
  assert.equal(b.paragraph("a2").type, "action");
  assert.ok(moveScene(b, "h2", "h1"));
  exchange(a, b);
  assert.deepEqual(b.validate(), []);
  assert.deepEqual(a.toScript(), b.toScript());
  assert.deepEqual(b.paragraphs().slice(0, 3).map(({ id, type }) => [id, type]), [["h2", "sceneHeading"], ["a2", "action"], ["h1", "sceneHeading"]]);
  assert.match(plainText(b.paragraph("a2").runs), /Rain\.\nThunder\./);
});

test("until the rest is there, an edit reaches the copy of a line that the writer sees", () => {
  const [a, b, c] = copies(1, 2, 3) as [ScreenplayDoc, ScreenplayDoc, ScreenplayDoc], sent = updatesOf(a), other = updatesOf(c);
  a.insertText("a2", 0, "Heavy ");
  c.setRepairs(false);
  c.ydoc.transact(() => c.body.applyDelta([{ retain: c.body.length }, { insert: "\n", attributes: { id: "a1", type: "action" } }, { insert: "Nell waits." }]));
  a.insertText("a2", 6, "cold ");
  b.applyUpdate(sent[1]!);
  b.applyUpdate(other[0]!);
  assert.ok(b.isWaiting);
  assert.equal(b.paragraphs().length, 7);
  assert.deepEqual(b.validate(), []);
  const copy = b.paragraphs().at(-1)!;
  assert.notEqual(copy.id, "a1");
  b.ydoc.transact(() => b.insertText(copy.id, 0, "Still, "), "local");
  assert.deepEqual(b.paragraphs().map(({ runs }) => plainText(runs)).filter((text) => text.includes("Nell waits")), ["Nell waits.", "Still, Nell waits."]);
  b.applyUpdate(sent[0]!);
  assert.equal(b.paragraphs().at(-1)!.id, copy.id);
  exchange(a, b, c);
  for (const doc of [a, b, c]) assert.deepEqual(doc.toScript(), b.toScript());
});

test("an Undo of a note while something is missing still takes it out of every copy", () => {
  const [a, b] = copies(1, 2) as [ScreenplayDoc, ScreenplayDoc], sent = updatesOf(a);
  const undo = new ScriptUndoManager(b, { trackedOrigins: new Set(["local"]), captureTimeout: 0 });
  a.insertText("a2", 0, "Heavy ");
  a.insertText("a2", 6, "cold ");
  b.ydoc.transact(() => changeScriptNote(b, null, { text: "Cut?", author: "Ben", color: "" }, { from: { paragraphId: "a2", offset: 0 }, to: { paragraphId: "a2", offset: 4 } }), "local");
  b.applyUpdate(sent[1]!);
  undo.undo();
  b.applyUpdate(sent[0]!);
  exchange(a, b);
  for (const doc of [a, b]) assert.deepEqual(scriptNotes(doc).map(({ text }) => text), ["Too short?"]);
});

test("an Undo of a page layout or title page made while something is missing brings the earlier one back, also once it is there", () => {
  for (const isLate of [false, true]) {
    const [a, b] = copies(1, 2) as [ScreenplayDoc, ScreenplayDoc], sent = updatesOf(a);
    const undo = new ScriptUndoManager(b, { trackedOrigins: new Set(["local"]), captureTimeout: 0 });
    a.ydoc.transact(() => a.meta.set("titlePage", [{ key: "Title", values: ["Rain"] }]));
    exchange(a, b);
    a.insertText("a2", 0, "Heavy ");
    a.ydoc.transact(() => { a.meta.set("fdx", { ...structuredClone(a.meta.get("fdx") as object), rootAttrs: [] }); a.meta.set("titlePage", [{ key: "Title", values: ["Snow"] }]); });
    b.applyUpdate(sent.at(-1)!);
    assert.ok(b.isWaiting);
    b.ydoc.transact(() => {
      setLayout(b, "180");
      b.meta.set("titlePage", [{ key: "Title", values: ["Hail"] }]);
    }, "local");
    if (isLate) b.applyUpdate(sent.at(-2)!);
    const mine = b.toScript().titlePage[0]!.values[0];
    undo.undo();
    // Whose value wins once everything is there is up to Yjs.
    if (mine === "Hail") {
      assert.deepEqual(layoutOf(b), [[["TopMargin", "72"]]]);
      assert.deepEqual(b.toScript().titlePage, [{ key: "Title", values: ["Rain"] }]);
      undo.redo();
      assert.deepEqual(layoutOf(b), [[["TopMargin", "180"]]]);
      undo.undo();
      assert.deepEqual(layoutOf(b), [[["TopMargin", "72"]]]);
    } else assert.ok(isLate);
    exchange(a, b);
    assert.deepEqual(a.toScript(), b.toScript());
  }
});

test("a step from before and after an edit went missing undoes to what was there first", () => {
  const first = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: structuredClone(SCRIPT.paragraphs) });
  const [a, b] = [1, 2].map((id) => { const doc = ScreenplayDoc.fromUpdate(first.encodeState()); doc.ydoc.clientID = id; return doc; }) as [ScreenplayDoc, ScreenplayDoc];
  const undo = new ScriptUndoManager(b, { trackedOrigins: new Set(["local"]), captureTimeout: 60_000 }), sent = updatesOf(a);
  b.ydoc.transact(() => setLayout(b, "100"), "local");
  exchange(a, b);
  a.insertText("a2", 0, "Heavy ");
  a.ydoc.transact(() => setLayout(a, "120"));
  b.applyUpdate(sent.at(-1)!);
  assert.ok(b.isWaiting);
  assert.deepEqual(layoutOf(b), [[["TopMargin", "100"]]]);
  b.ydoc.transact(() => setLayout(b, "180"), "local");
  assert.equal(undo.undoStack.length, 1);
  undo.undo();
  assert.equal(b.meta.get("fdx"), undefined);
  undo.redo();
  assert.deepEqual(layoutOf(b), [[["TopMargin", "180"]]]);
  exchange(a, b);
  assert.deepEqual(a.toScript(), b.toScript());
});

test("in a new script with nothing missing, a layout, template or note undoes to nothing, also after Redo and as one step", () => {
  const layout = (margin: string) => (doc: ScreenplayDoc) => setLayout(doc, margin);
  const note = (doc: ScreenplayDoc) => changeScriptNote(doc, null, { text: "Cut?", author: "Ben", color: "" }, { from: { paragraphId: "a2", offset: 0 }, to: { paragraphId: "a2", offset: 4 } });
  for (const changes of [[layout("100")], [layout("100"), layout("180")], [(doc: ScreenplayDoc) => applyDocumentTemplate(doc, "multiCamera")], [note], [note, layout("100")], [(doc: ScreenplayDoc) => { doc.meta.set("titlePage", [{ key: "Title", values: ["Rain"] }]); }]]) {
    const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: structuredClone(SCRIPT.paragraphs) }), before = structuredClone(doc.toScript());
    const undo = new ScriptUndoManager(doc, { trackedOrigins: new Set(["local"]), captureTimeout: 60_000 }), keys = () => [...doc.meta.keys()].filter((key) => ["fdx", "titlePage", "template"].includes(key));
    const had = keys();
    for (const change of changes) doc.ydoc.transact(() => change(doc), "local");
    assert.equal(undo.undoStack.length, 1);
    const after = structuredClone(doc.toScript());
    for (let round = 0; round < 3; round++) {
      undo.undo();
      assert.deepEqual(doc.toScript(), before);
      assert.deepEqual(keys(), had);
      undo.redo();
      assert.deepEqual(doc.toScript(), after);
    }
    undo.undo();
    undo.stopCapturing();
    // Another one after that.
    doc.ydoc.transact(() => layout("120")(doc), "local");
    undo.undo();
    assert.deepEqual(doc.toScript(), before);
    assert.deepEqual(keys(), had);
  }
});

/** mulberry32 */
const chance = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

test("what a writer changes in the title page or the notes meanwhile keeps the rest of it", () => {
  const [a, b] = copies(2, 1) as [ScreenplayDoc, ScreenplayDoc], sent = updatesOf(a);
  a.insertText("a2", 0, "Heavy ");
  a.ydoc.transact(() => {
    a.meta.set("fdx", { ...structuredClone(a.meta.get("fdx") as object), rootAttrs: [["DocumentType", "Script"], ["Version", "5"]] });
    a.meta.set("titlePage", [{ key: "Title", values: ["Late"] }]);
  });
  b.ydoc.transact(() => b.meta.set("titlePage", [{ key: "Title", values: ["Rain"] }]), "local");
  a.applyUpdate(b.encodeState());
  a.ydoc.transact(() => a.meta.set("titlePage", [{ key: "Title", values: ["Rain!"] }]));
  b.applyUpdate(sent[1]!);
  b.applyUpdate(sent.at(-1)!);
  assert.deepEqual(b.toScript().titlePage, [{ key: "Title", values: ["Rain"] }]);
  assert.equal(layoutOf(b).length, 1);
  b.ydoc.transact(() => changeScriptNote(b, null, { text: "Cut?", author: "Ben", color: "" }, { from: { paragraphId: "a2", offset: 0 }, to: { paragraphId: "a2", offset: 4 } }), "local");
  b.applyUpdate(sent[0]!);
  exchange(a, b);
  for (const doc of [a, b]) {
    assert.equal(layoutOf(doc).length, 1);
    assert.equal(scriptNotes(doc).length, 2);
    assert.deepEqual(doc.toScript().titlePage, [{ key: "Title", values: ["Rain!"] }]);
  }
});

test("random edits whose updates come in any order, twice and late end in one script, with no repair in between", () => {
  let waited = 0;
  for (let seed = 1; seed <= 250; seed++) {
    const next = chance(seed), pick = (n: number) => Math.floor(next() * n);
    const docs = copies(...[1, 2, 3, 4].map((id) => id * 7 + pick(5))), fields = new Set(["DocumentType"]);
    const undos = docs.map((doc) => new ScriptUndoManager(doc, { trackedOrigins: new Set(["local"]), captureTimeout: 0 }));
    const mail: { to: number; update: Uint8Array }[] = [];
    docs.forEach((doc, i) => doc.ydoc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== "remote") docs.forEach((_, to) => { if (to !== i) mail.push({ to, update }); });
    }));
    const deliver = (index: number, isTwice = false) => {
      const { to, update } = isTwice ? mail[index]! : mail.splice(index, 1)[0]!;
      docs[to]!.applyUpdate(update, "remote");
      waited += Number(isWaiting(docs[to]!));
      assert.deepEqual(docs[to]!.validate(), [], `seed ${seed}`);
    };
    for (let step = 0; step < 40; step++) {
      const at = pick(docs.length), doc = docs[at]!;
      if (!doc.paragraphs().length) doc.ydoc.transact(() => doc.insertParagraph(0, { type: "action", runs: [{ text: "Again." }] }), "local");
      const lines = doc.paragraphs(), p = lines[pick(lines.length)]!, length = plainText(p.runs).length, kind = pick(12);
      if (kind === 0) undos[at]!.undo();
      else if (kind === 1) undos[at]!.redo();
      else doc.ydoc.transact(() => {
        if (kind < 5) doc.insertText(p.id, pick(length + 1), String.fromCharCode(97 + step % 26));
        else if (kind === 5) doc.splitParagraph(p.id, pick(length + 1));
        else if (kind === 6) doc.setType(p.id, (["action", "sceneHeading", "dialogue"] as const)[pick(3)]!);
        else if (kind === 7 && lines.length > 3) doc.deleteParagraph(p.id);
        else if (kind === 8) {
          const scenes = doc.scenes();
          if (scenes.length > 1) moveScene(doc, scenes[pick(scenes.length)]!.headingId, scenes[pick(scenes.length)]!.headingId);
        } else if (kind === 9) changeScriptNote(doc, null, { text: `Note ${step}`, author: "", color: "" }, { from: { paragraphId: p.id, offset: 0 }, to: { paragraphId: p.id, offset: length } });
        else if (kind === 10) {
          const fdx = doc.meta.get("fdx") as { rootAttrs: string[][] } | undefined;
          if (fdx) doc.meta.set("fdx", { ...structuredClone(fdx), rootAttrs: [...fdx.rootAttrs, [`F${step}`, "1"]] });
          fields.add(`F${step}`);
        } else doc.deleteText(p.id, pick(length + 1), 1 + pick(3));
      }, "local");
      while (mail.length && pick(3)) deliver(pick(mail.length), !pick(5));
    }
    while (mail.length) deliver(pick(mail.length));
    // As the apps do when something stays missing: Yjs can go on waiting for an edit that has come, until it comes again.
    exchange(...docs);
    for (const doc of docs) assert.ok(!isWaiting(doc), `seed ${seed}: everything arrived`);
    for (const doc of docs) {
      assert.deepEqual(doc.toScript(), docs[0]!.toScript(), `seed ${seed}: one script`);
      assert.deepEqual(doc.validate(), [], `seed ${seed}`);
      assert.deepEqual(layoutOf(doc), [[["TopMargin", "72"]]], `seed ${seed}: the page layout is there`);
    }
  }
  assert.ok(waited > 1000);
});
