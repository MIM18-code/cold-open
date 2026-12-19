// Format Draft and Auto-format check the formatter before they run: nothing set up opens AI setup, something broken
// says what and where to fix it, and the writer's action continues only after setup leaves a working formatter.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { ScreenplayDoc, plainText } from "@screenplay/engine";

import { AI_SETTINGS, PROVIDERS, type AiStatus, type ProviderId } from "../src/shared/channels/ai.ts";
import { DICTATION, EMPTY_CONTEXT, SETTING_KEYS, type FormatterReadiness, type TakeResult } from "../src/shared/channels/dictation.ts";
import type { DesktopBridge } from "../src/shared/api.ts";
import type { FormatRunner } from "../src/main/dictation/ai-formatter.ts";
import { readConfig } from "../src/main/dictation/config.ts";
import { classifyFormatter, SETUP_MESSAGE, type FormatterFacts } from "../src/main/dictation/readiness.ts";
import { DictationRuntime } from "../src/main/dictation/runtime.ts";
import type { EditorBridge } from "../src/renderer/core/editor-bridge.ts";
import { DocumentSession } from "../src/renderer/core/session.ts";
import { DraftFormatController } from "../src/renderer/features/format-draft/controller.ts";
import { FormatterGate, type FormatterProblem } from "../src/renderer/features/format-draft/gate.ts";

const lookup = { repoRoot: "/repo", exists: () => false };
const local = readConfig({}, lookup);
const facts = (over: Partial<FormatterFacts> = {}): FormatterFacts => ({
  config: local, aiProvider: "ollama", server: { ok: false, reachable: false, models: [] }, ollamaKnown: false, ...over,
});

test("nothing set up: no cloud provider, no Ollama, the default formatter", () => {
  assert.deepEqual(classifyFormatter(facts()), { state: "setup", message: SETUP_MESSAGE });
  // Ollama runs but has no models at all: the setup sheet downloads one.
  assert.equal(classifyFormatter(facts({ server: { ok: false, reachable: true, models: [] } })).state, "setup");
  // Format with "only this Mac" and nothing on this Mac is still a first-time setup.
  assert.equal(classifyFormatter(facts({ config: { ...local, formatWith: "local" } })).state, "setup");
});

test("ready: a ready cloud provider, or the formatting model on this Mac", () => {
  assert.deepEqual(classifyFormatter(facts({ aiProvider: "chatgpt", cloud: { ready: true } })), { state: "ready" });
  assert.deepEqual(classifyFormatter(facts({ server: { ok: true, reachable: true, models: ["qwen3.5:4b"] } })), { state: "ready" });
  // A signed-out cloud provider falls back to a working model on this Mac, as chooseFormatter does.
  assert.deepEqual(classifyFormatter(facts({ aiProvider: "chatgpt", cloud: { ready: false }, server: { ok: true, reachable: true, models: ["qwen3.5:4b"] } })), { state: "ready" });
});

test("broken: each cause gets its own message and fix", () => {
  const signedOut = classifyFormatter(facts({ aiProvider: "chatgpt", cloud: { ready: false, note: "Sign in with ChatGPT again." } }));
  assert.equal(signedOut.state, "broken");
  assert.equal((signedOut as FormatterProblem).fix, "ai-settings");
  assert.match((signedOut as FormatterProblem).message, /^Formatting uses ChatGPT, which isn't ready\. Sign in with ChatGPT again\./);
  const generic = classifyFormatter(facts({ aiProvider: "chatgpt", cloud: { ready: false, note: "Continue with ChatGPT to connect an eligible plan." } })) as FormatterProblem;
  assert.equal(generic.message, "Formatting uses ChatGPT, which isn't ready. ChatGPT is signed out. Fix it in Settings > AI, or set up AI on this Mac.");
  const noKey = classifyFormatter(facts({ aiProvider: "anthropic", cloud: { ready: false, note: "Add an API key." } })) as FormatterProblem;
  assert.match(noKey.message, /Claude, which isn't ready\. Add an API key\./);

  const stopped = classifyFormatter(facts({ ollamaKnown: true })) as FormatterProblem;
  assert.equal(stopped.fix, "ai-setup");
  assert.match(stopped.message, /^Ollama isn't running/);

  const missing = classifyFormatter(facts({ server: { ok: false, reachable: true, models: ["llama3.1:8b"] } })) as FormatterProblem;
  assert.equal(missing.fix, "formatting-models");
  assert.match(missing.message, /formatting model \(qwen3\.5:4b\) isn't on this Mac/);

  const pinned = readConfig({ [SETTING_KEYS.model]: "inklot-format:sha-0123456789abcdef01234567" }, lookup);
  assert.equal((classifyFormatter(facts({ config: pinned, server: { ok: false, reachable: true, models: ["qwen3.5:4b"] } })) as FormatterProblem).fix, "formatting-models");
  // A pinned model with Ollama stopped is the same stopped Ollama, not a first-time setup.
  assert.equal((classifyFormatter(facts({ config: pinned })) as FormatterProblem).fix, "ai-setup");

  const custom = readConfig({ [SETTING_KEYS.endpoint]: "http://127.0.0.1:1234", [SETTING_KEYS.provider]: "compatible" }, lookup);
  const down = classifyFormatter(facts({ config: custom })) as FormatterProblem;
  assert.equal(down.fix, "dictation-settings");
  assert.match(down.message, /Could not reach the model server at http:\/\/127\.0\.0\.1:1234/);

  const localOnly = classifyFormatter(facts({ config: { ...local, formatWith: "local" }, aiProvider: "chatgpt", cloud: { ready: true } })) as FormatterProblem;
  assert.equal(localOnly.fix, "dictation-settings");
  assert.match(localOnly.message, /only a model on this Mac/);
});

// The runtime gathers the facts: the AI runner's status, the local server's model list, whether Ollama is installed.
function runner(provider: ProviderId, ready: boolean, note?: string): FormatRunner {
  return {
    provider: () => provider,
    status: async (): Promise<AiStatus> => ({
      encryption: true, chatgpt: { available: true, signedIn: ready, pending: false }, active: { provider, model: "", contextChars: 0 },
      providers: PROVIDERS.map((p) => ({ provider: p, ready: p === provider && ready, ...(p === provider && note ? { note } : {}) })),
    }),
    start: async () => { throw new Error("no text is sent"); },
    cancel: () => undefined,
  };
}
let tags: string[] | null = null;
const realFetch = globalThis.fetch;
beforeEach(() => {
  tags = null;
  globalThis.fetch = (async (url: string) => {
    if (tags === null) throw new TypeError("fetch failed: ECONNREFUSED");
    if (String(url).endsWith("/api/tags")) return new Response(JSON.stringify({ models: tags.map((name) => ({ name })) }));
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });

test("the runtime reads readiness without sending any text", async () => {
  const check = (settings: Record<string, unknown>, ai?: FormatRunner, installed = false) =>
    new DictationRuntime({ settings: () => settings, lookup, ...(ai ? { ai: () => ai } : {}), ollamaInstalled: () => installed }).readiness();
  assert.equal((await check({})).state, "setup");
  assert.equal((await check({}, undefined, true)).state, "broken");
  assert.equal((await check({ "grants.startLocalAI": true })).state, "broken", "Cold Open set up Ollama before");
  assert.deepEqual(await check({ [AI_SETTINGS.provider]: "chatgpt" }, runner("chatgpt", true)), { state: "ready" });
  const out = await check({ [AI_SETTINGS.provider]: "chatgpt" }, runner("chatgpt", false, "Sign in with ChatGPT again."));
  assert.equal(out.state === "broken" && out.fix, "ai-settings");
  tags = ["qwen3.5:4b"];
  assert.deepEqual(await check({}), { state: "ready" });
  tags = ["llama3.1:8b"];
  assert.equal((await check({})).state === "broken", true);
  // Ollama lists an untagged model as name:latest; that is the same model, so formatting can run.
  tags = ["mistral:latest"];
  assert.deepEqual(await check({ [SETTING_KEYS.model]: "mistral" }), { state: "ready" });
});

test("a take that fails for want of a formatter names the cause", async () => {
  const runtime = new DictationRuntime({ settings: () => ({}), lookup, ollamaInstalled: () => true });
  const take = await runtime.processText({ takeId: 1, text: "Maya says, No.", context: EMPTY_CONTEXT }, () => {});
  assert.equal(take.needsFormatterSetup, true);
  assert.match(take.error ?? "", /^Ollama isn't running/);
  await runtime.close();
});

// The renderer's gate, with the app's modal state and the setup sheet's "done" signal stood in for.
function gateHarness(answers: FormatterReadiness[]) {
  let modal: string | null = null;
  const listeners = new Set<() => void>();
  const setupDone = new Map<object, () => void>();
  const opened: string[] = [];
  const emit = () => { for (const l of [...listeners]) l(); };
  const gate = new FormatterGate({
    check: async () => answers.length > 1 ? answers.shift()! : answers[0]!,
    openSetup: () => { opened.push("setup"); modal = "ai.setup"; emit(); },
    showProblem: (p) => { opened.push(`problem:${p.fix}`); modal = "problem"; emit(); },
    modalOpen: () => modal !== null,
    subscribe: (l) => { listeners.add(l); return () => listeners.delete(l); },
    whenSetupDone: (owner, done) => setupDone.set(owner, done),
    cancelSetupWait: (owner) => setupDone.delete(owner),
  });
  return {
    gate, opened,
    close: () => { modal = null; emit(); },
    finishSetup: () => { for (const done of setupDone.values()) done(); setupDone.clear(); },
    waitingOnSetup: () => setupDone.size,
  };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));
const SETUP: FormatterReadiness = { state: "setup", message: SETUP_MESSAGE };
const STOPPED: FormatterReadiness = { state: "broken", fix: "ai-setup", message: "Ollama isn't running." };

test("gate: a ready formatter runs at once and opens nothing", async () => {
  const h = gateHarness([{ state: "ready" }]);
  let ran = 0;
  assert.equal(await h.gate.ensure(() => ran++), true);
  assert.deepEqual(h.opened, []);
  assert.equal(ran, 0, "the caller runs the action itself");
});

test("gate: nothing set up opens AI setup; cancelling leaves the action undone and says nothing", async () => {
  const h = gateHarness([SETUP]);
  let ran = 0;
  assert.equal(await h.gate.ensure(() => ran++), false);
  assert.deepEqual(h.opened, ["setup"]);
  h.close(); await settle();
  assert.equal(ran, 0);
  assert.deepEqual(h.opened, ["setup"], "no problem sheet after a cancel");
  assert.equal(h.gate.pending(), false);
  assert.equal(h.waitingOnSetup(), 0);
});

test("gate: finishing setup runs the action once the sheet closes", async () => {
  const h = gateHarness([SETUP, { state: "ready" }]);
  let ran = 0;
  await h.gate.ensure(() => ran++);
  h.finishSetup();
  assert.equal(ran, 0, "nothing changes under the open sheet");
  h.close(); await settle();
  assert.equal(ran, 1);
});

test("gate: setup that still leaves no formatter explains why instead of failing quietly", async () => {
  const missing: FormatterReadiness = { state: "broken", fix: "formatting-models", message: "The formatting model isn't on this Mac." };
  const h = gateHarness([SETUP, missing]);
  let ran = 0;
  await h.gate.ensure(() => ran++);
  h.finishSetup(); h.close(); await settle();
  assert.deepEqual(h.opened, ["setup", "problem:formatting-models"]);
  assert.equal(ran, 0);
  // Closing that explanation is the writer's answer.
  h.close(); await settle();
  assert.equal(ran, 0);
  assert.equal(h.gate.pending(), false);
});

test("gate: a broken formatter shows its problem; fixing it from there continues the action", async () => {
  const h = gateHarness([STOPPED, { state: "ready" }]);
  let ran = 0;
  assert.equal(await h.gate.ensure(() => ran++), false);
  assert.deepEqual(h.opened, ["problem:ai-setup"]);
  h.close(); await settle();
  assert.equal(ran, 1, "Ollama was started while the problem was showing");
});

test("gate: a newer request replaces a waiting one", async () => {
  const h = gateHarness([SETUP, SETUP, { state: "ready" }]);
  const ran: string[] = [];
  await h.gate.ensure(() => ran.push("first"));
  await h.gate.ensure(() => ran.push("second"));
  h.close(); await settle();
  assert.deepEqual(ran, ["second"]);
});

test("gate: cancelling while the check is still running opens nothing and runs nothing", async () => {
  let answer!: (r: FormatterReadiness) => void;
  const opened: string[] = [];
  const gate = new FormatterGate({
    check: () => new Promise<FormatterReadiness>((resolve) => { answer = resolve; }),
    openSetup: () => { opened.push("setup"); },
    showProblem: (p) => { opened.push(`problem:${p.fix}`); },
    modalOpen: () => false,
    subscribe: () => () => undefined,
    whenSetupDone: () => undefined,
    cancelSetupWait: () => undefined,
  });
  const result = gate.ensure(() => undefined);
  gate.cancel();
  answer(SETUP);
  assert.equal(await result, false, "a cancelled request never reports ready");
  assert.deepEqual(opened, []);
  assert.equal(gate.pending(), false);
});

test("gate: cancelling during the recheck after setup drops the action", async () => {
  const h = gateHarness([SETUP]);
  let ran = 0;
  await h.gate.ensure(() => ran++);
  h.finishSetup();
  let answer!: (r: FormatterReadiness) => void;
  // The next check (the recheck once the sheet closes) waits until this test answers it.
  (h.gate as unknown as { deps: { check: () => Promise<FormatterReadiness> } }).deps.check = () => new Promise((resolve) => { answer = resolve; });
  h.close();
  h.gate.cancel();
  answer({ state: "ready" });
  await settle();
  assert.equal(ran, 0);
  assert.equal(h.gate.pending(), false);
});

test("gate: a failed check is a problem, not a silent no-op", async () => {
  const h = gateHarness([]);
  const gate = new FormatterGate({
    check: async () => { throw new Error("IPC closed"); },
    openSetup: () => h.opened.push("setup"),
    showProblem: (p) => h.opened.push(p.message),
    modalOpen: () => true, subscribe: () => () => undefined, whenSetupDone: () => undefined, cancelSetupWait: () => undefined,
  });
  assert.equal(await gate.ensure(() => undefined), false);
  assert.match(h.opened[0]!, /couldn't check the formatter\. IPC closed/);
});

// Format Draft sends nothing until the gate says yes, and resumes on the same passage after setup.
function draftHarness(ready: boolean) {
  const s = new DocumentSession(ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [{ id: "rough", type: "action", runs: [{ text: "Maya says, No." }] }] }));
  const channels: string[] = [], notices: string[] = [];
  let resume: (() => void) | undefined;
  const controller = new DraftFormatController({
    session: () => s,
    editor: () => ({ getSelection: () => null, currentParagraphId: () => "rough", setSelection() {}, focus() {} }) as unknown as EditorBridge,
    context: () => EMPTY_CONTEXT,
    invoke: (async (channel: string, request: { takeId: number }) => {
      channels.push(channel);
      return { takeId: request.takeId, source: "text", transcript: "Maya says, No.", autoApplyErrors: [], diagnostics: [], warnings: [], commands: [],
        elements: [{ type: "character", text: "MAYA", uncertainty: "" }, { type: "dialogue", text: "No.", uncertainty: "" }],
        timings: { transcribeMs: 0, formatMs: 1, totalMs: 1 } } satisfies TakeResult;
    }) as DesktopBridge["invoke"],
    alwaysReview: () => false, review: () => undefined, notify: (m) => notices.push(m), offerFormatterSetup: () => notices.push("setup"),
    ensureReady: async (r) => { resume = r; return ready; },
  });
  return { s, controller, channels, notices, resume: () => resume?.() };
}
const rows = (s: DocumentSession) => s.script().paragraphs.map((p) => [p.type, plainText(p.runs)]);

test("Format Draft without a formatter sends nothing, then formats the same passage after setup", async () => {
  const h = draftHarness(false);
  await h.controller.format();
  assert.deepEqual(h.channels, []);
  assert.equal(h.controller.snapshot().phase, "idle");
  assert.deepEqual(h.notices, [], "no error toast while setup is open");
  h.resume(); await settle();
  assert.deepEqual(h.channels, [DICTATION.format]);
  assert.deepEqual(rows(h.s), [["character", "MAYA"], ["dialogue", "No."]]);
});

test("Format Draft does not resume on a passage edited during setup", async () => {
  const h = draftHarness(false);
  await h.controller.format();
  h.s.edit(() => h.s.doc.insertText("rough", 0, "Now "));
  h.resume(); await settle();
  assert.deepEqual(h.channels, []);
  assert.match(h.notices[0]!, /passage changed before formatting started/);
});
