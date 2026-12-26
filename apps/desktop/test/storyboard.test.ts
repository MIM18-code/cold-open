import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { searchScript, scriptFromBytes } from "../src/main/workspace/search.ts";
import { HistoryStore } from "../src/main/history/store.ts";
import { NATIVE_DRAFT_BYTES, BOARD_ART_BYTES } from "../src/shared/draft-limits.ts";
import { moveScene, ScreenplayDoc, writeFdx, writeFountain } from "@screenplay/engine";
import { PDFDocument } from "pdf-lib";
import { DocumentSession, HISTORY_ID_KEY } from "../src/renderer/core/session.ts";
import { decodeNative, encodeNative, sizeWithMetadata } from "../src/renderer/core/fileformat.ts";
import { historyId } from "../src/renderer/features/history/identity.ts";
import { exchangeLosses } from "../src/renderer/features/file/preflight.ts";
import { planningLoss } from "../src/renderer/features/navigator/planning-loss.ts";
import {
  addShot, captionShot, frameShot, linkShot, moveShot, readShot, removeShot, setArt,
  checkPictureSize, shotCount, shotScene, shots,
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

test("an unprintable character points to the shot and field", async () => {
  const s = session(), doc = s.doc;
  try {
    addShot(doc, "a");
    const second = addShot(doc, "b");
    captionShot(doc, second, () => "Left \u0378");
    await assert.rejects(storyboardPdf("Pilot", doc.scenes(), shots(doc)), /shot 2 description.*invalid character.*U\+378/);
    captionShot(doc, second, () => "Pan left ←");
    await assert.rejects(storyboardPdf("Pilot", doc.scenes(), shots(doc)), /shot 2 description.*←.*system fonts/);
  } finally { s.destroy(); doc.ydoc.destroy(); }
});

test("a framing change keeps the other shot objects and a preflight never changes Undo or the shared draft", () => {
  const s = session(), doc = s.doc;
  try {
    const a = addShot(doc, "a"), b = addShot(doc, "b");
    const before = shots(doc), drawing = "data:image/jpeg;base64,/9j/AAAA";
    const size = sizeWithMetadata(doc, `workbench.shot.${a}.image`, drawing, s.name, s.historyId);
    assert.equal(readShot(doc, a)?.image, "");
    assert.equal(s.undo.canUndo(), false);
    assert.equal(s.historyId, null);
    assert.equal(doc.meta.has(HISTORY_ID_KEY), false);
    s.edit(() => setArt(doc, a, drawing, "", s));
    historyId(s, true);
    assert.equal(encodeNative(doc, s.name, s.historyId).length, size);
    const after = shots(doc, doc.scenes(), before);
    assert.notEqual(before[0], after[0]);
    assert.equal(before[1], after[1]);
    frameShot(doc, b, "Wide");
    frameShot(doc, b, "Close-up");
    const framed = shots(doc, doc.scenes(), after);
    assert.equal(after[0], framed[0]);
    assert.equal(framed[1]?.framing, "Close-up");
    s.undo.undo();
    assert.equal(readShot(doc, a)?.image, "");
  } finally { s.destroy(); doc.ydoc.destroy(); }
});

test("measuring a first save keeps a co-writer's existing history identity", () => {
  const s = session(), doc = s.doc;
  try {
    const other = crypto.randomUUID();
    doc.meta.set(HISTORY_ID_KEY, other);
    const id = addShot(doc, "a"), drawing = "data:image/jpeg;base64,/9j/AAAA";
    const size = sizeWithMetadata(doc, `workbench.shot.${id}.image`, drawing, s.name, s.historyId);
    assert.equal(s.historyId, null);
    setArt(doc, id, drawing, "", s);
    const local = historyId(s, true);
    assert.notEqual(local, other);
    assert.equal(doc.meta.get(HISTORY_ID_KEY), other);
    assert.equal(encodeNative(doc, s.name, local).length, size);
  } finally { s.destroy(); doc.ydoc.destroy(); }
});

test("allow the last byte of board art and of the whole native version, and identify the first limit crossed", () => {
  for (const offset of [-1, 0]) {
    checkPictureSize(BOARD_ART_BYTES + offset, NATIVE_DRAFT_BYTES + offset);
  }
  assert.throws(() => checkPictureSize(BOARD_ART_BYTES + 1, NATIVE_DRAFT_BYTES), /board over 16 MiB/);
  assert.throws(() => checkPictureSize(1, NATIVE_DRAFT_BYTES + 1), /Draft History and project search/);
});

test("428 thumbnails can be searched, recorded, and restored with every picture intact", async () => {
  const s = session(), doc = s.doc, root = await mkdtemp(join(tmpdir(), "board-history-"));
  try {
    const store = new HistoryStore(root), documentId = crypto.randomUUID();
    const image = "data:image/jpeg;base64,/9j/".padEnd(38_699, "A");
    doc.ydoc.transact(() => {
      for (let i = 0; i < 428; ++i) {
        const key = "workbench.shot." + i;
        doc.meta.set(key, true);
        doc.meta.set(key + ".place", { sceneId: "a", position: i });
        doc.meta.set(key + ".image", image);
      }
      doc.meta.set("workbench.notes", "n".repeat(220_000));
    });
    const data = encodeNative(doc, "Field", documentId);
    assert.ok(data.length > 16 * 1024 * 1024);
    const script = scriptFromBytes(data);
    assert.equal(searchScript(script, "FIELD").length, 2);
    assert.equal(searchScript(script, "base64").length, 0);
    const entry = await store.record({ documentId, label: "Board", named: true, data });
    const copy = decodeNative(await store.read(documentId, entry.id));
    try {
      const saved = shots(copy.doc);
      assert.equal(saved.length, 428);
      assert.ok(saved.every(shot => shot.image === image));
    } finally { copy.doc.ydoc.destroy(); }
  } finally { s.destroy(); doc.ydoc.destroy(); await rm(root, { recursive: true, force: true }); }
});
