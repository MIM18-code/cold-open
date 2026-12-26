import assert from "node:assert/strict";
import { test } from "node:test";
import * as Y from "yjs";
import { ScreenplayDoc, isOmitted, moveScenes, moveSection, omitScene, plainText, strandedMoveRange, structuralMoveScene } from "@screenplay/engine";
import { DocumentSession } from "../src/renderer/core/session.ts";
import { decodeNative, encodeNative } from "../src/renderer/core/fileformat.ts";
import { exchangeLosses } from "../src/renderer/features/file/preflight.ts";

function pair() {
  const a = new DocumentSession(ScreenplayDoc.fromScript({ titlePage: [], paragraphs: ["a", "b", "c"].flatMap(id => [
    { id, sceneId: id, type: "sceneHeading" as const, runs: [{ text: `INT. ${id.toUpperCase()} - DAY` }] },
    { id: `${id}-text`, type: "action" as const, runs: [{ text: `${id} text` }] },
  ]) }));
  const b = new DocumentSession(ScreenplayDoc.fromUpdate(a.doc.encodeState()));
  const sync = () => {
    a.doc.applyUpdate(b.doc.encodeState(), "net"); b.doc.applyUpdate(a.doc.encodeState(), "net");
    a.doc.applyUpdate(b.doc.encodeState(), "net"); b.doc.applyUpdate(a.doc.encodeState(), "net");
    assert.deepEqual(a.script(), b.script());
  };
  // The character before the typing is gone in the copy, so there is no telling where the typing goes.
  const strand = () => {
    a.edit(() => { moveScenes(a.doc, ["b"], null); a.doc.deleteText("b-text", 1, 1); });
    b.edit(() => b.doc.insertText("b-text", 2, "RECOVER ")); sync();
    assert.equal(a.moveConflicts.length, 0);
    assert.equal(b.moveConflicts.length, 1);
    return b.moveConflicts[0]!;
  };
  return { a, b, sync, strand, close: () => { for (const s of [a, b]) { s.destroy(); s.doc.ydoc.destroy(); } } };
}

test("a cut affects only those letters when the moved copy arrives after the deletion", () => {
  for (const offset of [0, 2, 4]) {
    const { a, b, sync, close } = pair();
    try {
      a.edit(() => moveScenes(a.doc, ["b"], null));
      a.undo.undo();
      sync();
      a.undo.stopCapturing();
      a.edit(() => a.doc.deleteText("b-text", offset, 2));
      b.edit(() => moveScenes(b.doc, ["b"], null));
      // A reconnect can bring the delete set first. Yjs now has one deleted span for both cuts.
      a.doc.applyUpdate(Y.encodeStateAsUpdate(b.doc.ydoc, Y.encodeStateVector(b.doc.ydoc)), "net");
      const check = (text: string) => {
        sync();
        assert.equal(plainText(a.doc.paragraph("b-text").runs), text);
        assert.equal(a.doc.paragraphs().at(-1)!.id, "b-text");
      };
      const cut = "b text".slice(0, offset) + "b text".slice(offset + 2);
      check(cut);
      a.undo.undo();
      check("b text");
      a.undo.redo();
      check(cut);
    } finally { close(); }
  }
});

test("only the typist's running session holds a notice; native saves and followers do not", () => {
  const { a, b, strand, close } = pair();
  try {
    const follower = new DocumentSession(ScreenplayDoc.fromUpdate(a.doc.encodeState()));
    const conflict = strand();
    assert.equal(conflict.text, "RECOVER ");
    assert.equal(a.undo.undoStack.length, 1);
    assert.equal(b.undo.undoStack.length, 1);
    assert.deepEqual(exchangeLosses(b.doc, "fountain"), []);
    const reopened = new DocumentSession(decodeNative(encodeNative(b.doc, "Draft")).doc);
    try {
      follower.setReadOnly(true);
      follower.doc.applyUpdate(b.doc.encodeState(), "net");
      assert.deepEqual(follower.moveConflicts, []);
      assert.equal(follower.undo.undoStack.length, 0);
      assert.deepEqual(reopened.moveConflicts, []);
      assert.ok(reopened.doc.body.toString().includes("RECOVER "));
      assert.deepEqual(reopened.script(), b.script());
    } finally { for (const s of [reopened, follower]) { s.destroy(); s.doc.ydoc.destroy(); } }
  } finally { close(); }
});

test("only the Mac that saved offline typing carries it along with a move after restarting", () => {
  const { a, b, close } = pair(), prior = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true,
    value: { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage),
      get length() { return storage.size; }, key: (i: number) => [...storage.keys()][i] ?? null } });
  try {
    b.edit(() => b.doc.insertText("b-text", 2, "before closing "));
    const file = encodeNative(b.doc);
    a.edit(() => moveScenes(a.doc, ["b"], null));
    const reopened = new DocumentSession(decodeNative(file).doc);
    storage.clear();
    const other = new DocumentSession(decodeNative(file).doc);
    try {
      assert.notEqual(reopened.doc.ydoc.clientID, b.doc.ydoc.clientID);
      other.doc.applyUpdate(a.doc.encodeState(), "net");
      assert.equal(plainText(other.doc.paragraph("b-text").runs), "b text");
      reopened.doc.applyUpdate(a.doc.encodeState(), "net");
      for (const s of [a, other]) {
        s.doc.applyUpdate(reopened.doc.encodeState(), "net");
        assert.deepEqual(s.script(), reopened.script());
        assert.equal(plainText(s.doc.paragraph("b-text").runs), "b before closing text");
      }
    } finally { for (const s of [reopened, other]) { s.destroy(); s.doc.ydoc.destroy(); } }
  } finally {
    if (prior) Object.defineProperty(globalThis, "localStorage", prior); else Reflect.deleteProperty(globalThis, "localStorage");
    close();
  }
});

test("Leave it here changes only session memory, and Undo/Redo cannot resurrect the notice", () => {
  const { a, b, sync, strand, close } = pair();
  try {
    const conflict = strand(), before = b.doc.encodeState(), undoCount = b.undo.undoStack.length;
    let notifications = 0;
    b.onState(() => notifications++);
    b.leaveMoveText(conflict.id);
    assert.equal(notifications, 1);
    assert.deepEqual(b.doc.encodeState(), before);
    assert.equal(b.undo.undoStack.length, undoCount);
    assert.deepEqual(b.moveConflicts, []);
    b.undo.undo(); sync(); b.undo.redo(); sync();
    assert.deepEqual(b.moveConflicts, []);
    assert.deepEqual(a.moveConflicts, []);
    assert.ok(b.doc.body.toString().includes("RECOVER "));
    assert.equal(b.moveTextSelection(conflict), undefined);
  } finally { close(); }
});

test("notices disappear when their characters are edited, deleted, or formatted, including remote edits", () => {
  for (const action of ["edit", "delete", "format", "remote"]) {
    const { a, b, sync, strand, close } = pair();
    try {
      const conflict = strand(), range = strandedMoveRange(b.doc, conflict)!;
      if (action === "remote") { a.edit(() => a.doc.body.delete(range.start, 1)); sync(); }
      else b.edit(() => {
        if (action === "edit") b.doc.body.insert(range.start + 2, "!");
        if (action === "delete") b.doc.body.delete(range.start, range.length);
        if (action === "format") b.doc.body.format(range.start, 1, { bold: true });
      });
      assert.deepEqual(b.moveConflicts, [], action);
      b.undo.undo(); sync();
      assert.deepEqual(b.moveConflicts, [], action);
    } finally { close(); }
  }
});

test("a removed source scene disables Show the scene without discarding the stranded text", () => {
  const { a, b, sync, strand, close } = pair();
  try {
    const conflict = strand();
    a.edit(() => { a.doc.deleteParagraph("b-text"); a.doc.deleteParagraph("b"); }); sync();
    assert.equal(b.moveConflicts.length, 1);
    assert.match(structuralMoveScene(b.doc, conflict).reason!, /no longer exists/);
    assert.ok(b.moveTextSelection(conflict));
    assert.ok(b.doc.body.toString().includes("RECOVER "));
    b.leaveMoveText(conflict.id); assert.deepEqual(b.moveConflicts, []);
  } finally { close(); }
});

test("only the writer who was typing in a scene hears that a co-writer omitted it, until it is back", () => {
  const inLine = (doc: ScreenplayDoc) => doc.insertText("b-text", 2, "MORE"), atEnd = (doc: ScreenplayDoc) => doc.insertText("b-text", 6, "MORE");
  const below = (doc: ScreenplayDoc) => doc.insertText(doc.splitParagraph("b-text", 6, "action"), 0, "MORE");
  for (const type of [inLine, atEnd, below]) for (const ids of [[1, 2], [2, 1]] as const) for (const scene of ["a", "b"]) {
    const { a, b, sync, close } = pair();
    try {
      if (scene === "a") { a.edit(() => moveScenes(a.doc, ["b"], "a")); sync(); a.undo.clear(); }
      [a.doc.ydoc.clientID, b.doc.ydoc.clientID] = ids;
      a.edit(() => omitScene(a.doc, "b")); b.edit(() => type(b.doc)); sync();
      assert.deepEqual([a, b].map(({ moveConflicts }) => moveConflicts.map(({ text, heading }) => [text.trim(), heading])), [[], [["MORE", "INT. B - DAY"]]]);
      assert.ok(isOmitted(b.doc.paragraph(structuralMoveScene(b.doc, b.moveConflicts[0]!).headingId!)));
      a.undo.undo(); sync();
      assert.deepEqual(b.moveConflicts, []);
      const at = b.doc.indexOf("b-text") + Number(type === below);
      assert.ok(plainText(b.doc.paragraphs()[at]!.runs).includes("MORE"));
    } finally { close(); }
  }
});

test("single-writer moves, plain deletes, concurrent moves, and different-scene moves produce no session notices", () => {
  for (const action of ["single", "delete", "both", "different"]) {
    const { a, b, sync, close } = pair();
    try {
      a.edit(() => {
        if (action === "delete") { a.doc.deleteParagraph("b-text"); a.doc.deleteParagraph("b"); }
        else moveScenes(a.doc, [action === "different" ? "c" : "b"], action === "different" ? "a" : null);
        if (action === "single") a.doc.insertText("a-text", 2, "ORDINARY ");
      });
      b.edit(() => {
        if (action === "both") moveScenes(b.doc, ["b"], "a");
        else if (action !== "single") b.doc.insertText("b-text", 2, "TYPING ");
      });
      sync();
      assert.deepEqual(a.moveConflicts, [], action); assert.deepEqual(b.moveConflicts, [], action);
    } finally { close(); }
  }
});

test("remote Undo heals stranded typing and retires the notice and its selection", () => {
  const { a, b, sync, strand, close } = pair();
  try {
    const conflict = strand();
    a.undo.undo(); sync();
    assert.equal(plainText(b.doc.paragraph("b-text").runs), "b RECOVER text");
    assert.deepEqual(b.moveConflicts, []);
    assert.equal(b.moveTextSelection(conflict), undefined);
  } finally { close(); }
});

test("100 pending notices do not rescan or snapshot a 3000-paragraph section on unrelated typing", () => {
  const paragraphs = [
    { id: "act", type: "section" as const, depth: 1, runs: [{ text: "ACT ONE" }] },
    ...Array.from({ length: 3000 }, (_, i) => ({ id: `p${i}`, type: "action" as const, runs: [{ text: "a".repeat(70) }] })),
    { id: "other", type: "section" as const, depth: 1, runs: [{ text: "ACT TWO" }] },
    { id: "unrelated", type: "action" as const, runs: [{ text: "unrelated" }] },
  ];
  const a = new DocumentSession(ScreenplayDoc.fromScript({ titlePage: [], paragraphs }));
  const b = new DocumentSession(ScreenplayDoc.fromUpdate(a.doc.encodeState()));
  try {
    a.edit(() => { moveSection(a.doc, "act", null); for (let i = 0; i < 100; i++) a.doc.deleteText(`p${i * 20}`, 1, 1); });
    b.edit(() => { for (let i = 0; i < 100; i++) b.doc.insertText(`p${i * 20}`, 2, "X"); });
    b.doc.applyUpdate(a.doc.encodeState(), "net");
    assert.equal(b.moveConflicts.length, 100);
    const body = b.doc.body, toDelta = body.toDelta.bind(body);
    let snapshots = 0, walks = 0, first = body._start;
    Object.defineProperty(body, "_start", { configurable: true, get: () => { walks++; return first; }, set: value => { first = value; } });
    body.toDelta = (...args: Parameters<typeof body.toDelta>) => { snapshots++; return toDelta(...args); };
    const pending = b.moveConflicts;
    for (let i = 0; i < 10; i++) b.edit(() => b.doc.insertText("unrelated", 1, "!"));
    assert.deepEqual(b.moveConflicts, pending, "unrelated changes leave the notices as they are");
    assert.equal(snapshots, 0, "unrelated keystrokes do not snapshot the body");
    assert.ok(walks <= 20, `unrelated keystrokes started ${walks} body traversals`);
    assert.equal(b.moveConflicts.length, 100);
    const range = strandedMoveRange(b.doc, b.moveConflicts[50]!)!;
    snapshots = 0; walks = 0;
    b.edit(() => body.format(range.start, range.length, { bold: true }));
    assert.ok(snapshots <= 1, `one relevant change took ${snapshots} snapshots`);
    assert.ok(walks <= 3, `one relevant change started ${walks} body traversals`);
    assert.equal(b.moveConflicts.length, 99);
  } finally { for (const s of [a, b]) { s.destroy(); s.doc.ydoc.destroy(); } }
});

test("formatting that surrounds a notice still invalidates it when both format boundaries lie outside", () => {
  const { b, strand, close } = pair();
  try {
    const conflict = strand(), range = strandedMoveRange(b.doc, conflict)!;
    b.edit(() => b.doc.body.insert(range.start + range.length, "TAIL", {}));
    assert.equal(b.moveConflicts.length, 1);
    const text = plainText(b.doc.paragraph("a-text").runs);
    b.edit(() => b.doc.format("a-text", 2, text.length - 2, { bold: true }));
    assert.deepEqual(b.moveConflicts, []);
  } finally { close(); }
});

for (const withReturn of [false, true]) test(`Show where it is now selects the exact text without editing (Return=${withReturn})`, () => {
  const { a, b, sync, close } = pair();
  try {
    a.edit(() => { moveScenes(a.doc, ["b"], null); a.doc.deleteText("b-text", 1, 1); });
    b.edit(() => {
      b.doc.insertText("b-text", 2, "FIRST", { bold: true });
      if (withReturn) {
        const next = b.doc.splitParagraph("b-text", 7, "dialogue");
        b.doc.insertText(next, 0, "SECOND", { italic: true });
      }
    });
    sync();
    const conflict = b.moveConflicts[0]!, before = b.doc.encodeState(), undoCount = b.undo.undoStack.length;
    const selection = b.moveTextSelection(conflict)!, range = strandedMoveRange(b.doc, conflict)!;
    assert.equal(b.doc.bodyIndex(selection.anchor), range.start);
    assert.equal(b.doc.bodyIndex(selection.head), range.start + range.length);
    assert.equal(b.doc.body.toString().slice(range.start, range.start + range.length), withReturn ? "FIRST\nSECOND" : "FIRST");
    assert.deepEqual(b.doc.encodeState(), before);
    assert.equal(b.undo.undoStack.length, undoCount);
    assert.deepEqual(structuralMoveScene(b.doc, conflict), { headingId: "b" });
    b.undo.stopCapturing();
    b.edit(() => b.doc.deleteRange(selection.anchor, selection.head));
    assert.deepEqual(b.moveConflicts, []);
    b.undo.undo(); sync();
    assert.deepEqual(b.moveConflicts, []);
    assert.ok(b.doc.body.toString().includes(conflict.text));
  } finally { close(); }
});

test("move knowledge syncs and survives native saves without exchange-preflight warnings", () => {
  const { a, b, sync, close } = pair();
  try {
    const before = exchangeLosses(a.doc, "fountain");
    a.edit(() => moveScenes(a.doc, ["b"], null)); sync();
    const key = `move.${a.doc.ydoc.clientID}`, record = a.doc.meta.get(key);
    assert.ok(record); assert.deepEqual(b.doc.meta.get(key), record);
    assert.deepEqual(exchangeLosses(a.doc, "fountain"), before);
    const reopened = new DocumentSession(decodeNative(encodeNative(a.doc, "Draft")).doc);
    try {
      assert.deepEqual(reopened.doc.meta.get(key), record);
      assert.deepEqual(reopened.moveConflicts, []);
      assert.deepEqual(exchangeLosses(reopened.doc, "fountain"), before);
    } finally { reopened.destroy(); reopened.doc.ydoc.destroy(); }
  } finally { close(); }
});

test("mover Undo/Redo does not resurrect dismissed notices, and new typing follows a fresh move", () => {
  const { a, b, sync, strand, close } = pair();
  try {
    b.leaveMoveText(strand().id);
    a.undo.undo(); sync(); a.undo.redo(); sync();
    assert.equal(b.moveConflicts.length, 0);
    assert.ok(b.doc.body.toString().includes("RECOVER "));
    a.undo.stopCapturing();
    a.edit(() => moveScenes(a.doc, ["b"], "a"));
    b.edit(() => b.doc.insertText("b-text", 2, "FRESH ")); sync();
    assert.deepEqual(b.moveConflicts, []);
    assert.match(plainText(b.doc.paragraph("b-text").runs), /^btFRESH ext/);
  } finally { close(); }
});

for (const type of ["plain", "bold", "dialogue", "sceneHeading"] as const) test(`a move record arriving apart from its move raises no notice for ${type} typing`, () => {
  const { a, b, close } = pair();
  const set = a.doc.meta.set.bind(a.doc.meta);
  let delayed!: [string, unknown];
  try {
    a.doc.meta.set = (key, value) => {
      if (key.startsWith("move.")) { delayed = [key, value]; return value; }
      return set(key, value);
    };
    a.edit(() => moveScenes(a.doc, ["b"], null));
    a.doc.meta.set = set;
    b.edit(() => {
      if (type === "plain") b.doc.insertText("b-text", 2, "LATE");
      else if (type === "bold") b.doc.insertText("b-text", 6, "LATE", { bold: true });
      else { const next = b.doc.splitParagraph("b-text", 6, type); b.doc.insertText(next, 0, "LATE"); }
    });
    b.doc.applyUpdate(a.doc.encodeState(), "net");
    a.doc.ydoc.transact(() => set(...delayed));
    b.doc.applyUpdate(a.doc.encodeState(), "net");
    // moveRanges never splits a record from its move; one that arrives apart is skipped rather than guessed at.
    assert.deepEqual(b.moveConflicts, []);
  } finally { a.doc.meta.set = set; close(); }
});

for (const operation of ["undo", "redo"] as const) test(`concurrent typing goes along with ${operation} of a move`, () => {
  const { a, b, sync, close } = pair();
  try {
    a.edit(() => moveScenes(a.doc, ["b"], null)); sync();
    if (operation === "redo") { a.undo.undo(); sync(); }
    if (operation === "undo") a.undo.undo(); else a.undo.redo();
    b.edit(() => b.doc.insertText("b-text", 2, "UNRECORDED")); sync();
    assert.equal(b.moveConflicts.length, 0);
    assert.ok(b.doc.body.toString().includes("UNRECORDED"));
    assert.equal(plainText(b.doc.paragraph("b-text").runs).includes("UNRECORDED"), true);
  } finally { close(); }
});

test("a scene is not lost when each writer's app takes out the other one's copy", () => {
  const { a, b, close } = pair(), forA: Uint8Array[] = [], forB: Uint8Array[] = [];
  const hear = () => { for (const [s, updates] of [[a, forA], [b, forB]] as const) for (const update of updates.splice(0)) s.doc.applyUpdate(update, "net"); };
  const move = (s: DocumentSession, id: string, before: string | null) => { s.edit(() => moveScenes(s.doc, [id], before)); s.undo.stopCapturing(); };
  try {
    [a.doc.ydoc.clientID, b.doc.ydoc.clientID] = [10, 20];
    for (const [s, updates] of [[a, forB], [b, forA]] as const) s.doc.ydoc.on("update", (update: Uint8Array, origin: unknown) => { if (origin !== "net") updates.push(update); });
    move(a, "a", null); hear();
    move(b, "c", "b"); move(b, "a", "b"); move(a, "c", "b");
    for (const update of forA.splice(0)) a.doc.applyUpdate(update, "net");
    b.undo.undo(); a.undo.undo();
    for (let round = 0; round < 5; round++) hear();
    assert.deepEqual([forA, forB], [[], []]);
    for (const { doc } of [a, b]) assert.equal(doc.body.toString(), "\nINT. B - DAY\nb text\nINT. C - DAY\nc text\nINT. A - DAY\na text");
  } finally { close(); }
});
