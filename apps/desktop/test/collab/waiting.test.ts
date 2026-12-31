// Writers whose updates come out of order: what each has typed goes along with a scene that another moves.
import assert from "node:assert/strict";
import { test } from "node:test";
import { moveScene, ScreenplayDoc, type Script } from "@screenplay/engine";
import * as Y from "yjs";

import { DocumentSession } from "../../src/renderer/core/session.ts";

const SCRIPT: Script = { titlePage: [], paragraphs: ([
  ["h1", "sceneHeading", "INT. BARN - DAY"], ["a1", "action", "Hay falls."], ["h2", "sceneHeading", "EXT. DAIRY - DAY"], ["a2", "action", "Milk drips."],
  ["h3", "sceneHeading", "INT. SILO - NIGHT"], ["a3", "action", "Dust settles."],
] as const).map(([id, type, text]) => ({ id, type, runs: [{ text }], ...(type === "sceneHeading" ? { sceneId: id } : {}) })) };

function writers(...ids: number[]): DocumentSession[] {
  const first = Y.encodeStateAsUpdate(ScreenplayDoc.fromScript(SCRIPT).ydoc);
  return ids.map((id) => {
    const doc = ScreenplayDoc.fromUpdate(first);
    doc.ydoc.clientID = id;
    return new DocumentSession(doc);
  });
}
const sent = ({ doc }: DocumentSession): Uint8Array[] => {
  const updates: Uint8Array[] = [];
  doc.ydoc.on("update", (update: Uint8Array, _origin: unknown, _doc: Y.Doc, { local }: Y.Transaction) => void (local && updates.push(update)));
  return updates;
};
const text = ({ doc }: DocumentSession) => doc.paragraphs().map((p) => p.runs.map((run) => run.text).join(""));

test("typing follows a scene whose move came in two parts", () => {
  const [ana, ben, cleo] = writers(11, 12, 13) as [DocumentSession, DocumentSession, DocumentSession], fromAna = sent(ana), fromBen = sent(ben);
  // The scene goes after a line that Ben has not got yet.
  ana.edit(() => ana.doc.insertParagraph(6, { type: "action", runs: [{ text: "A door shuts." }] }));
  ana.edit(() => void moveScene(ana.doc, "h1", null));
  ben.edit(() => ben.doc.insertText("a1", 4, "slowly "));
  ben.doc.applyUpdate(fromAna[1]!, "remote");
  assert.ok(ben.doc.isWaiting);
  ben.doc.applyUpdate(fromAna[0]!, "remote");
  const expected = ["EXT. DAIRY - DAY", "Milk drips.", "INT. SILO - NIGHT", "Dust settles.", "A door shuts.", "INT. BARN - DAY", "Hay slowly falls."];
  assert.deepEqual(text(ben), expected);
  for (const update of fromBen.toReversed()) for (const other of [ana, cleo]) other.doc.applyUpdate(update, "remote");
  for (const update of fromAna) cleo.doc.applyUpdate(update, "remote");
  for (const other of [ana, cleo]) assert.deepEqual(text(other), expected);
});

test("typing follows a scene whose move came before some of its text", () => {
  const [ana, ben, cleo] = writers(11, 12, 13) as [DocumentSession, DocumentSession, DocumentSession], fromAna = sent(ana), fromBen = sent(ben), fromCleo = sent(cleo);
  ana.edit(() => ana.doc.insertText("a1", 10, " It rains."));
  cleo.doc.applyUpdate(fromAna[0]!, "remote");
  cleo.edit(() => void moveScene(cleo.doc, "h1", null));
  ben.edit(() => ben.doc.insertText("a1", 4, "slowly "));
  for (const update of fromCleo) ben.doc.applyUpdate(update, "remote");
  assert.ok(ben.doc.isWaiting);
  ben.doc.applyUpdate(fromAna[0]!, "remote");
  const expected = ["EXT. DAIRY - DAY", "Milk drips.", "INT. SILO - NIGHT", "Dust settles.", "INT. BARN - DAY", "Hay slowly falls. It rains."];
  assert.deepEqual(text(ben), expected);
  for (const update of fromBen) for (const other of [ana, cleo]) other.doc.applyUpdate(update, "remote");
  for (const update of fromCleo) ana.doc.applyUpdate(update, "remote");
  for (const other of [ana, cleo]) assert.deepEqual(text(other), expected);
});
