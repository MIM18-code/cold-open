import { test } from "node:test";
import assert from "node:assert/strict";
import { LEGACY_CAST_KEY, lockPages, moveScene, otherNames, pageLocks, paginate, ScreenplayDoc, writeBacklotFdx, withCastNames } from "@screenplay/engine";
import { ProductionScript } from "../src/renderer/features/collab/production-script.ts";

function script() {
  return ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
    { id: "h", sceneId: "ferry", type: "sceneHeading", runs: [{ text: "INT. FERRY - NIGHT" }] },
    { id: "c", type: "character", runs: [{ text: "KIM" }] },
    { id: "l", type: "dialogue", runs: [{ text: "I'm here." }] },
    { id: "s", sceneId: "shore", type: "sceneHeading", runs: [{ text: "EXT. SHORE - DAWN" }] },
    { id: "a", type: "action", runs: [{ text: "A gull lands." }] },
  ] });
}

test("the production room carries page locks, confirmed cast names and scenes without planning data", () => {
  const source = script(), production = new ProductionScript(), { doc } = production;
  try {
    source.meta.set(LEGACY_CAST_KEY, { cast: [{ id: "c", name: "KIM", cueIds: ["c"], aliases: ["KIM SMITH"], voices: { voice: "private" } }] });
    source.meta.set("workbench.shot.1", true);
    source.meta.set("workbench.shot.1.image", "A".repeat(150_000));
    source.meta.set("workbench.shot.1.note", "Private note");
    source.meta.set("history.documentId", "local-history-id");
    source.meta.set("brainstorm", "unfinished");
    lockPages(source, paginate(source.toScript()));
    production.update(source);
    assert.deepEqual(doc.toScript().paragraphs, source.toScript().paragraphs);
    assert.deepEqual(pageLocks(doc), pageLocks(source));
    assert.equal(otherNames(doc).get("KIM SMITH"), "KIM");
    const encoded = doc.encodeState();
    assert.ok(encoded.length < 8000);
    assert.doesNotMatch(new TextDecoder().decode(encoded), /workbench|private|Private note|unfinished|local-history/);
    source.meta.set("workbench.shot.1.note", "Changed drawing");
    production.update(source);
    assert.deepEqual(doc.encodeState(), encoded, "art-only changes send zero updates");
    source.replaceText("a", 2, 6, "tern");
    production.update(source);
    assert.deepEqual(doc.toScript().paragraphs, source.toScript().paragraphs);
    assert.deepEqual(pageLocks(doc), pageLocks(source));
    const xml = writeBacklotFdx(withCastNames(doc.toScript(), doc), paginate(doc.toScript()));
    assert.match(xml, /A tern lands/);
    assert.doesNotMatch(xml, /drawing|brainstorm/);
    moveScene(source, "shore", "ferry");
    production.update(source);
    assert.deepEqual(doc.toScript().paragraphs, source.toScript().paragraphs);
    assert.deepEqual(pageLocks(doc), pageLocks(source));
  } finally { source.ydoc.destroy(); doc.ydoc.destroy(); }
});

test("a private edit to an empty draft sends nothing to production, even after deleting the last line", () => {
  const source = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [] });
  const production = new ProductionScript(), { doc } = production;
  try {
    production.update(source);
    const changeDrawing = (drawing: string) => {
      const before = doc.encodeState();
      source.meta.set("workbench.shot.1.image", drawing);
      production.update(source);
      assert.deepEqual(doc.encodeState(), before);
    };
    changeDrawing("sketch");
    source.insertParagraph(0, { id: "first", type: "action", runs: [{ text: "Rain." }] });
    production.update(source);
    assert.deepEqual(doc.toScript(), source.toScript());
    source.deleteParagraph("first");
    production.update(source);
    assert.deepEqual(doc.toScript(), source.toScript());
    changeDrawing("new sketch");
  } finally { source.ydoc.destroy(); doc.ydoc.destroy(); }
});

test("production keeps paragraph IDs on inserts, deletes, Undo-like restorations and styled text", () => {
  const source = script(), production = new ProductionScript(), { doc } = production;
  try {
    const sync = () => {
      production.update(source);
      assert.deepEqual(doc.toScript(), source.toScript());
    };
    sync();
    source.insertParagraph(0, { id: "open", type: "action", runs: [{ text: "First.", bold: true }] });
    sync();
    source.deleteParagraph("open");
    sync();
    source.insertParagraph(2, { id: "parenthetical", type: "parenthetical", runs: [{ text: "(quietly)" }] });
    sync();
    source.deleteParagraph("l");
    sync();
    source.insertParagraph(source.paragraphs().length, { id: "end", type: "action", runs: [{ text: "Fade out." }] });
    sync();
    source.deleteParagraph("end");
    sync();
    const fresh = script();
    source.load(fresh.toScript());
    fresh.ydoc.destroy();
    sync();
  } finally { source.ydoc.destroy(); doc.ydoc.destroy(); }
});

test("edits at opposite ends of a script leave the intervening pages out of the Backlot update", () => {
  const source = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: Array.from({ length: 300 }, (_, i) => ({
    id: "p" + i, type: "action", runs: [{ text: "The ferry crosses the harbor. " + i }],
  })) });
  const production = new ProductionScript(), { doc } = production;
  lockPages(source, paginate(source.toScript()));
  production.update(source);
  const follower = ScreenplayDoc.fromUpdate(doc.encodeState());
  try {
    const frames: Uint8Array[] = [];
    doc.ydoc.on("update", update => frames.push(update));
    const publish = () => {
      production.update(source);
      assert.equal(frames.length, 1, "the reader gets both edits together");
      const update = frames.pop()!;
      assert.ok(update.byteLength < 2048, `sent ${update.byteLength} bytes for two short edits`);
      follower.applyUpdate(update);
      assert.deepEqual(follower.toScript(), source.toScript());
      assert.deepEqual(pageLocks(follower), pageLocks(source));
    };
    source.insertText("p0", 4, "last ");
    source.format("p299", 4, 5, { italic: true });
    publish();
    source.splitParagraph("p1", 9, "action");
    source.deleteParagraph("p298");
    publish();
    source.setType("p1", "general");
    source.replaceText("p299", 0, 3, "Our");
    publish();
  } finally {
    follower.ydoc.destroy();
    source.ydoc.destroy();
    doc.ydoc.destroy();
  }
});

test("a correction inside a long styled line sends just the changed characters to production", () => {
  const text = "Wait. ".repeat(800);
  const source = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
    { id: "long", type: "action", runs: [{ text: text + "🚢" + text, bold: true }] },
  ] });
  const production = new ProductionScript();
  production.update(source);
  const follower = ScreenplayDoc.fromUpdate(production.doc.encodeState());
  try {
    let sent = 0;
    production.doc.ydoc.on("update", bytes => {
      sent += bytes.byteLength;
      follower.applyUpdate(bytes);
    });
    for (const word of ["🚤", "🚤 now", ""]) {
      const end = source.paragraph("long").runs[0]!.text.length - text.length;
      source.replaceText("long", text.length, end, word);
      production.update(source);
      assert.deepEqual(follower.toScript(), source.toScript());
    }
    assert.ok(sent < 1024, `sent ${sent} bytes for three corrections`);
  } finally {
    follower.ydoc.destroy();
    source.ydoc.destroy();
    production.doc.ydoc.destroy();
  }
});
