// Native save and restart between a local edit and receiving a co-writer's move.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { moveScene, plainText, recordedMoves, ScreenplayDoc } from "@screenplay/engine";

import { HistoryStore } from "../src/main/history/store.ts";
import { decodeNative, encodeForSave, encodeNative } from "../src/renderer/core/fileformat.ts";
import { sceneCopies } from "../src/renderer/core/scene-copies.ts";
import { DocumentSession } from "../src/renderer/core/session.ts";
import { changes, decide, setTracking, watchChanges } from "../src/renderer/features/track-changes/model.ts";

const rows = ["a", "b", "c", "d"].flatMap(id => [
  { id, type: "sceneHeading" as const, sceneId: id, runs: [{ text: id.toUpperCase() }] },
  { id: id + "1", type: "action" as const, runs: [{ text: id === "b" ? "Jo closes the door." : id }] },
]);

function pair() {
  const prior = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true,
    value: { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage),
      get length() { return storage.size; }, key: (i: number) => [...storage.keys()][i] ?? null } });
  const sessions: DocumentSession[] = [];
  const open = (doc: ScreenplayDoc) => {
    const s = new DocumentSession(doc);
    sessions.push(s);
    return s;
  };
  const a = open(ScreenplayDoc.fromScript({ titlePage: [], paragraphs: rows }));
  const b = open(ScreenplayDoc.fromUpdate(a.doc.encodeState()));
  [a.doc.ydoc.clientID, b.doc.ydoc.clientID] = [10, 20];
  const reopen = (s: DocumentSession) => open(decodeNative(encodeNative(s.doc)).doc);
  return { a, b, storage, reopen, close() {
    for (const s of sessions) { s.destroy(); s.doc.ydoc.destroy(); }
    if (prior) Object.defineProperty(globalThis, "localStorage", prior); else Reflect.deleteProperty(globalThis, "localStorage");
  } };
}

function sync(a: DocumentSession, b: DocumentSession) {
  for (let round = 0; round < 3; round++) {
    a.doc.applyUpdate(b.doc.encodeState(), "net");
    b.doc.applyUpdate(a.doc.encodeState(), "net");
  }
  assert.deepEqual(a.script(), b.script());
}

function move(s: DocumentSession, before: string | null) {
  s.undo.stopCapturing();
  s.edit(() => moveScene(s.doc, "b", before));
  s.undo.stopCapturing();
}

test("the same move undone offline on both Macs returns one scene after either or both apps restart", () => {
  for (const left of [false, true]) for (const right of [false, true]) for (const reverse of [false, true]) {
    const { a, b, reopen, close } = pair();
    try {
      const expected = a.script().paragraphs;
      move(a, null);
      move(b, "a");
      a.undo.undo();
      b.undo.undo();
      const first = left ? reopen(a) : a, second = right ? reopen(b) : b;
      if (reverse) sync(second, first); else sync(first, second);
      assert.deepEqual(first.script().paragraphs, expected);
      assert.deepEqual(reopen(first).script().paragraphs, expected);
    } finally { close(); }
  }
});

const cases = {
  cut: (s: DocumentSession) => s.edit(() => s.doc.deleteText("b1", 3, 7)),
  replace: (s: DocumentSession) => s.edit(() => s.doc.rewriteText("b1", "Jo bolts the door.")),
  remove: (s: DocumentSession) => s.edit(() => s.doc.deleteParagraph("b1")),
  style: (s: DocumentSession) => s.edit(() => { s.doc.format("b1", 3, 6, { bold: true }); s.doc.setType("b1", "dialogue"); }),
  undoStyle(s: DocumentSession) { cases.style(s); s.undo.undo(); },
  undoCut(s: DocumentSession) { cases.cut(s); s.undo.undo(); },
  redoCut(s: DocumentSession) { cases.undoCut(s); s.undo.redo(); },
};

test("edits made between a move's Undo and reconnect follow the one restored copy", () => {
  for (const apply of [cases.cut, cases.replace, cases.remove, cases.style, cases.undoCut, cases.redoCut]) {
    for (const reverse of [false, true]) for (const client of [5, 30]) {
      const { a, b, storage, reopen, close } = pair();
      try {
        a.doc.ydoc.clientID = client;
        move(a, null);
        move(b, "a");
        a.undo.undo();
        b.undo.undo();
        a.undo.stopCapturing();
        apply(a);
        const expected = a.script().paragraphs;
        const first = reopen(a);
        storage.clear(); // The other Mac has a separate profile.
        const second = reopen(b);
        if (reverse) sync(second, first); else sync(first, second);
        assert.deepEqual(first.script().paragraphs, expected);
        assert.deepEqual(reopen(first).script().paragraphs, expected);
      } finally { close(); }
    }
  }
});

test("a co-writer's Redo preserves offline edits and repeated Undo after reopening", () => {
  const undoTwice = (s: DocumentSession) => { cases.redoCut(s); s.undo.undo(); };
  for (const edit of [cases.cut, cases.replace, cases.remove, cases.undoCut, cases.redoCut, undoTwice]) {
    for (const seen of ["original", "moved", "undone"]) for (const reverse of [false, true]) {
      const { a, b, reopen, close } = pair();
      try {
        move(a, "a");
        if (seen === "moved") sync(a, b);
        a.undo.undo();
        if (seen === "undone") sync(a, b);
        edit(b);
        const expected = b.script().paragraphs.find(p => p.id === "b1");
        const resumed = reopen(b);
        a.undo.redo();
        if (reverse) sync(a, resumed); else sync(resumed, a);
        assert.equal(a.script().paragraphs[0]!.id, "b");
        assert.deepEqual(a.script().paragraphs.filter(p => p.id === "b1"), expected ? [expected] : []);
        assert.deepEqual(a.script().paragraphs.slice(expected ? 2 : 1), rows.filter(p => p.id[0] !== "b"));
        assert.deepEqual(reopen(resumed).script(), a.script());
      } finally { close(); }
    }
  }
});

for (const [name, edit] of Object.entries(cases)) test(`${name} survives reopening and a move that was offline`, () => {
  for (const count of [1, 9, 40]) for (const reverse of [false, true]) {
    const { a, b, reopen, close } = pair();
    try {
      edit(b);
      const expected = b.script().paragraphs.find(p => p.id === "b1");
      const resumed = reopen(reopen(b));
      for (let i = 0; i < count; i++) move(a, i % 2 ? "a" : null);
      if (reverse) sync(a, resumed); else sync(resumed, a);
      assert.deepEqual(a.script().paragraphs.find(p => p.id === "b1"), expected);
      assert.equal(a.script().paragraphs.length, expected ? rows.length : rows.length - 1);
      assert.deepEqual(resumed.moveConflicts, []);
      assert.deepEqual(reopen(a).script(), a.script());
    } finally { close(); }
  }
});

test("a second move cannot bring back a cut after a restart between one-way updates", () => {
  for (const edit of [cases.cut, cases.replace, cases.remove, cases.redoCut, cases.undoCut]) {
    const { a, b, reopen, close } = pair();
    try {
      edit(b);
      const expected = b.script().paragraphs.filter(p => p.id === "b1");
      move(a, null);
      b.doc.applyUpdate(a.doc.encodeState(), "net"); // A has not heard about B's cut.
      const resumed = reopen(b);
      assert.deepEqual(resumed.script().paragraphs.filter(p => p.id === "b1"), expected);
      move(a, "a");
      sync(resumed, a);
      assert.deepEqual(a.script().paragraphs.filter(p => p.id === "b1"), expected);
      assert.equal(a.script().paragraphs[0]!.id, "b");
      assert.deepEqual(reopen(a).script(), a.script());
    } finally { close(); }
  }
});

test("a cut in one visible copy keeps the other copy's words when the survivor moves again", () => {
  for (const earlier of [false, true]) for (const restart of [false, true]) {
    const { a, b, reopen, close } = pair();
    try {
      let third = reopen(a);
      third.doc.ydoc.clientID = 30;
      move(a, "a"); move(b, null);
      const firstMove = a.doc.encodeState();
      third.doc.applyUpdate(firstMove, "net");
      third.doc.applyUpdate(b.doc.encodeState(), "net");
      assert.equal(sceneCopies(third.doc).length, 1);
      if (earlier) {
        move(a, "d");
        third.doc.applyUpdate(a.doc.encodeState(), "net");
      }
      cases.cut(third);
      b.doc.applyUpdate(firstMove, "net"); // B withdraws the second copy, unaware of the cut.
      if (earlier) move(a, "a"); else a.undo.undo();
      third.doc.applyUpdate(a.doc.encodeState(), "net");
      if (restart) third = reopen(third);
      third.doc.applyUpdate(b.doc.encodeState(), "net");
      sync(third, a); sync(third, b); sync(a, b);
      assert.deepEqual(sceneCopies(a.doc), []);
      assert.equal(a.script().paragraphs.length, rows.length);
      assert.equal(plainText(a.doc.paragraph("b1").runs), "Jo closes the door.");
      assert.deepEqual(reopen(third).script(), a.script());
    } finally { close(); }
  }
});

test("a cut stays with its visible copy when three writers move a scene", () => {
  for (const restart of [false, true]) for (const again of [false, true]) {
    const { a, b, reopen, close } = pair();
    try {
      const c = reopen(a);
      c.doc.ydoc.clientID = 30;
      move(a, "a"); move(b, "d"); move(c, null);
      a.doc.applyUpdate(c.doc.encodeState(), "net");
      assert.equal(sceneCopies(a.doc)[0]?.identical, true);
      cases.cut(a);
      const writer = restart ? reopen(a) : a;
      if (again) { move(b, null); move(c, "d"); }
      writer.doc.applyUpdate(b.doc.encodeState(), "net");
      c.doc.applyUpdate(b.doc.encodeState(), "net"); // Neither B nor C has heard of the cut.
      writer.doc.applyUpdate(c.doc.encodeState(), "net");
      const settle = (edited: string) => {
        sync(writer, b); sync(writer, c); sync(b, c);
        const copies = sceneCopies(writer.doc);
        assert.equal(copies.length, 1);
        assert.equal(plainText(copies[0]!.original[1]!.runs), edited);
        assert.equal(plainText(copies[0]!.copy[1]!.runs), "Jo closes the door.");
        assert.deepEqual(reopen(writer).script(), writer.script());
      };
      settle("Jo the door.");
      if (!restart) {
        writer.undo.undo();
        settle("Jo closes the door.");
        writer.undo.redo();
        settle("Jo the door.");
      }
    } finally { close(); }
  }
});

test("two alternatives to an edited scene stay separate if just their formatting differs", () => {
  const { a, b, reopen, close } = pair();
  try {
    const c = reopen(a);
    c.doc.ydoc.clientID = 30;
    move(a, "a"); move(b, "d"); move(c, null);
    a.doc.applyUpdate(c.doc.encodeState(), "net");
    cases.cut(a);
    c.edit(() => c.doc.format("b1", 3, 6, { bold: true }));
    sync(a, b); sync(a, c); sync(b, c);
    const copies = sceneCopies(a.doc);
    assert.equal(copies.length, 2);
    for (const { copy } of copies) assert.equal(plainText(copy[1]!.runs), "Jo closes the door.");
    assert.equal(copies.filter(({ copy }) => copy[1]!.runs.some(run => run.bold)).length, 1);
  } finally { close(); }
});

test("a third writer's cut can arrive after the two moves without leaving a duplicate", () => {
  const { a, b, reopen, close } = pair();
  try {
    const third = reopen(a);
    third.doc.ydoc.clientID = 30;
    cases.cut(third);
    move(a, null); move(b, "a");
    third.doc.applyUpdate(a.doc.encodeState(), "net");
    const resumed = reopen(third);
    a.doc.applyUpdate(resumed.doc.encodeState(), "net");
    a.doc.applyUpdate(b.doc.encodeState(), "net");
    assert.equal(sceneCopies(a.doc).length, 1);
    sync(resumed, a); sync(resumed, b); sync(a, b);
    assert.deepEqual(sceneCopies(a.doc), []);
    assert.equal(a.script().paragraphs.length, rows.length);
    assert.equal(plainText(a.doc.paragraph("b1").runs), "Jo the door.");
  } finally { close(); }
});

test("a save captures local cuts and styles before the next edit, including through a later scene move", async () => {
  for (const edit of [cases.cut, cases.style]) {
    const { a, b, storage, close } = pair();
    try {
      await encodeForSave(b.doc);
      edit(b);
      const expected = b.doc.paragraph("b1");
      const saving = encodeForSave(b.doc, "Office", "11111111-2222-4333-8444-555555555555");
      b.edit(() => b.doc.insertText("b1", 0, "Later, "));
      const draft = await saving;
      storage.delete("screenplay.localWriters");
      const resumed = new DocumentSession(decodeNative(draft).doc);
      try {
        move(a, null);
        sync(resumed, a);
        assert.deepEqual(a.doc.paragraph("b1"), expected);
      } finally { resumed.destroy(); resumed.doc.ydoc.destroy(); }
    } finally { close(); }
  }
});

test("saving other scripts and autosaves cannot evict a closed draft's cuts, style or typing", () => {
  for (const edit of [cases.cut, cases.replace, cases.style]) {
    const { a, b, storage, close } = pair();
    const busy = new DocumentSession(ScreenplayDoc.fromScript({ titlePage: [], paragraphs: rows }));
    try {
      edit(b);
      const expected = b.doc.paragraph("b1"), draft = encodeNative(b.doc);
      for (let i = 0; i < 160; i++) {
        busy.edit(() => busy.doc.rewriteText("b1", "In another project " + i));
        encodeNative(busy.doc);
      }
      assert.equal(storage.size, 2); // Recent writer clocks and one key, regardless of draft count.
      storage.delete("screenplay.localWriters"); // Even if the rolling list of writer IDs turned over.
      const resumed = new DocumentSession(decodeNative(draft).doc);
      try {
        move(a, null);
        sync(resumed, a);
        assert.deepEqual(resumed.doc.paragraph("b1"), expected);
        assert.equal(resumed.script().paragraphs.at(-1)!.id, "b1");
      } finally { resumed.destroy(); resumed.doc.ydoc.destroy(); }
    } finally { busy.destroy(); busy.doc.ydoc.destroy(); close(); }
  }
});

test("Draft History saves a long edit record and recognizes an unchanged snapshot", async () => {
  const dir = await mkdtemp(join(tmpdir(), "screenplay-offline-history-"));
  const { a, b, close } = pair();
  try {
    const store = new HistoryStore(dir), documentId = crypto.randomUUID();
    for (let i = 0; i < 800; i++) {
      b.edit(() => b.doc.format("b1", 3, 6, { bold: i % 2 === 0 }));
    }
    cases.cut(b);
    const data = encodeNative(b.doc);
    assert.ok(new DataView(data.buffer, data.byteOffset).getUint32(8) > 65_536);
    const entry = await store.record({ documentId, label: "", named: false, data });
    const same = await store.record({ documentId, label: "", named: false, data: encodeNative(b.doc) });
    assert.equal(same.id, entry.id);
    const resumed = new DocumentSession(decodeNative(await store.read(documentId, entry.id)).doc);
    try {
      move(a, null);
      sync(resumed, a);
      assert.equal(plainText(a.doc.paragraph("b1").runs), "Jo the door.");
    } finally { resumed.destroy(); resumed.doc.ydoc.destroy(); }
    const oversized = encodeNative(b.doc, "x".repeat(65_537));
    await assert.rejects(store.record({ documentId, label: "", named: false, data: oversized }), /version header/);
  } finally { close(); await rm(dir, { recursive: true, force: true }); }
});

test("a draft's record restores its own cuts in order and does not apply to another revision", () => {
  const { b, storage, close } = pair();
  try {
    b.edit(() => { b.doc.deleteText("b1", 12, 2); b.doc.deleteText("b1", 2, 3); });
    const first = encodeNative(b.doc);
    const { header, doc } = decodeNative(first);
    assert.ok(header.localEdits);
    assert.deepEqual(doc.localCuts.clients, b.doc.localCuts.clients);
    doc.ydoc.destroy();
    b.edit(() => b.doc.insertText("b1", 0, "Look. "));
    const next = encodeNative(b.doc);
    const start = (bytes: Uint8Array) => 12 + new DataView(bytes.buffer, bytes.byteOffset).getUint32(8);
    const substituted = new Uint8Array([...first.subarray(0, start(first)), ...next.subarray(start(next))]);
    const changed = decodeNative(substituted).doc;
    assert.equal(changed.localCuts.clients.size, 0);
    assert.deepEqual(changed.paragraphs(), b.doc.paragraphs());
    changed.ydoc.destroy();
    storage.delete("screenplay.localWriters");
    const [name, key] = [...storage][0]!;
    assert.ok(!header.localEdits.includes(key));
    storage.set(name, "{");
    const damaged = decodeNative(first).doc;
    assert.equal(damaged.localCuts.clients.size, 0);
    damaged.ydoc.destroy();
  } finally { close(); }
});

test("concurrent first saves in two windows leave both drafts readable", () => {
  const { a, b, storage, close } = pair();
  try {
    cases.cut(a);
    const first = encodeNative(a.doc), firstProfile = new Map(storage);
    storage.clear();
    cases.replace(b);
    const second = encodeNative(b.doc);
    for (const [name, value] of firstProfile) storage.set(name, value);
    for (const [draft, writer] of [[first, a], [second, b]] as const) {
      const restored = decodeNative(draft).doc;
      assert.ok(restored.localCuts.clients.size);
      assert.deepEqual(restored.localCuts.clients, writer.doc.localCuts.clients);
      restored.ydoc.destroy();
    }
  } finally { close(); }
});

test("an invalid earlier move cannot retire the writer’s own Undo step", () => {
  const { a, close } = pair();
  try {
    move(a, null);
    const own = recordedMoves(a.doc)[0]!;
    assert.equal(a.undo.withdrawMoves([own, { ...own, mover: 30, at: -1 }]), false);
    a.undo.undo();
    assert.deepEqual(a.script().paragraphs, rows);
  } finally { close(); }
});

test("another Mac cannot inherit cuts from the saving profile", () => {
  const { a, b, storage, close } = pair();
  try {
    cases.replace(b);
    const bytes = encodeNative(b.doc);
    assert.doesNotMatch(JSON.stringify([...storage]), /Jo bolts the door|Jo closes the door/);
    move(a, null);
    storage.clear();
    for (const existingProfile of [false, true]) {
      if (existingProfile) encodeNative(a.doc);
      const other = new DocumentSession(decodeNative(bytes).doc);
      try {
        other.doc.applyUpdate(a.doc.encodeState(), "net");
        assert.equal(plainText(other.doc.paragraph("b1").runs), "Jo closes the door.");
      } finally { other.destroy(); other.doc.ydoc.destroy(); }
    }
  } finally { close(); }
});

test("moves of the same scene withdraw only the redundant copy and its own review entry after a restart", () => {
  for (const moves of [1, 9, 40]) for (const restart of [false, true]) {
    const { a, b, reopen, close } = pair();
    try {
      watchChanges(a, () => "Ann"); watchChanges(b, () => "Bea");
      setTracking(a, true); sync(a, b);
      a.undo.clear(); b.undo.clear();
      move(a, "a");
      for (let i = 0; i < moves; i++) move(b, i % 2 ? "c" : null);
      const writer = restart ? reopen(b) : b;
      if (restart) watchChanges(writer, () => "Bea");
      sync(writer, a);
      assert.deepEqual(sceneCopies(a.doc), []);
      assert.equal(a.script().paragraphs.length, rows.length);
      assert.equal(writer.undo.undoStack.length, 0);
      const pending = changes(writer.doc);
      assert.deepEqual(pending.map(change => change.author), ["Ann"]);
      decide(writer, pending, "reject"); sync(a, writer);
      assert.deepEqual(a.script().paragraphs, rows);
    } finally { close(); }
  }
});

test("a third writer's cut in the original stays cut when two simultaneous scene moves meet", () => {
  for (const order of ["abc", "acb", "bac", "bca", "cab", "cba"]) for (const restart of [false, true]) {
    const { a, b, reopen, close } = pair();
    try {
      const third = reopen(a);
      third.doc.ydoc.clientID = 30;
      cases.cut(third);
      move(a, null); move(b, "a");
      const writers = new Map([["a", a], ["b", b], ["c", restart ? reopen(third) : third]]);
      const settle = (expected: string) => {
        for (let i = 0; i < 3; i++) for (const to of order) for (const from of order) {
          if (to !== from) writers.get(to)!.doc.applyUpdate(writers.get(from)!.doc.encodeState(), "net");
        }
        for (const s of writers.values()) {
          assert.deepEqual(s.script(), a.script());
          assert.equal(s.script().paragraphs.length, rows.length);
          assert.deepEqual(sceneCopies(s.doc), []);
          assert.equal(plainText(s.doc.paragraph("b1").runs), expected);
        }
      };
      settle("Jo the door.");
      if (!restart) {
        third.undo.undo();
        settle("Jo closes the door.");
        third.undo.redo();
        settle("Jo the door.");
      }
      assert.deepEqual(reopen(b).script(), a.script());
    } finally { close(); }
  }
});

test("two independent cuts to moved copies keep their own Undo even if the text matches", () => {
  const { a, b, close } = pair();
  try {
    move(a, null); move(b, "a");
    cases.cut(a); cases.cut(b);
    sync(a, b);
    assert.equal(sceneCopies(a.doc)[0]?.identical, true);
    a.undo.undo(); sync(a, b);
    assert.equal(sceneCopies(a.doc)[0]?.identical, false);
    b.undo.undo(); sync(a, b);
    const [copies] = sceneCopies(a.doc);
    assert.equal(copies?.identical, true);
    assert.equal(plainText(copies!.original[1]!.runs), "Jo closes the door.");
  } finally { close(); }
});

test("an edit on either branch of the move keeps both scenes for comparison", () => {
  const { a, b, reopen, close } = pair();
  try {
    move(a, "a"); move(b, null); move(b, "c");
    cases.style(b);
    sync(a, reopen(b));
    const [copies] = sceneCopies(a.doc);
    assert.equal(copies?.identical, false);
    assert.deepEqual([copies?.original[1]?.type, copies?.copy[1]?.type].sort(), ["action", "dialogue"]);
  } finally { close(); }
});
