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
