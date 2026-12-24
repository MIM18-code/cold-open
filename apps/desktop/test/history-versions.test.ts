// Which versions Draft History keeps when it is full, what an export records, and what a new draft carries over.
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ScreenplayDoc } from "@screenplay/engine";

import { HistoryStore } from "../src/main/history/store.ts";
import { decodeNative, encodeNative } from "../src/renderer/core/fileformat.ts";
import { HISTORY_ID_KEY } from "../src/renderer/core/session.ts";
import { createRecord, putRecord, records } from "../src/renderer/features/rewrite/records.ts";
import { AUTOMATIC_LABEL, HISTORY_LIMITS, type HistoryEntry } from "../src/shared/channels/history.ts";

Object.assign(globalThis, { window: { desktop: { invoke: async () => undefined, on: () => () => undefined } } });
const { draftName, newDraftFile, versionTitle } = await import("../src/renderer/features/history/versions.ts");

const draft = () => ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
  { id: "h", sceneId: "s", type: "sceneHeading", runs: [{ text: "INT. DEPOT - NIGHT" }] },
  { id: "a", type: "action", runs: [{ text: "The last bus idles." }] },
] });

async function withStore(run: (store: HistoryStore, record: (over?: { label?: string; named?: boolean; exported?: string }) => Promise<HistoryEntry>, doc: ScreenplayDoc, key: string, folder: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "screenplay-history-")), key = crypto.randomUUID(), store = new HistoryStore(root), doc = draft();
  try {
    await run(store, (over = {}) => store.record({ documentId: key, label: "", named: false, data: encodeNative(doc, "Night Bus"), ...over }), doc, key, join(root, key));
  } finally { doc.ydoc.destroy(); await rm(root, { recursive: true, force: true }); }
}

test("an export of a version already kept is noted on it, without a second copy", async () => {
  await withStore(async (store, record, _doc, key, folder) => {
    const named = await record({ label: "For the producer", named: true });
    for (let i = 1; i <= 7; i++) assert.equal((await record({ exported: `Draft ${i}.pdf` })).id, named.id);
    const [entry, ...rest] = await store.list(key);
    assert.equal(rest.length, 0);
    assert.deepEqual(entry!.exports!.map((e) => e.name), ["Draft 7.pdf", "Draft 6.pdf", "Draft 5.pdf", "Draft 4.pdf", "Draft 3.pdf"]);
    assert.equal((await readdir(folder)).filter((f) => f.endsWith(".screenplay")).length, 1);
    assert.equal(versionTitle(entry!), "For the producer");
  });
});

test("an export of a changed draft keeps that draft, with a plain file name", async () => {
  await withStore(async (store, record, doc, key) => {
    await record();
    doc.insertText("a", 0, "Rain. ");
    await record({ exported: `Night\u0000 Bus${"x".repeat(200)}.pdf` });
    const entries = await store.list(key);
    assert.equal(entries.length, 2);
    assert.equal(entries[0]!.label, AUTOMATIC_LABEL);
    assert.equal(entries[0]!.exports![0]!.name.length, 120);
    assert.match(versionTitle(entries[0]!), /^Exported Night Busx/);
    assert.equal(versionTitle(entries[1]!), "Automatic");
  });
});

test("when history is full, the last exported versions outlast automatic ones and nothing passes the limit", async () => {
  await withStore(async (store, record, doc, key, folder) => {
    const change = () => doc.insertText("a", 0, "x");
    const sent: string[] = [];
    for (let i = 0; i < HISTORY_LIMITS.exported + 3; i++) { change(); sent.push((await record({ exported: `${i}.pdf` })).id); }
    for (let i = 0; i < HISTORY_LIMITS.entries; i++) { change(); await record(); }
    const ids = (await store.list(key)).map((e) => e.id);
    assert.equal(ids.length, HISTORY_LIMITS.entries);
    assert.deepEqual(sent.map((id) => ids.includes(id)), [false, false, false, ...Array(HISTORY_LIMITS.exported).fill(true)]);
    assert.equal((await readdir(folder)).filter((f) => f.endsWith(".screenplay")).length, HISTORY_LIMITS.entries);
  });
});

test("a new draft keeps what the version holds and leaves its history behind", () => {
  const doc = draft();
  doc.meta.set(HISTORY_ID_KEY, crypto.randomUUID());
  putRecord(doc, createRecord("note", "", "Ask about the depot"));
  const { header, doc: copy } = decodeNative(newDraftFile(encodeNative(doc, "Night Bus", crypto.randomUUID()), "Night Bus (First pass)"));
  assert.equal(header.title, "Night Bus (First pass)");
  assert.ok(!header.historyId);
  assert.equal(copy.meta.get(HISTORY_ID_KEY), undefined);
  assert.equal(records(copy).length, 1);
  assert.deepEqual(copy.toScript(), doc.toScript());
  doc.ydoc.destroy(); copy.ydoc.destroy();
});

test("a new draft is named after the version, safely for a file name", () => {
  const entry = { id: "1", at: "2026-12-20T12:00:00", bytes: 1, hash: "", named: true, label: "Act 2/3: colder" };
  assert.equal(draftName("Night Bus", entry), "Night Bus (Act 2-3- colder)");
  assert.equal(draftName("Night Bus", { ...entry, named: false, label: AUTOMATIC_LABEL }).includes("20"), true);
});
