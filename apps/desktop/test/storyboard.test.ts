import assert from "node:assert/strict";
import { test } from "node:test";
import { moveScene, ScreenplayDoc, writeFdx, writeFountain } from "@screenplay/engine";
import { PDFDocument } from "pdf-lib";
import { DocumentSession } from "../src/renderer/core/session.ts";
import { decodeNative, encodeNative } from "../src/renderer/core/fileformat.ts";
import { exchangeLosses } from "../src/renderer/features/file/preflight.ts";
import { planningLoss } from "../src/renderer/features/navigator/planning-loss.ts";
import {
  addShot, captionShot, frameShot, linkShot, moveShot, readShot, removeShot, setArt,
  shotCount, shotScene, shots,
} from "../src/renderer/features/storyboard/model.ts";
import { storyboardPdf } from "../src/renderer/features/storyboard/pdf.ts";

function session() {
  return new DocumentSession(ScreenplayDoc.fromScript({ titlePage: [], paragraphs: ["a", "b"].map(id => ({
    type: "sceneHeading", id, sceneId: id, runs: [{ text: `EXT. FIELD ${id.toUpperCase()} - DAY` }],
  })) }));
}

test("a board follows scene order and survives native save, undo, redo and the loss of its heading", () => {
  const s = session(), doc = s.doc;
  const first = s.edit(() => addShot(doc, "a")), last = s.edit(() => addShot(doc, "b"));
  s.edit(() => captionShot(doc, first, () => "Keep the horizon low."));
  s.edit(() => frameShot(doc, last, "Close-up"));
  s.edit(() => moveScene(doc, "b", "a"));
  assert.deepEqual(shots(doc).map(shot => shot.id), [last, first]);
  const copy = decodeNative(encodeNative(doc)).doc;
  assert.deepEqual(shots(copy), shots(doc));
  copy.ydoc.destroy();
  s.edit(() => doc.deleteParagraph("b"));
  assert.equal(shotCount(doc), 2);
  assert.equal(shotScene(readShot(doc, last)!, doc.scenes()), "Scene removed");
  s.edit(() => linkShot(doc, last, "a"));
  s.edit(() => moveShot(doc, last, -1));
  assert.deepEqual(shots(doc).map(s => s.id), [last, first]);
  s.undo.stopCapturing();
  s.edit(() => removeShot(doc, last));
  assert.equal(shotCount(doc), 1);
  s.undo.undo();
  assert.equal(readShot(doc, last)?.framing, "Close-up");
  s.undo.redo();
  assert.equal(shotCount(doc), 1);
  s.readOnly = true;
  assert.throws(() => s.edit(() => addShot(doc, "a")), /read.only/i);
  s.destroy(); doc.ydoc.destroy();
});

test("shots stay grouped for reordering after several scenes are removed", () => {
  const s = session(), doc = s.doc;
  try {
    const a1 = addShot(doc, "a"), b1 = addShot(doc, "b"), u1 = addShot(doc, "");
    const a2 = addShot(doc, "a"), b2 = addShot(doc, "b"), u2 = addShot(doc, "");
    doc.insertParagraph(2, { type: "action", runs: [{ text: "Fade out." }] });
    doc.deleteParagraph("b");
    doc.deleteParagraph("a");
    assert.deepEqual(shots(doc).map(shot => shot.id), [u1, u2, a1, a2, b1, b2]);
    moveShot(doc, a2, -1);
    moveShot(doc, u1, 1);
    assert.deepEqual(shots(doc).map(shot => shot.id), [u2, u1, a2, a1, b1, b2]);
  } finally { s.destroy(); doc.ydoc.destroy(); }
});

test("shot notes and links are private to the native script on exchange, and both export warnings say so", () => {
  const s = session(), doc = s.doc;
  const script = doc.toScript();
  const id = addShot(doc, "a");
  captionShot(doc, id, () => "Camera on the bridge");
  assert.deepEqual(doc.toScript(), script);
  for (const format of ["fdx", "fountain"] as const) {
    assert.ok(exchangeLosses(doc, format).some(loss => loss.kind === "storyboard" && loss.text === "1 storyboard shot"));
    assert.ok(planningLoss(doc, script.paragraphs, format).includes("storyboard shots"));
    assert.doesNotMatch((format === "fdx" ? writeFdx : writeFountain)(doc.toScript()), /Camera on the bridge/);
  }
  assert.throws(() => setArt(doc, id, "https://invalid.invalid/sample", ""), /smaller picture/);
  assert.throws(() => setArt(doc, id, "", "outdated"), /changed/);
  s.destroy(); doc.ydoc.destroy();
});

test("two writers can add a shot and edit different fields in the same frame offline", () => {
  const s = session(), a = s.doc, shared = addShot(a, "a");
  const b = ScreenplayDoc.fromUpdate(a.encodeState());
  const sync = () => { a.applyUpdate(b.encodeState(), "net"); b.applyUpdate(a.encodeState(), "net"); };
  addShot(a, "a"); addShot(b, "a");
  captionShot(b, shared, () => "Truck in.");
  frameShot(a, shared, "Two-shot");
  sync();
  assert.deepEqual(shots(a), shots(b));
  assert.equal(shots(a).length, 3);
  assert.equal(readShot(a, shared)?.note, "Truck in.");
  assert.equal(readShot(b, shared)?.framing, "Two-shot");
  const end = shots(b)[2]!;
  moveShot(b, end.id, -1);
  sync();
  assert.equal(shots(a)[1]?.id, end.id);
  removeShot(a, shared);
  linkShot(b, shared, "b");
  sync();
  assert.equal(readShot(a, shared), undefined);
  assert.equal(readShot(b, shared), undefined);
  s.destroy(); a.ydoc.destroy(); b.ydoc.destroy();
});

test("storyboard PDFs use a separate page for the fourth shot", async () => {
  const s = session(), doc = s.doc;
  for (let i = 0; i < 4; i++) addShot(doc, "a");
  const PDF = await PDFDocument.load(await storyboardPdf("Pilot", doc.scenes(), shots(doc)));
  assert.equal(PDF.getTitle(), "Pilot • Storyboard");
  assert.equal(PDF.getPageCount(), 2);
  s.destroy(); doc.ydoc.destroy();
});
