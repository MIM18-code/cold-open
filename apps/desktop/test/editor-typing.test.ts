// What one Undo takes back while writing, in the app's own script editor.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Y from "yjs";
import { newRevisionSet, plainText, revisedRanges, ScreenplayDoc, updateRevisionState } from "@screenplay/engine";

import { openEditor, type EditorView } from "./collab/page.ts";
import { DocumentSession } from "../src/renderer/core/session.ts";
import { trackSession } from "../src/renderer/features/revisions/tracking.ts";
import { changes, fragmentText, setTracking, watchChanges } from "../src/renderer/features/track-changes/model.ts";

const lines = (doc: ScreenplayDoc) => doc.paragraphs().map((p) => `${p.type}: ${plainText(p.runs)}`);
const type = (view: EditorView, text: string) => { for (const letter of text) view.type(letter); };
const HEADING = "sceneHeading: INT. KITCHEN - NIGHT";

/** An editor with a heading typed, in a script that is plain, tracks changes or marks a revision. */
async function writing(how: "plainly" | "with Track Changes" | "in Revision Mode") {
  const session = new DocumentSession(ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [{ id: "h", type: "sceneHeading", runs: [{ text: "INT. KITCHEN - NIGHT" }] }] }));
  const stops = [trackSession(session), watchChanges(session, () => "Jo")];
  if (how === "with Track Changes") setTracking(session, true);
  if (how === "in Revision Mode") session.edit(() => updateRevisionState(session.doc, (state) => {
    const set = newRevisionSet(state, { date: "10/30/26" });
    return { sets: [set], currentSetId: set.id, tracking: true };
  }));
  session.undo.clear();
  const { editor, view } = await openEditor(session);
  editor.setSelection({ paragraphId: "h", offset: 20 });
  return { session, doc: session.doc, view, close: () => { stops.forEach((stop) => stop()); editor.destroy(); } };
}

for (const how of ["plainly", "with Track Changes", "in Revision Mode"] as const) {
  test(`writing ${how}, Undo takes back one line at a time however fast they were typed`, async () => {
    const { session, doc, view, close } = await writing(how);
    view.key("Enter");
    type(view, "Mara waits.");
    view.key("Enter");
    view.key("Tab");
    type(view, "mara");
    view.key("Enter");
    type(view, "Hello.");
    const typed = [HEADING, "action: Mara waits.", "character: MARA", "dialogue: Hello."];
    assert.deepEqual(lines(doc), typed);
    session.undo.undo();
    assert.deepEqual(lines(doc), typed.slice(0, 3));
    session.undo.undo();
    assert.deepEqual(lines(doc), [HEADING, "action: Mara waits.", "action: "]);
    session.undo.undo();
    assert.deepEqual(lines(doc), typed.slice(0, 2));
    session.undo.undo();
    assert.deepEqual(lines(doc), [HEADING]);
    assert.ok(!session.undo.canUndo());
    while (session.undo.canRedo()) session.undo.redo();
    assert.deepEqual(lines(doc), typed);
    close();
  });

  test(`writing ${how}, a typed scene prefix makes a heading, and one Undo leaves the line as it was typed`, async () => {
    const { session, doc, view, close } = await writing(how);
    view.key("Enter");
    type(view, "ext. ");
    assert.deepEqual(lines(doc), [HEADING, "sceneHeading: EXT. "]);
    if (how === "with Track Changes") assert.deepEqual(changes(doc).map(({ removed, added }) => [fragmentText(removed), added]), [["", "\nEXT. "]]);
    if (how === "in Revision Mode") assert.ok(revisedRanges(doc.paragraphs()[1]!).length);
    session.undo.undo();
    assert.deepEqual(lines(doc), [HEADING, "action: ext. "]);
    // The writer meant it: going on leaves the line alone.
    type(view, "walls");
    assert.deepEqual(lines(doc), [HEADING, "action: ext. walls"]);
    close();
  });
}

test("a stage play's action stays action after a scene prefix", async () => {
  const { session, doc, view, close } = await writing("plainly");
  session.edit(() => doc.meta.set("template", "stage"));
  view.key("Enter");
  type(view, "Ext. ");
  assert.equal(lines(doc)[1], "action: Ext. ");
  close();
});

test("a scene prefix keeps what a co-writer typed on the line meanwhile, and Undo takes back only its own part", async () => {
  const { session, doc, view, close } = await writing("plainly");
  view.key("Enter");
  type(view, "ext.");
  const other = new ScreenplayDoc();
  Y.applyUpdate(other.ydoc, Y.encodeStateAsUpdate(doc.ydoc));
  other.insertText(other.paragraphs()[1]!.id, 4, "?");
  type(view, " ");
  Y.applyUpdate(doc.ydoc, Y.encodeStateAsUpdate(other.ydoc), "remote");
  Y.applyUpdate(other.ydoc, Y.encodeStateAsUpdate(doc.ydoc));
  assert.deepEqual(lines(doc), lines(other));
  assert.match(lines(doc)[1]!, /^sceneHeading: EXT\.( \?|\? )$/);
  session.undo.undo();
  assert.match(lines(doc)[1]!, /^action: ext\.( \?|\? )$/);
  close();
});
