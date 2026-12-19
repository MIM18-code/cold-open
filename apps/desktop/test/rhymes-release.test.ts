import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { plainText } from "@screenplay/engine";

import { checkRhymeData } from "../scripts/check-rhyme-data.mjs";
import { encodeRhymeData, parseCommonWords, rhymeDataCache, rhymeDataFile, rhymeSources, writeRhymeNotices } from "../scripts/rhyme-data.mjs";
// @ts-expect-error plain JavaScript release script
import { checkNotices } from "../../../scripts/verify-release.mjs";
import { insertAtCaret, selectionEnd } from "../src/renderer/features/rhymes/caret.ts";
import type { RhymeService } from "../src/renderer/features/rhymes/load.ts";
import type { RhymeResult } from "../src/renderer/features/rhymes/rhymes.ts";
import { RhymeStore } from "../src/renderer/features/rhymes/store.ts";
import type { App } from "../src/renderer/core/app.ts";

const temp = () => mkdtempSync(join(tmpdir(), "coldopen-rhymes-"));

test("release checks read rhymes.bin the way the panel does and refuse a damaged one", () => {
  const file = rhymeDataFile();
  assert.ok(checkRhymeData(file) > 120_000);
  const lines = gunzipSync(file).toString("utf8").split("\n");
  assert.throws(() => checkRhymeData(gzipSync(lines.slice(0, 5000).join("\n"))), /5000|4998 words/);
  assert.throws(() => checkRhymeData(gzipSync(lines.slice(0, 2).join("\n"))), /empty/);
  assert.throws(() => checkRhymeData(gzipSync("")), /damaged/);
  assert.throws(() => checkRhymeData(Buffer.from("not gzip")), /gzip/);
  // A whole file that has lost its rhymes for "light" is caught too.
  const dir = new URL("../data/rhymes/", import.meta.url);
  const cmudict = readFileSync(new URL("cmudict.dict", dir), "utf8").split("\n").filter((line) => !/^light(\(\d\))? /.test(line)).join("\n");
  const common = parseCommonWords(readFileSync(new URL("common-words.txt", dir), "utf8"));
  assert.throws(() => checkRhymeData(gzipSync(encodeRhymeData(cmudict, common))), /night.*light/);
  // Damaged rows: one unreadable row is tolerated, a phone the table doesn't have never is, and more than 0.1% of
  // rows that don't parse fails.
  const end = lines.length - 2; // the last word's row; the file ends with a newline
  const withRow = (at: number, change: (line: string) => string, list = lines) => list.map((line, i) => i === at ? change(line) : line);
  assert.ok(checkRhymeData(gzipSync(withRow(end, (line) => line.replace(/[:;]/, "")).join("\n"))) > 120_000);
  assert.throws(() => checkRhymeData(gzipSync(withRow(end, (line) => line.replace(/([:;])./, "$1~")).join("\n"))), /1 row with unknown phones/);
  let broken = lines;
  for (let at = 3; at < lines.length - 1; at += 500) broken = withRow(at, (line) => line.replace(/([:;])/, "$1 "), broken);
  assert.throws(() => checkRhymeData(gzipSync(broken.join("\n"))), /rows that don't parse/);
});

test("the dev server's copy of rhymes.bin follows edits to data/rhymes", () => {
  const dir = temp();
  try {
    writeFileSync(join(dir, "cmudict.dict"), "night N AY1 T\n");
    writeFileSync(join(dir, "common-words.txt"), "night\n");
    const data = rhymeDataCache(dir);
    const first = data();
    assert.equal(data(), first, "unchanged files are not rebuilt");
    writeFileSync(join(dir, "cmudict.dict"), "night N AY1 T\nlight L AY1 T\n");
    const later = new Date(Date.now() + 5000);
    utimesSync(join(dir, "cmudict.dict"), later, later);
    const second = data();
    assert.notEqual(second, first);
    assert.match(gunzipSync(second).toString("utf8"), /light/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("every packaged build gets the dictionary's notices, and the release check refuses missing or empty ones", () => {
  const tree = temp();
  try {
    for (const name of ["LICENSE", "COPYRIGHT", "THIRD_PARTY_NOTICES.md", "licenses/electron-LICENSE", "licenses/electron-LICENSES.chromium.html"]) {
      mkdirSync(join(tree, name, ".."), { recursive: true });
      writeFileSync(join(tree, name), "notice\n");
    }
    const packages: { name: string; files: string[] }[] = ["react", "react-dom", "prosemirror-view", "yjs", "@screenplay/engine", "fluidaudio", "mlx-swift"].map((name) => {
      mkdirSync(join(tree, "licenses", name), { recursive: true });
      writeFileSync(join(tree, "licenses", name, "LICENSE"), "MIT\n");
      return { name, files: [`${name}/LICENSE`] };
    });
    const data = writeRhymeNotices(join(tree, "licenses"));
    assert.deepEqual(data.map((entry) => entry.name), rhymeSources().map((source) => source.name));
    assert.match(readFileSync(join(tree, "licenses", data[0]!.files[0]!), "utf8"), /Carnegie Mellon University/);
    const write = (list: { name: string; files: string[] }[]) => writeFileSync(join(tree, "licenses/components.json"), JSON.stringify({ packages: list }));
    write([...packages, ...data]);
    checkNotices(tree);
    write([...packages, ...data.map((entry) => entry.name === "cmudict" ? { ...entry, files: [] } : entry)]);
    assert.throws(() => checkNotices(tree), /No license files listed for cmudict/);
    write([...packages, ...data]);
    const scowl = join(tree, "licenses", data[1]!.files[0]!), scowlText = readFileSync(scowl, "utf8");
    writeFileSync(scowl, "  \n");
    assert.throws(() => checkNotices(tree), /Empty license file scowl/);
    // A notice that isn't the source's license text (a stub, or the wrong file) fails too.
    writeFileSync(scowl, "MIT License\n");
    assert.throws(() => checkNotices(tree), /The scowl notice is not its license text/);
    writeFileSync(scowl, scowlText);
    checkNotices(tree);
    writeFileSync(join(tree, "LICENSE"), "");
    assert.throws(() => checkNotices(tree), /Empty license file .*LICENSE/);
  } finally { rmSync(tree, { recursive: true, force: true }); }
});

test("inserting a rhyme goes after the selection's end, whichever way it was dragged", () => {
  const ids = ["a", "b", "c"];
  const at = (paragraphId: string, offset: number) => ({ paragraphId, offset });
  assert.deepEqual(selectionEnd(ids, at("b", 5), at("a", 2)), at("b", 5), "dragged upward across paragraphs");
  assert.deepEqual(selectionEnd(ids, at("a", 2), at("b", 5)), at("b", 5));
  assert.deepEqual(selectionEnd(ids, at("c", 0), at("c", 7)), at("c", 7));
  assert.deepEqual(selectionEnd(ids, at("c", 7), at("c", 0)), at("c", 7), "dragged leftward in one paragraph");

  const paragraphs = [{ id: "a", runs: [{ text: "Under the summer" }] }, { id: "b", runs: [{ text: "night" }] }];
  const edits: string[] = [];
  let selection = { anchor: at("b", 5), head: at("a", 6) };
  const fake = {
    session: { script: () => ({ paragraphs }) },
    editor: {
      getSelection: () => selection,
      replaceText: (id: string, from: number, to: number, text: string) => {
        const paragraph = paragraphs.find((p) => p.id === id)!;
        const old = plainText(paragraph.runs);
        paragraph.runs = [{ text: old.slice(0, from) + text + old.slice(to) }];
        edits.push(`${id}:${from}-${to}:${text}`);
      },
      setSelection: (anchor: { paragraphId: string; offset: number }) => { selection = { anchor, head: anchor }; },
      focus: () => {},
    },
  } as unknown as App;
  insertAtCaret(fake, "light");
  assert.deepEqual(edits, ["b:5-5: light"]);
  assert.deepEqual(selection.head, at("b", 11));
});

/** A stand-in for the worker: lookups wait until the test answers them. */
function fakeService() {
  const waiting: { query: string; resolve: (result: RhymeResult) => void; reject: (error: Error) => void }[] = [];
  let failure: ((error: Error) => void) | null = null;
  let loads = 0;
  const service: RhymeService = {
    load: async () => { loads++; },
    lookUp: (query) => new Promise((resolve, reject) => { waiting.push({ query, resolve, reject }); }),
    onFailure: (listener) => { failure = listener; },
  };
  const answer = (query: string): RhymeResult => ({ kind: "unknown", word: query });
  return { service, waiting, answer, loads: () => loads, die: (message: string) => failure!(new Error(message)) };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("an answer counts only for the search still asked for, and the old one is not current meanwhile", async () => {
  const fake = fakeService();
  const store = new RhymeStore(fake.service);
  store.load();
  await settle();
  assert.equal(store.ready, true);
  store.setQuery("night");
  store.search("night", false);
  fake.waiting[0]!.resolve(fake.answer("night"));
  await settle();
  assert.deepEqual(store.answerFor("night", false), fake.answer("night"));
  // The query changes: nothing is current until its own answer arrives, and a late answer to "nigh" is dropped.
  store.setQuery("nigh");
  store.search("nigh", false);
  store.setQuery("nights");
  store.search("nights", false);
  assert.equal(store.answerFor("nights", false), null);
  assert.equal(store.answerFor("night", true), null, "the rare-word setting is part of the search");
  fake.waiting[1]!.resolve(fake.answer("nigh"));
  await settle();
  assert.equal(store.answerFor("nigh", false), null);
  assert.equal(store.answerFor("nights", false), null);
  fake.waiting[2]!.resolve(fake.answer("nights"));
  await settle();
  assert.deepEqual(store.answerFor("nights", false), fake.answer("nights"));
});

test("a worker that dies between lookups puts the panel in its error state, and loading again starts over", async () => {
  const fake = fakeService();
  const store = new RhymeStore(fake.service);
  store.load();
  await settle();
  store.search("night", false);
  fake.waiting[0]!.resolve(fake.answer("night"));
  await settle();
  fake.die("Out of memory");
  assert.equal(store.ready, false);
  assert.equal(store.error, "Out of memory");
  assert.equal(store.answerFor("night", false), null);
  store.load();
  await settle();
  assert.equal(fake.loads(), 2);
  assert.equal(store.ready, true);
  assert.equal(store.error, "");
  store.search("night", false);
  assert.equal(fake.waiting.length, 2, "the search runs again on the new worker");
});
