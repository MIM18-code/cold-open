import assert from "node:assert/strict";
import test from "node:test";
import * as Y from "yjs";
import { newRevisionSet, plainText, ScreenplayDoc, updateRevisionState, type Run } from "@screenplay/engine";
import { DocumentSession } from "../src/renderer/core/session.ts";
import { exchangeLosses } from "../src/renderer/features/file/preflight.ts";
import { applyDialogueDrafts, dialogueDraft, dialogueDraftRecords, discardDialogueDraft, saveDialogueDraft } from "../src/renderer/features/dialogue-desk/drafts.ts";
import { createRecord, putRecord, records } from "../src/renderer/features/rewrite/records.ts";
import { trackSession } from "../src/renderer/features/revisions/tracking.ts";
import { changes, decide, fragmentText, setTracking, watchChanges } from "../src/renderer/features/track-changes/model.ts";

test("disconnected edits to an existing dialogue draft merge both writers' text and undo locally", () => {
  const first = DocumentSession.untitled(), id = first.doc.paragraphs()[0]!.id;
  saveDialogueDraft(first, id, "Hello.", "Hello there.");
  const second = new DocumentSession(ScreenplayDoc.fromUpdate(first.doc.encodeState()));
  first.undo.clear();
  second.undo.clear();
  try {
    saveDialogueDraft(first, id, "Hello.", "Hello there, Alice.");
    saveDialogueDraft(second, id, "Hello.", "Well, Hello there.");
    const firstUpdate = Y.encodeStateAsUpdate(first.doc.ydoc);
    const secondUpdate = Y.encodeStateAsUpdate(second.doc.ydoc);
    Y.applyUpdate(first.doc.ydoc, secondUpdate);
    Y.applyUpdate(second.doc.ydoc, firstUpdate);
    const merged = { base: "Hello.", text: "Well, Hello there, Alice." };
    assert.deepEqual(dialogueDraft(first, id), merged);
    assert.deepEqual(dialogueDraft(second, id), merged);
    first.undo.undo();
    assert.equal(dialogueDraft(first, id)?.text, "Well, Hello there.");
    assert.equal(first.dirty, true);
    assert(exchangeLosses(first.doc, "fountain").some((loss) => loss.text === "1 alternate line"));
  } finally {
    first.destroy();
    second.destroy();
  }
});

test("disconnected migrations of legacy dialogue drafts retain both editable versions", () => {
  const first = DocumentSession.untitled(), id = first.doc.paragraphs()[0]!.id;
  first.edit(() => putRecord(first.doc, createRecord("alternative", "Dialogue draft", "Hello there.", {
    dialogueDraft: { paragraphId: id, base: "Hello." },
  })));
  const second = new DocumentSession(ScreenplayDoc.fromUpdate(first.doc.encodeState()));
  try {
    saveDialogueDraft(first, id, "Hello.", "Hello there, Alice.");
    saveDialogueDraft(second, id, "Hello.", "Well, Hello there.");
    const firstUpdate = first.doc.encodeState(), secondUpdate = second.doc.encodeState();
    Y.applyUpdate(first.doc.ydoc, secondUpdate);
    Y.applyUpdate(second.doc.ydoc, firstUpdate);
    const expected = ["Hello there, Alice.", "Well, Hello there."].sort();
    for (const session of [first, second]) {
      assert.deepEqual(dialogueDraftRecords(session, id).map(record => record.text).sort(), expected);
      assert.equal(records(session.doc, "alternative").length, 2);
    }
    const own = dialogueDraftRecords(first, id).find(record => record.text === expected[0])!;
    saveDialogueDraft(first, id, "Hello.", "Hello there, Alice!", own.id);
    assert.equal(dialogueDraft(first, id, own.id)?.text, "Hello there, Alice!");
  } finally {
    first.destroy();
    second.destroy();
  }
});

test("typing back to the source wording preserves a disconnected writer's new text", () => {
  const first = DocumentSession.untitled(), id = first.doc.paragraphs()[0]!.id;
  saveDialogueDraft(first, id, "Hello.", "Hello there.");
  const second = new DocumentSession(ScreenplayDoc.fromUpdate(first.doc.encodeState()));
  try {
    saveDialogueDraft(first, id, "Hello.", "Hello.");
    assert.equal(dialogueDraft(first, id), undefined);
    saveDialogueDraft(second, id, "Hello.", "Well, Hello there.");
    const firstUpdate = first.doc.encodeState(), secondUpdate = second.doc.encodeState();
    Y.applyUpdate(first.doc.ydoc, secondUpdate);
    Y.applyUpdate(second.doc.ydoc, firstUpdate);
    assert.equal(dialogueDraft(first, id)?.text, "Well, Hello.");
    assert.deepEqual(dialogueDraft(first, id), dialogueDraft(second, id));
  } finally {
    first.destroy();
    second.destroy();
  }
});

test("dialogue drafts mark the session dirty and survive native recovery without applying to the script", () => {
  const session = DocumentSession.untitled(), id = session.doc.paragraphs()[0]!.id;
  saveDialogueDraft(session, id, "", "A different line.");
  assert.equal(session.dirty, true);
  assert(exchangeLosses(session.doc, "fountain").some((loss) => loss.text === "1 alternate line"));
  assert.equal(session.doc.paragraph(id).runs.length, 0);
  const reopened = new DocumentSession(ScreenplayDoc.fromUpdate(session.doc.encodeState()));
  assert.deepEqual(dialogueDraft(reopened, id), { base: "", text: "A different line." });
  saveDialogueDraft(reopened, id, "", "");
  assert.equal(dialogueDraft(reopened, id), undefined);
  session.undo.undo();
  assert.equal(dialogueDraft(session, id), undefined);
  session.destroy();
  reopened.destroy();
});

test("dialogue draft diffs preserve Unicode and drafts survive flattened snapshot metadata", () => {
  const session = DocumentSession.untitled(), restored = DocumentSession.untitled();
  const id = session.doc.paragraphs()[0]!.id;
  try {
    saveDialogueDraft(session, id, "Hello", "Hello 😀");
    saveDialogueDraft(session, id, "Hello", "Hello 😁");
    assert.equal(dialogueDraft(session, id)?.text, "Hello 😁");
    restored.edit(() => {
      for (const [key, value] of Object.entries(session.doc.meta.toJSON())) restored.doc.meta.set(key, value);
    });
    assert.equal(dialogueDraft(restored, id)?.text, "Hello 😁");
    saveDialogueDraft(restored, id, "Hello", "Hello again 😁");
    assert.equal(dialogueDraft(restored, id)?.text, "Hello again 😁");
  } finally {
    session.destroy();
    restored.destroy();
  }
});

test("read-only dialogue drafts cannot change document metadata", () => {
  const session = DocumentSession.untitled();
  session.setReadOnly(true);
  assert.throws(() => saveDialogueDraft(session, "p", "old", "new"), /read-only/);
  assert.equal(session.dirty, false);
  session.destroy();
});

test("an edit form opened before a co-writer's Dialogue Desk typing refuses to save over it", () => {
  const first = DocumentSession.untitled(), id = first.doc.paragraphs()[0]!.id;
  saveDialogueDraft(first, id, "Hello.", "Hello there.");
  const second = new DocumentSession(ScreenplayDoc.fromUpdate(first.doc.encodeState()));
  try {
    // A opens the draft's edit form in Notes.
    const opened = dialogueDraftRecords(first, id)[0]!;
    // B types in Dialogue Desk and the change arrives.
    saveDialogueDraft(second, id, "Hello.", "Hello there, friend.");
    Y.applyUpdate(first.doc.ydoc, Y.encodeStateAsUpdate(second.doc.ydoc));
    // A changes only the title and saves the stale form.
    assert.throws(() => first.edit(() => putRecord(first.doc, { ...opened, title: "Renamed" }, opened.revision)), /changed/);
    assert.equal(dialogueDraft(first, id)?.text, "Hello there, friend.");
  } finally {
    first.destroy();
    second.destroy();
  }
});

test("a draft typed back to its source starts from the script's new line after that line changes", () => {
  const session = DocumentSession.untitled(), id = session.doc.paragraphs()[0]!.id;
  try {
    saveDialogueDraft(session, id, "Hello.", "Hello there.");
    saveDialogueDraft(session, id, "Hello.", "Hello.");
    assert.equal(dialogueDraft(session, id), undefined);
    // The script's line becomes "Hi." and the writer drafts from it.
    saveDialogueDraft(session, id, "Hi.", "Hi, you.");
    assert.deepEqual(dialogueDraft(session, id), { base: "Hi.", text: "Hi, you." });
  } finally {
    session.destroy();
  }
});

test("undoing one writer's typing keeps a draft that also holds a co-writer's text, whichever client ID is higher", () => {
  for (const [a, b] of [[200, 100], [100, 200]] as const) {
    const first = DocumentSession.untitled(), id = first.doc.paragraphs()[0]!.id;
    saveDialogueDraft(first, id, "Hello.", "Hello there.");
    const second = new DocumentSession(ScreenplayDoc.fromUpdate(first.doc.encodeState()));
    first.doc.ydoc.clientID = a;
    second.doc.ydoc.clientID = b;
    first.undo.clear();
    try {
      saveDialogueDraft(first, id, "Hello.", "Hello there, Alice.");
      saveDialogueDraft(second, id, "Hello.", "Well, Hello there.");
      const one = Y.encodeStateAsUpdate(first.doc.ydoc), two = Y.encodeStateAsUpdate(second.doc.ydoc);
      Y.applyUpdate(first.doc.ydoc, two);
      Y.applyUpdate(second.doc.ydoc, one);
      first.undo.undo();
      Y.applyUpdate(second.doc.ydoc, Y.encodeStateAsUpdate(first.doc.ydoc));
      assert.equal(dialogueDraft(first, id)?.text, "Well, Hello there.");
      assert.equal(dialogueDraft(second, id)?.text, "Well, Hello there.");
    } finally {
      first.destroy();
      second.destroy();
    }
  }
});

test("an edit form opened before a co-writer's Undo refuses to save over the restored text", () => {
  const first = DocumentSession.untitled(), id = first.doc.paragraphs()[0]!.id;
  saveDialogueDraft(first, id, "Hello.", "Hello there, Bob.");
  const second = new DocumentSession(ScreenplayDoc.fromUpdate(first.doc.encodeState()));
  second.undo.clear();
  try {
    saveDialogueDraft(second, id, "Hello.", "Hello there.");
    Y.applyUpdate(first.doc.ydoc, Y.encodeStateAsUpdate(second.doc.ydoc));
    const opened = dialogueDraftRecords(first, id)[0]!;
    second.undo.undo();
    Y.applyUpdate(first.doc.ydoc, Y.encodeStateAsUpdate(second.doc.ydoc));
    assert.equal(dialogueDraft(first, id)?.text, "Hello there, Bob.");
    assert.throws(() => first.edit(() => putRecord(first.doc, { ...opened, title: "Renamed" }, opened.revision)), /changed/);
    assert.equal(dialogueDraft(first, id)?.text, "Hello there, Bob.");
  } finally {
    first.destroy();
    second.destroy();
  }
});

/** A session holding one speech, with the app's watchers, and a way to change its wording as the window does. */
function speech(runs: Run[]) {
  const session = new DocumentSession(ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
    { id: "cue", type: "character", runs: [{ text: "WREN" }] }, { id: "d", type: "dialogue", runs },
  ] }));
  trackSession(session);
  watchChanges(session, () => "Jo");
  const read = () => session.doc.paragraph("d").runs;
  const apply = (text: string) => {
    saveDialogueDraft(session, "d", plainText(read()), text);
    applyDialogueDrafts(session, [{ paragraphId: "d" }]);
    assert.equal(plainText(read()), text);
  };
  return { session, read, apply };
}
const revisionMode = (session: DocumentSession) => session.edit(() => updateRevisionState(session.doc, (state) => {
  const first = newRevisionSet(state), sets = [first, newRevisionSet({ ...state, sets: [first] })];
  return { sets, currentSetId: "2", tracking: true };
}));

test("applying a draft changes only the changed words, and one Undo takes it back", () => {
  const before: Run[] = [
    { text: "I " }, { text: "never", italic: true }, { text: " said ", fdx: { RevisionID: "1" } }, { text: "check this", note: true }, { text: " yes" },
  ];
  const { session, read, apply } = speech(before);
  apply("She never said check this no");
  assert.deepEqual(read(), [{ text: "She " }, ...before.slice(1, 4), { text: " no" }]);
  session.undo.undo();
  assert.deepEqual(read(), before);
  assert.equal(dialogueDraft(session, "d")?.text, "She never said check this no");
  session.undo.redo();
  assert.equal(plainText(read()), "She never said check this no");
});

test("a renamed draft leaves nothing in the script's metadata once it is applied or discarded", () => {
  for (const finish of [(session: DocumentSession) => applyDialogueDrafts(session, [{ paragraphId: "d" }]), (session: DocumentSession) => discardDialogueDraft(session, "d")]) {
    const { session } = speech([{ text: "I never said" }]);
    saveDialogueDraft(session, "d", "I never said", "She never said");
    session.edit(() => { const [record] = records(session.doc, "alternative"); putRecord(session.doc, { ...record!, title: "Colder" }, record!.revision); });
    finish(session);
    assert.deepEqual([...session.doc.meta.keys()].filter((key) => key.startsWith("workbench.")), []);
  }
});

test("in Revision Mode only the changed words of a draft are marked", () => {
  const { session, read, apply } = speech([{ text: "I " }, { text: "never", italic: true }, { text: " said", fdx: { RevisionID: "1" } }, { text: " yes" }]);
  revisionMode(session);
  apply("She never said no");
  assert.deepEqual(read(), [
    { text: "She", fdx: { RevisionID: "2" } }, { text: " " }, { text: "never", italic: true }, { text: " said", fdx: { RevisionID: "1" } }, { text: " " },
    { text: "no", fdx: { RevisionID: "2" } },
  ]);
});

test("a changed word keeps its own formatting, and a word joined to a note or half in italics loses neither", () => {
  const { read, apply } = speech([{ text: "It is " }, { text: "over", bold: true }, { text: ". Un" }, { text: "believ", italic: true }, { text: "able" }, { text: "sure?", note: true }, { text: " Go" }]);
  apply("It is done. Unbelievablysure? Go now");
  assert.deepEqual(read(), [{ text: "It is " }, { text: "done", bold: true }, { text: ". Un" }, { text: "believ", italic: true }, { text: "ably" }, { text: "sure?", note: true }, { text: " Go now" }]);
  const note = speech([{ text: "Go." }, { text: "sure?", note: true }]);
  note.apply("Go.sure? Now.");
  assert.deepEqual(note.read(), [{ text: "Go." }, { text: "sure?", note: true }, { text: " Now." }], "words added after a note are spoken");
});

test("with Track Changes each changed passage is reviewed on its own, and earlier proposals are updated", () => {
  const { session, read, apply } = speech([{ text: "I " }, { text: "never", italic: true }, { text: " said yes to the old plan." }]);
  const original = read();
  setTracking(session, true);
  const list = () => changes(session.doc).map((c) => [fragmentText(c.removed), c.added, !!c.range]);
  session.edit(() => session.doc.insertText("d", 13, "really very big "));
  session.undo.stopCapturing();
  const inserted = read();
  apply("She never said truly very bold yes to a new scheme.");
  assert.deepEqual(list(), [["I", "She", true], ["", "truly very bold ", true], ["the old plan", "a new scheme", true]]);
  session.undo.undo();
  assert.deepEqual(read(), inserted);
  assert.deepEqual(list(), [["", "really very big ", true]]);
  session.undo.redo();
  decide(session, [changes(session.doc)[1]!], "reject");
  assert.equal(plainText(read()), "She never said yes to a new scheme.");
  decide(session, changes(session.doc), "reject");
  assert.deepEqual(read(), original);
  assert.deepEqual(list(), []);
});
