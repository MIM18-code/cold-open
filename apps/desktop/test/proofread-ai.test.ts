// "Check with AI" from the click to the list: what is sent where, what counts as read, and what the writer is told.
import assert from "node:assert/strict";
import { test } from "node:test";

import { ScreenplayDoc, type Paragraph } from "@screenplay/engine";

import type { App } from "../src/renderer/core/app.ts";
import { DocumentSession } from "../src/renderer/core/session.ts";
import { AI_CHANNELS, AI_SETTINGS } from "../src/shared/channels/ai.ts";
import { PROOFREAD } from "../src/shared/channels/proofread.ts";

interface Request { id: string; provider: string; ollamaEndpoint?: string; messages: { content: string }[] }
const requests: Request[] = [], listeners = new Map<string, Set<(event: unknown) => void>>();
let provider = "ollama", ready = true, running = true, started = 0, learned: string[] = [];
let grammar: (texts: string[]) => unknown = (texts) => texts.map(() => ({ issues: [], words: [] }));
let reply: (request: Request, n: number) => string | { code: string; message: string } = () => "";
(globalThis as { window?: unknown }).window = {
  desktop: {
    spelling: { isMisspelled: (word: string) => /^(teh|windwo|dont)$/i.test(word), suggestions: () => [], addToDictionary: (word: string) => learned.push(word) },
    on: (channel: string, listener: (event: unknown) => void) => {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel)!.add(listener);
      return () => listeners.get(channel)!.delete(listener);
    },
    invoke: async (channel: string, arg: unknown) => {
      if (channel === PROOFREAD.grammar) return grammar(arg as string[]);
      if (channel === AI_CHANNELS.status) return { providers: [{ provider, ready }], active: { provider, model: "", contextChars: 36_000 }, chatgpt: { signedIn: true } };
      if (channel === AI_CHANNELS.localSetup) return { installed: true, running, model: true };
      if (channel === AI_CHANNELS.startOllama) { started++; running = true; return undefined; }
      if (channel !== AI_CHANNELS.start) return undefined;
      const request = arg as Request, answer = reply(request, requests.push(request));
      setTimeout(() => {
        const event = typeof answer === "string" ? { id: request.id, type: "done", text: answer } : { id: request.id, type: "error", ...answer };
        for (const listener of [...listeners.get(AI_CHANNELS.event) ?? []]) listener(event);
      });
      return { id: request.id, provider, model: "test" };
    },
  },
};
const { ProofreadStore, onlySpells, coveredBySpelling } = await import("../src/renderer/features/proofread/store.ts");

function open(paragraphs: Paragraph[], settings: Record<string, unknown> = {}, readOnly = false) {
  requests.length = started = 0; grammar = (texts) => texts.map(() => ({ issues: [], words: [] })); provider = "ollama"; ready = running = true; learned = [];
  const doc = new ScreenplayDoc();
  doc.load({ titlePage: [], paragraphs });
  const session = new DocumentSession(doc);
  session.undo.clear();
  if (readOnly) Object.defineProperty(session, "readOnly", { value: true });
  const toasts: string[] = [];
  const app = { session, editor: null, settings, ui: {}, setting: (key: string, fallback: unknown) => settings[key] ?? fallback, toast: (text: string) => toasts.push(text), togglePanel: () => undefined, onSession: () => () => undefined, subscribe: () => () => undefined } as unknown as App;
  const store = new ProofreadStore(app);
  return { session, store, settings, toasts, stop: store.start(), text: (id: string) => session.doc.paragraph(id).runs.map((run) => run.text).join("") };
}
const line = (id: string, text: string, type: Paragraph["type"] = "action"): Paragraph => ({ id, type, runs: [{ text }] });
const numbered = (request: Request) => request.messages.at(-1)!.content.split("\n").filter((row) => /^\d+ /.test(row));
const ai = (store: InstanceType<typeof ProofreadStore>) => store.findings.filter((finding) => finding.kind === "ai");

test("lines the model leaves out are asked for again, and what it never reads is reported", async () => {
  const { store, stop } = open([line("a", "She walk home."), line("b", "He run off."), line("c", "They waits.")]);
  reply = (request, n) => n === 1 ? "1 She walks home." : numbered(request).slice(0, 1).join("\n").replace("run", "runs");
  await store.checkWithAi("script");
  assert.equal(requests.length, 2);
  assert.deepEqual(ai(store).map(({ paragraphId, replacement }) => [paragraphId, replacement]), [["a", "walks"], ["b", "runs"]]);
  assert.deepEqual(store.ai, { running: false, kept: 2, unchecked: 1 });
  stop();
});

test("an answer that can't be read keeps what an earlier check found", async () => {
  const { store, stop } = open([line("a", "She walk home.")]);
  reply = () => "1 She walks home.";
  await store.checkWithAi("script");
  reply = () => "I can't help with that.";
  await store.checkWithAi("script");
  assert.match(store.ai.error!, /could not be read/);
  assert.equal(ai(store).length, 1);
  stop();
});

test("a check stops when the Ollama address changes, and the rest goes nowhere", async () => {
  const { store, settings, stop } = open(Array.from({ length: 20 }, (_, i) => line(`p${i}`, `Glass number ${i} breaks.`)), { [AI_SETTINGS.ollamaEndpoint]: "http://127.0.0.1:11434" });
  reply = (request) => { settings[AI_SETTINGS.ollamaEndpoint] = "http://192.168.1.20:11434"; return numbered(request).join("\n"); };
  await store.checkWithAi("script");
  assert.deepEqual(requests.map(({ ollamaEndpoint }) => ollamaEndpoint), ["http://127.0.0.1:11434"]);
  assert.ok(store.ai.error);
  stop();
});

test("a model that stops can be started again, and the check goes on", async () => {
  const { store, stop } = open([line("a", "She walk home.")]);
  running = false;
  reply = () => running ? "1 She walks home." : { code: "unreachable", message: "no answer" };
  await store.checkWithAi("script");
  assert.deepEqual(store.ai, { running: false, stopped: true, error: "AI on this Mac stopped answering." });
  await store.restartAi();
  assert.equal(started, 1);
  assert.deepEqual(store.ai, { running: false, kept: 1 });
  stop();
});

test("a correction made for action goes when the line becomes dialogue, and one just typed counts", async () => {
  const { session, store, stop } = open([line("a", "Calm water.")]);
  session.edit(() => session.doc.rewriteText("a", "She walk home.", 0, 11));
  reply = () => "1 She walks home.";
  await store.checkWithAi("script");
  assert.equal(ai(store).length, 1);
  session.edit(() => session.doc.setType("a", "dialogue"));
  store.runNow();
  assert.equal(ai(store).length, 0);
  stop();
});

test("the count leaves out what the writer has ignored", async () => {
  const { store, stop } = open([line("a", "She walk home."), line("b", "He run off.")]);
  reply = () => "1 She walks home.\n2 He runs off.";
  await store.checkWithAi("script");
  store.ignore(ai(store)[0]!);
  await store.checkWithAi("script");
  assert.equal(store.ai.kept, 1);
  stop();
});

test("an ignored or learned spelling stays quiet in every check, and its grammar doesn't", () => {
  const finding = (rule: string, replacement: string) => ({ id: "x", paragraphId: "a", from: 0, to: 4, kind: "ai" as const, rule, message: "", replacement });
  const quiet = new Set(["dont"]);
  assert.equal(onlySpells(finding("ai.typo", "don't"), "dont", quiet), true);
  assert.equal(onlySpells(finding("grammar.apostrophe", "don't"), "dont", quiet), true);
  assert.equal(onlySpells(finding("ai.grammar", "doesn't"), "dont", quiet), false);
  assert.equal(onlySpells(finding("ai.typo", "don't"), "dont", new Set()), false);
});

test("a repeated word isn't listed again by AI", () => {
  const finding = (kind: "ai" | "repeat", from: number, to: number, replacement: string) => ({ id: kind, paragraphId: "a", from, to, kind, rule: kind, message: "", replacement });
  const paragraphs = new Map([["a", line("a", "Past the the bar.")]]);
  assert.equal(coveredBySpelling(finding("ai", 5, 12, "the"), [finding("repeat", 5, 12, "the")], paragraphs), true);
});

test("Learn in a read-only script leaves the Mac's dictionary alone", async () => {
  const { store, stop } = open([line("a", "The windwo.")], {}, true);
  await new Promise((resolve) => setTimeout(resolve, 40));
  store.learn(store.findings.find((finding) => finding.kind === "spelling")!);
  assert.deepEqual(learned, []);
  assert.equal(store.findings.length, 0);
  stop();
});

test("a failed retry keeps the corrections that did come back", async () => {
  const { store, stop } = open([line("a", "She walk home."), line("b", "He run home.")]);
  reply = (_request, n) => n === 1 ? "1 She walks home." : { code: "unreachable", message: "no answer" };
  await store.checkWithAi("script");
  assert.equal(store.ai.stopped, true);
  assert.deepEqual(ai(store).map(({ replacement }) => replacement), ["walks"]);
  stop();
});

test("an old correction goes when its word grows into another one", async () => {
  const { session, store, stop } = open([line("a", "He took form.")]);
  reply = () => "1 He took from.";
  await store.checkWithAi("script");
  assert.equal(ai(store).length, 1);
  session.edit(() => session.doc.insertText("a", 12, "al"));
  store.runNow();
  assert.equal(ai(store).length, 0);
  stop();
});

test("restarting never sends the script to a provider picked since", async () => {
  const { store, settings, stop } = open([line("a", "She walk home.")]);
  running = false;
  reply = () => ({ code: "unreachable", message: "no answer" });
  await store.checkWithAi("script");
  const restarting = store.restartAi();
  provider = settings[AI_SETTINGS.provider] = "openai";
  await restarting;
  assert.deepEqual(requests.map((request) => request.provider), ["ollama"]);
  assert.deepEqual(store.ai, { running: false });
  stop();
});

test("an ignored word stays quiet when AI doesn't say which copy it means", () => {
  const finding = { id: "x", paragraphId: "a", from: 2, to: 6, kind: "ai" as const, rule: "ai.grammar", message: "", proposed: "don't" };
  assert.equal(onlySpells(finding, "dont", new Set(["dont"])), true);
});

test("the count waits for grammar that finds the same mistake", async () => {
  const { store, stop } = open([line("a", "She walk home.")]);
  grammar = async (texts) => { await new Promise((resolve) => setTimeout(resolve, 30)); return texts.map(() => ({ issues: [{ from: 4, to: 8, fixes: ["walks"] }], words: [] })); };
  reply = () => "1 She walks home.";
  await store.checkWithAi("script");
  assert.deepEqual([store.ai.kept, ai(store).length, store.findings.length], [0, 0, 1]);
  stop();
});

test("the count follows a grammar reading that starts over", async () => {
  const { session, store, stop } = open([line("a", "She walk home."), line("b", "Calm water.")]);
  grammar = async (texts) => { await new Promise((resolve) => setTimeout(resolve, 30)); return texts.map((text) => ({ issues: text.startsWith("She") ? [{ from: 4, to: 8, fixes: ["walks"] }] : [], words: [] })); };
  reply = () => "1 She walks home.\n2 Calm water.";
  const checking = store.checkWithAi("script");
  await new Promise((resolve) => setTimeout(resolve, 15));
  session.edit(() => session.doc.insertText("b", 11, " Gulls."));
  store.runNow();
  await checking;
  assert.deepEqual([store.ai.kept, ai(store).length, store.findings.length], [0, 0, 1]);
  stop();
});

test("only an Ollama on this Mac can be restarted", async () => {
  for (const [name, endpoint, state] of [["ollama", "", { stopped: true, error: "AI on this Mac stopped answering." }], ["ollama", "http://192.168.1.20:11434", { error: "Ollama at 192.168.1.20 stopped answering." }],
    ["openai", "", { error: "gone" }]] as const) {
    const { store, stop } = open([line("a", "She walk home.")], { [AI_SETTINGS.ollamaEndpoint]: endpoint });
    provider = name;
    reply = () => ({ code: "not-configured", message: "gone" });
    await store.checkWithAi("script");
    assert.deepEqual(store.ai, { running: false, ...state });
    stop();
  }
});

test("grammar that couldn't be read is not a clean script", async () => {
  const { store, toasts, stop } = open([line("a", "Calm water.")]);
  grammar = () => "retry";
  await store.review();
  assert.equal(store.grammarMissing, true);
  assert.match(toasts[0]!, /Grammar couldn't be checked/);
  grammar = (texts) => texts.map(() => ({ issues: [], words: [] }));
  await store.review();
  assert.match(toasts[1]!, /No proofreading suggestions/);
  stop();
});
