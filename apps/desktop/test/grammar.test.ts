// Live grammar: the helper process, when its marks show, and the menus a right-click opens.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { ScreenplayDoc, type GrammarReading, type Paragraph } from "@screenplay/engine";

import type { App } from "../src/renderer/core/app.ts";
import { DocumentSession } from "../src/renderer/core/session.ts";
import { type MarkMenuItem, PROOFREAD } from "../src/shared/channels/proofread.ts";

registerHooks({
  resolve: (specifier, context, next) => specifier === "electron"
    ? { url: "data:text/javascript,export const app={isPackaged:false};export const Menu={};export const BrowserWindow={};export const ipcMain={};", shortCircuit: true }
    : next(specifier, context),
});

const READINGS: Record<string, GrammarReading> = {
  "Their not going.": { issues: [{ from: 0, to: 5, fixes: ["They're"] }], words: [] },
  "Its late. She waits": { issues: [{ from: 0, to: 3, fixes: ["It's"] }], words: [] },
  "Their late. Its over.": { issues: [{ from: 0, to: 5, fixes: ["They're"] }, { from: 12, to: 15, fixes: ["It's"] }], words: [] },
  "They're late. Its over.": { issues: [{ from: 14, to: 17, fixes: ["It's"] }], words: [] },
  "She walk.": { issues: [{ from: 4, to: 8, fixes: ["walks"] }], words: [] },
  "Later, she walk.": { issues: [{ from: 11, to: 15, fixes: ["walks"] }], words: [] },
  "Its teh end": { issues: [{ from: 0, to: 3, fixes: ["It's"] }, { from: 4, to: 7, fixes: ["the"] }], words: [] },
};
const asked: string[][] = [];
let helper = true, failures = 0, choose: (items: MarkMenuItem[]) => string | null = () => null;
(globalThis as { window?: unknown }).window = {
  desktop: {
    spelling: { isMisspelled: (word: string) => /^(teh|enigne)$/i.test(word), suggestions: (word: string) => (word === "Enigne" ? ["ensign", "engine"] : /enigne/i.test(word) ? ["engine", "ensign"] : ["the"]), addToDictionary: () => undefined },
    on: () => () => undefined,
    invoke: async (channel: string, arg: unknown) => {
      if (channel === PROOFREAD.menu) return choose(arg as MarkMenuItem[]);
      if (channel !== PROOFREAD.grammar) return undefined;
      asked.push(arg as string[]);
      if (failures > 0) { failures--; return "retry"; }
      return helper ? (arg as string[]).map((text) => READINGS[text] ?? { issues: [], words: [] }) : null;
    },
  },
};
const { IGNORED_WORDS_KEY, LEARNED_KEY, ProofreadStore } = await import("../src/renderer/features/proofread/store.ts");
const { GrammarHelper, grammarHelperPath } = await import("../src/main/services/spelling.ts");
const { textMenu } = await import("../src/main/context-menu.ts");

function open(paragraphs: Paragraph[], over: Record<string, unknown> = {}) {
  asked.length = 0;
  const doc = new ScreenplayDoc();
  doc.load({ titlePage: [], paragraphs });
  const session = new DocumentSession(doc);
  session.undo.clear();
  const app = { session, editor: null, settings: {}, ui: {}, setting: (_key: string, fallback: unknown) => fallback, toast: () => undefined, togglePanel: () => undefined, onSession: () => () => undefined, subscribe: () => () => undefined, ...over } as unknown as App;
  const store = new ProofreadStore(app);
  return { session, store, stop: store.start(), text: (id: string) => session.doc.paragraph(id).runs.map((run) => run.text).join("") };
}
const line = (id: string, text: string, type: Paragraph["type"] = "action"): Paragraph => ({ id, type, runs: [{ text }] });
const settle = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));
const shown = (store: InstanceType<typeof ProofreadStore>) => store.findings.map(({ kind, replacement }) => `${kind}:${replacement}`);

test("grammar marks appear with no AI set up, and only an edited line is read again", async () => {
  const { session, store, stop } = open([line("a", "Their not going."), line("b", "She waits."), line("h", "INT. BAR - DAY", "sceneHeading")]);
  await settle();
  assert.deepEqual(shown(store), ["grammar:They're"]);
  assert.deepEqual(asked.flat(), ["Their not going.", "She waits."]);
  session.edit(() => session.doc.insertText("b", 10, " Nothing."));
  await settle(620);
  assert.deepEqual(asked.flat().slice(2), ["She waits. Nothing."]);
  store.accept(store.findings[0]!);
  assert.equal(session.doc.paragraph("a").runs[0]!.text, "They're not going.");
  stop();
});

test("after one fix, the other marks in the line stay put and the line is read again", async () => {
  const { store, stop, text } = open([line("a", "Their late. Its over.")]);
  await settle();
  const second = store.findings[1]!.id;
  store.accept(store.findings[0]!);
  assert.deepEqual(store.findings.map(({ id, from, to }) => [id, from, to]), [[second, 14, 17]]);
  await settle();
  assert.deepEqual(asked.flat(), ["Their late. Its over.", "They're late. Its over."]);
  assert.deepEqual(store.findings.map(({ id, from, to }) => [id, from, to]), [[second, 14, 17]]);
  store.accept(store.findings[0]!);
  assert.equal(text("a"), "They're late. It's over.");
  stop();
});

test("a sentence still being typed waits; the one before it doesn't", async () => {
  const editor = { hasFocus: () => true, currentParagraphId: () => "a", onSelectionChange: () => () => undefined, setDecorations: () => undefined };
  const { session, store, stop } = open([line("a", "Its late. She wait")], { editor });
  await settle();
  session.edit(() => session.doc.insertText("a", 18, "s"));
  await settle(620);
  assert.deepEqual(shown(store), ["grammar:It's"]);
  session.edit(() => session.doc.deleteText("a", 9, 10));
  session.edit(() => session.doc.deleteText("a", 3, 6));
  stop();
});

test("a spelling mark wins over a grammar mark on the same word, and the setting turns grammar off", async () => {
  const both = open([line("a", "Its teh end")]);
  await settle();
  assert.deepEqual(shown(both.store), ["grammar:It's", "spelling:the"]);
  both.stop();
  const off = open([line("a", "Their not going.")], { setting: (key: string, fallback: unknown) => (/grammar/.test(key) ? false : fallback) });
  await settle();
  assert.deepEqual(shown(off.store), []);
  assert.equal(asked.length, 0);
  off.stop();
});

test("without the helper the other checks still run, and it isn't asked again", async () => {
  helper = false;
  const { session, store, stop } = open([line("a", "Teh door.")]);
  await settle();
  session.edit(() => session.doc.insertText("a", 9, " Open."));
  await settle(620);
  assert.deepEqual(shown(store), ["spelling:The"]);
  assert.equal(asked.length, 1);
  helper = true;
  stop();
});

test("a fix chosen after a co-writer changed the line is checked against the new words first", async () => {
  const { session, store, stop, text } = open([line("a", "She walk."), line("b", "She walk.")]);
  await settle();
  const menu = (id: string) => (store as unknown as { openMenu(id: string): Promise<void> }).openMenu(id);
  choose = () => { session.edit(() => session.doc.rewriteText("a", "They", 0, 3)); return "fix:0"; };
  await menu(store.findings[0]!.id);
  await settle();
  assert.equal(text("a"), "They walk.");
  choose = () => { session.edit(() => session.doc.rewriteText("b", "Later, she", 0, 3)); return "fix:0"; };
  await menu(store.findings.find((finding) => finding.paragraphId === "b")!.id);
  await settle();
  assert.equal(text("b"), "Later, she walks.");
  stop();
});

test("a menu left open while one of two identical slips is deleted does nothing to the other", async () => {
  const { session, store, stop, text } = open([line("a", "The enigne stalls. The enigne stalls."), line("b", "The enigne stalls. The enigne rattles.")]);
  await settle();
  choose = () => { session.edit(() => session.doc.deleteText("a", 0, 19)); return "fix:0"; };
  await (store as unknown as { openMenu(id: string): Promise<void> }).openMenu(store.findings[0]!.id);
  assert.equal(text("a"), "The enigne stalls.");
  choose = () => { session.edit(() => { session.doc.deleteText("b", 0, 19); session.doc.insertText("b", 19, " The enigne overheats."); }); return "fix:0"; };
  await (store as unknown as { openMenu(id: string): Promise<void> }).openMenu(store.findings.find((finding) => finding.paragraphId === "b")!.id);
  assert.equal(text("b"), "The enigne rattles. The enigne overheats.");
  stop();
});

test("an AI fix is withdrawn when a line break is added inside it, or the next word is fixed", async () => {
  const { session, store, stop, text } = open([line("a", "He waits in side."), line("b", "This dogs run home.")]);
  await settle();
  const state = store as unknown as { aiFindings: unknown[]; aiQuotes: Map<string, string>; aiLines: Map<string, string>; refresh(): void };
  const add = (id: string, paragraphId: string, from: number, quote: string, replacement: string, rule = "ai.grammar") => {
    state.aiFindings.push({ id, paragraphId, from, to: from + quote.length, kind: "ai", rule, message: "x", replacement });
    state.aiQuotes.set(id, quote); state.aiLines.set(id, text(paragraphId));
  };
  add("side", "a", 9, "in side", "inside", "ai.typo");
  add("this", "b", 0, "This", "These"); add("dogs", "b", 5, "dogs", "dog"); add("home", "b", 14, "home", "homeward");
  state.refresh();
  session.edit(() => session.doc.rewriteText("a", "\n", 11, 12));
  store.accept(store.findings.find(({ id }) => id === "this")!);
  assert.equal(text("b"), "These dogs run home.");
  assert.deepEqual(store.findings.map(({ id, from }) => [id, from]), [["home", 15]]);
  stop();
});

test("one failed answer is asked again, and grammar still works", async () => {
  failures = 1;
  const { store, stop } = open([line("a", "Their not going.")]);
  await settle();
  assert.deepEqual(shown(store), ["grammar:They're"]);
  stop();
});

test("Change All fixes every copy of a misspelling in one undo step, keeping each one's capitals", async () => {
  const { session, store, stop, text } = open([line("a", "The enigne stalls. Enigne dead."), line("b", "An enigne.")]);
  await settle();
  store.acceptAll(store.findings[0]!);
  assert.deepEqual([text("a"), text("b")], ["The engine stalls. Engine dead.", "An engine."]);
  session.undo.undo();
  assert.deepEqual([text("a"), text("b")], ["The enigne stalls. Enigne dead.", "An enigne."]);
  stop();
});

test("Ignore All quiets a word in this script without teaching it to the Mac, and Restore brings it back", async () => {
  const { session, store, stop } = open([line("a", "The enigne stalls."), line("b", "An enigne.")]);
  await settle();
  store.ignoreWord(store.findings[0]!);
  assert.deepEqual(shown(store), []);
  assert.deepEqual([session.doc.meta.get(IGNORED_WORDS_KEY), session.doc.meta.get(LEARNED_KEY)], [["enigne"], undefined]);
  store.restoreIgnored();
  assert.equal(store.findings.length, 2);
  store.ignoreWord(store.findings[0]!);
  assert.equal(store.ignoredCount, 1);
  stop();

  const locked = open([line("a", "The enigne stalls.")]);
  locked.session.readOnly = true;
  await settle();
  locked.store.ignoreWord(locked.store.findings[0]!);
  assert.deepEqual([locked.store.findings.length, locked.store.ignoredCount], [0, 1]);
  locked.store.restoreIgnored();
  assert.equal(locked.store.findings.length, 1);
  locked.stop();
});

test("a right-click on a mark offers the corrections first and does what is chosen", async () => {
  const { store, stop, text } = open([line("a", "The enigne stalls."), line("b", "An enigne.")]);
  await settle();
  const menu = (id: string) => (store as unknown as { openMenu(id: string): Promise<void> }).openMenu(id);
  let labels: (string | null)[] = [];
  choose = (items) => { labels = items.map((item) => item?.label ?? null); return "fix:1"; };
  await menu(store.findings[0]!.id);
  assert.deepEqual(labels, ["engine", "ensign", null, "Change All 2 to “engine”", "Ignore", "Ignore All", "Learn Spelling", null, "Show in Proofread"]);
  assert.equal(text("a"), "The ensign stalls.");
  choose = () => "ignore";
  await menu(store.findings[0]!.id);
  assert.deepEqual(shown(store), []);
  stop();
});

test("a right-click in any other text box corrects the word; the script's own text has its own menu", () => {
  const calls: string[] = [];
  const contents = { cut() {}, copy() {}, paste() {}, selectAll() {}, replaceMisspelling: (word: string) => calls.push(word), showDefinitionForSelection: () => calls.push("look up"), session: { addWordToSpellCheckerDictionary: (word: string) => (calls.push(`learn ${word}`), true) } };
  const flags = { canCut: true, canCopy: true, canPaste: true, canSelectAll: true } as Electron.EditFlags;
  const at = (over: object) => textMenu(contents, { isEditable: true, selectionText: "enigne", editFlags: flags, misspelledWord: "enigne", dictionarySuggestions: ["engine"], formControlType: "text-area", ...over } as Parameters<typeof textMenu>[1]);
  const labels = (items: ReturnType<typeof at>) => items.map((item) => item.label ?? "-");
  assert.deepEqual(labels(at({})), ["engine", "-", "Learn Spelling", "-", "Look Up “enigne”", "-", "Cut", "Copy", "Paste", "-", "Select All"]);
  for (const label of ["engine", "Learn Spelling", "Look Up “enigne”"]) (at({}).find((item) => item.label === label)!.click as () => void)();
  assert.deepEqual(calls, ["engine", "learn enigne", "look up"]);
  assert.equal(labels(at({ dictionarySuggestions: [] }))[0], "No suggestions");
  assert.deepEqual(labels(at({ formControlType: "none" })), ["Look Up “enigne”", "-", "Cut", "Copy", "Paste", "-", "Select All"]);
  assert.deepEqual(labels(at({ isEditable: false, selectionText: " " })), []);
});

const script = (body: string) => { const path = join(mkdtempSync(join(tmpdir(), "grammar-")), "helper"); writeFileSync(path, `#!/bin/sh\n${body}\n`); chmodSync(path, 0o755); return path; };
test("a helper that crashes, hangs or answers nonsense is tried again, and left alone after three failures", async () => {
  const log = join(mkdtempSync(join(tmpdir(), "grammar-")), "starts");
  const crash = new GrammarHelper(script(`echo start >> "${log}"; read line; exit 1`)), replies: unknown[] = [];
  for (let i = 0; i < 5; i++) replies.push(await crash.check(["x"]));
  assert.deepEqual(replies, ["retry", "retry", null, null, null]);
  assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 3);
  const odd = new GrammarHelper(script(`read line; echo '{"id":1,"results":[{}]}'; exec sleep 30`));
  assert.equal(await odd.check(["x"]), "retry");
  const hang = new GrammarHelper(script("exec sleep 30"), 50), started = Date.now();
  assert.equal(await hang.check(["x"]), "retry");
  assert.ok(Date.now() - started < 5000);
  assert.equal(await new GrammarHelper("/nowhere/grammar-helper").check(["x"]), "retry");
  assert.equal(grammarHelperPath(true, "/nowhere", "/nowhere"), null);
});

const built = join(import.meta.dirname, "../../../native/grammar-helper/build/grammar-helper");
test("the Mac's checker reads a batch in order, with JavaScript offsets", { skip: !existsSync(built) && "native/grammar-helper is not built" }, async () => {
  const real = new GrammarHelper(built);
  try {
    const reply = await real.check(["🎬 Their not going.", "", "El perro come en la casa y no quiere salir."]);
    assert.ok(Array.isArray(reply));
    assert.deepEqual(reply[0]!.issues[0], { from: 3, to: 8, fixes: ["They're"] });
    assert.ok(reply[0]!.words.length > 3);
    assert.deepEqual(reply.slice(1), [{ issues: [], words: [] }, { issues: [], words: [] }]);
  } finally { real.close(); }
});
