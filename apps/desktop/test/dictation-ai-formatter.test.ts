// Formatting with the AI provider the writer selected, through a stand-in for the app's AI runner. No network: the
// runner is fake, and the local model server is a stubbed fetch that counts its calls.
import { type Proposal, type SpeechEngine } from "@screenplay/dictation";
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { AI_SETTINGS, PROVIDERS, type AiErrorCode, type AiEvent, type AiRequest, type AiStatus, type ProviderId } from "../src/shared/channels/ai.ts";
import { autoApplySafe, EMPTY_CONTEXT, formattedByText, SETTING_KEYS } from "../src/shared/channels/dictation.ts";
import type { DirectProvider } from "../src/main/ai/chatgpt-direct.ts";
import type { KeyStore } from "../src/main/ai/keys.ts";
import { AiRunner } from "../src/main/ai/runner.ts";
import { AiFormatter, chooseFormatter, FORMAT_OWNER, type FormatRunner } from "../src/main/dictation/ai-formatter.ts";
import { readConfig } from "../src/main/dictation/config.ts";
import { DictationPipeline } from "../src/main/dictation/pipeline.ts";
import { DictationRuntime } from "../src/main/dictation/runtime.ts";

const lookup = { repoRoot: "/repo", exists: () => false };
const SPOKEN = "Interior kitchen night. Maya stands at the sink. Maya says, I can't do this anymore.";

const proposal: Proposal = {
  elements: [
    { type: "scene_heading", text: "INT. KITCHEN - NIGHT", source_quote: "Interior kitchen night.", uncertainty: "" },
    { type: "action", text: "Maya stands at the sink.", source_quote: "Maya stands at the sink.", uncertainty: "" },
    { type: "character", text: "MAYA", source_quote: "Maya says,", uncertainty: "" },
    { type: "dialogue", text: "I can't do this anymore.", source_quote: "I can't do this anymore.", uncertainty: "" },
  ],
  omissions: [],
  warnings: [],
};

type Reply = { text: string; model?: string } | { error: string; code: AiErrorCode } | { refuse: string } | "hang";

interface Fake {
  runner: FormatRunner;
  starts: AiRequest[];
  owners: string[];
  cancels: string[][];
  statuses: number;
}

function fakeRunner(options: { provider?: ProviderId; ready?: boolean; reply?: (n: number, request: AiRequest) => Reply; onStatus?: () => void } = {}): Fake {
  const provider = options.provider ?? "chatgpt";
  const fake: Fake = {
    starts: [], owners: [], cancels: [], statuses: 0,
    runner: {
      provider: () => provider,
      status: async (): Promise<AiStatus> => {
        fake.statuses++;
        options.onStatus?.();
        return {
          encryption: true, chatgpt: { available: true, signedIn: provider === "chatgpt" && options.ready !== false, pending: false },
          active: { provider, model: "", contextChars: 0 },
          providers: PROVIDERS.map((p) => ({ provider: p, ready: p === provider && options.ready !== false })),
        };
      },
      start: async (owner, request, emit: (event: AiEvent) => void) => {
        fake.owners.push(owner);
        fake.starts.push(structuredClone(request));
        const answer: (n: number, request: AiRequest) => Reply = options.reply ?? (() => ({ text: JSON.stringify(proposal) }));
        const reply = answer(fake.starts.length, request);
        if (reply !== "hang" && "refuse" in reply) throw new Error(reply.refuse);
        setImmediate(() => {
          if (reply === "hang") return;
          if ("error" in reply) emit({ id: request.id, type: "error", message: reply.error, code: reply.code });
          // As chatgpt-direct.ts does with json set: the whole answer must parse as one object, or the request fails.
          else if (request.json && !/^\{[\s\S]*\}$/.test(reply.text.trim())) {
            emit({ id: request.id, type: "error", message: "ChatGPT completed with invalid JSON. No result was used.", code: "bad-response" });
          } else emit({ id: request.id, type: "done", text: reply.text, model: reply.model ?? "gpt-fast" });
        });
        return { id: request.id, provider: request.provider ?? provider, model: "gpt-fast" };
      },
      cancel: (owner, id) => void fake.cancels.push([owner, id]),
    },
  };
  return fake;
}

const speech: SpeechEngine = { name: "fake", async prepare() {}, async transcribe() { throw new Error("not used"); } };

function pipelineWith(runner?: FormatRunner) {
  return new DictationPipeline({ speech: () => speech, formatter: (config) => chooseFormatter(config, runner) });
}

// The local model server, as seen by LocalFormatter: a stubbed global fetch that answers like Ollama.
let localCalls = 0;
const realFetch = globalThis.fetch;
beforeEach(() => {
  localCalls = 0;
  globalThis.fetch = (async () => {
    localCalls++;
    return new Response(JSON.stringify({ message: { content: JSON.stringify(proposal) }, done: true, done_reason: "stop" }));
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });

test("a take is formatted by the selected provider when it is ready, at the fast tier, with the same prompt", async () => {
  const fake = fakeRunner();
  const take = await pipelineWith(fake.runner).processText({ takeId: 1, text: SPOKEN, context: EMPTY_CONTEXT, extractCommands: false }, readConfig({}, lookup));
  assert.equal(take.error, undefined);
  assert.deepEqual(take.elements.map((e) => e.type), ["sceneHeading", "action", "character", "dialogue"]);
  assert.deepEqual(take.formattedBy, { where: "cloud", provider: "chatgpt", name: "ChatGPT", model: "gpt-fast" });
  assert.equal(formattedByText(take.formattedBy!), "Formatted with ChatGPT");
  assert.equal(localCalls, 0, "the local model server is not used");
  assert.equal(fake.starts.length, 1);
  const [request] = fake.starts;
  assert.equal(request!.provider, "chatgpt");
  assert.equal(request!.tier, "fast");
  assert.equal(request!.json, false, "ChatGPT has no enforced JSON mode; parseProposal reads the answer");
  assert.equal(fake.owners[0], FORMAT_OWNER);
  assert.match(request!.system, /screenplay/i);
  assert.equal(request!.messages.length, 1);
  assert.equal(request!.messages[0]!.role, "user");
  assert.equal(JSON.parse(request!.messages[0]!.content).current_transcript, SPOKEN);
  assert.equal(autoApplySafe(take), true);
});

test("a keyed provider with its key set formats too", async () => {
  const fake = fakeRunner({ provider: "anthropic" });
  const take = await pipelineWith(fake.runner).processText({ takeId: 2, text: SPOKEN, context: EMPTY_CONTEXT }, readConfig({}, lookup));
  assert.equal(take.formattedBy?.where, "cloud");
  assert.equal(formattedByText(take.formattedBy!), "Formatted with Claude");
  assert.equal(fake.starts[0]!.provider, "anthropic");
  assert.equal(fake.starts[0]!.json, true, "a provider with a real JSON mode keeps it");
  assert.equal(localCalls, 0);
});

test("with no provider set up, the local formatter is used as before", async () => {
  const config = readConfig({}, lookup);
  for (const fake of [fakeRunner({ provider: "ollama" }), fakeRunner({ provider: "chatgpt", ready: false }), fakeRunner({ provider: "openai", ready: false })]) {
    localCalls = 0;
    const take = await pipelineWith(fake.runner).processText({ takeId: 3, text: SPOKEN, context: EMPTY_CONTEXT }, config);
    assert.equal(take.error, undefined);
    assert.deepEqual(take.formattedBy, { where: "local", model: "qwen3.5:4b" });
    assert.equal(formattedByText(take.formattedBy!), "Formatted on this Mac");
    assert.equal(fake.starts.length, 0);
    assert.ok(localCalls > 0);
  }
  const without = await pipelineWith(undefined).processText({ takeId: 4, text: SPOKEN, context: EMPTY_CONTEXT }, config);
  assert.equal(without.formattedBy?.where, "local");
});

test("\"only a model on this Mac\" never asks the provider, even when it is ready", async () => {
  const fake = fakeRunner();
  const config = readConfig({ [SETTING_KEYS.formatWith]: "local" }, lookup);
  assert.equal(config.formatWith, "local");
  assert.equal(readConfig({}, lookup).formatWith, "selected");
  const take = await pipelineWith(fake.runner).processText({ takeId: 5, text: SPOKEN, context: EMPTY_CONTEXT }, config);
  assert.equal(take.formattedBy?.where, "local");
  assert.equal(fake.starts.length, 0);
  assert.equal(fake.statuses, 0, "the provider's state is not even read");
  assert.ok(localCalls > 0);
});

test("a provider failure keeps the text, says why, and does not fall back to the local model", async () => {
  const config = readConfig({}, lookup);
  const limited = fakeRunner({ reply: () => ({ error: "ChatGPT is rate limiting requests (HTTP 429). Try again later.", code: "rate-limited" }) });
  const take = await pipelineWith(limited.runner).processText({ takeId: 6, text: SPOKEN, context: EMPTY_CONTEXT }, config);
  assert.equal(take.transcript, SPOKEN);
  assert.deepEqual(take.elements, []);
  assert.equal(take.error, "ChatGPT couldn't format this text. ChatGPT is rate limiting requests (HTTP 429). Try again later.");
  assert.equal(take.needsFormatterSetup, undefined);
  assert.equal(autoApplySafe(take), false);
  assert.equal(localCalls, 0);
  // A network failure reads like the local server's, but must not ask to set up the local model.
  const offline = fakeRunner({ provider: "openai", reply: () => ({ error: "Could not reach OpenAI: fetch failed", code: "unreachable" }) });
  const lost = await pipelineWith(offline.runner).processText({ takeId: 7, text: SPOKEN, context: EMPTY_CONTEXT }, config);
  assert.match(lost.error ?? "", /^OpenAI couldn't format this text\. Could not reach OpenAI: fetch failed$/);
  assert.equal(lost.needsFormatterSetup, undefined);
  // Signed out between the check and the request: the runner refuses to start.
  const signedOut = fakeRunner({ reply: () => ({ refuse: "Sign in with ChatGPT again." }) });
  const refused = await pipelineWith(signedOut.runner).processText({ takeId: 8, text: SPOKEN, context: EMPTY_CONTEXT }, config);
  assert.equal(refused.error, "ChatGPT couldn't format this text. Sign in with ChatGPT again.");
  // Signed out while the request ran: the runner stops it, and the take says why instead of "Cancelled."
  const stopped = fakeRunner({ reply: () => ({ error: "Cancelled.", code: "cancelled" }) });
  const dropped = await pipelineWith(stopped.runner).processText({ takeId: 13, text: SPOKEN, context: EMPTY_CONTEXT }, config);
  assert.equal(dropped.error, "ChatGPT stopped before it finished, for example because the account signed out. Try again.");
  assert.equal(dropped.transcript, SPOKEN);
  assert.equal(localCalls, 0);
});

test("cancelling a take stops the provider request", async () => {
  const fake = fakeRunner({ reply: () => "hang" });
  const controller = new AbortController();
  const pending = pipelineWith(fake.runner).processText({ takeId: 9, text: SPOKEN, context: EMPTY_CONTEXT }, readConfig({}, lookup), () => {}, controller.signal);
  while (!fake.starts.length) await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(pending);
  assert.deepEqual(fake.cancels, [[FORMAT_OWNER, fake.starts[0]!.id]]);
});

test("a provider that does not answer in time is stopped and named", async () => {
  const fake = fakeRunner({ reply: () => "hang" });
  const formatter = new AiFormatter(fake.runner, "google", 30);
  await assert.rejects(formatter.format(SPOKEN, {}), { message: "Gemini did not answer in time. Try again." });
  assert.deepEqual(fake.cancels, [[FORMAT_OWNER, fake.starts[0]!.id]]);
});

test("a cloud answer goes through the same checks: invented lines are refused, changed words need review", async () => {
  const config = readConfig({}, lookup);
  // A line the writer never said fails source anchoring twice (one repair retry, as for the local model).
  const invented: Proposal = { ...proposal, elements: [...proposal.elements, { type: "action", text: "A dog barks.", source_quote: "A dog barks.", uncertainty: "" }] };
  const inventing = fakeRunner({ reply: () => ({ text: JSON.stringify(invented) }) });
  const refused = await pipelineWith(inventing.runner).processText({ takeId: 10, text: SPOKEN, context: EMPTY_CONTEXT }, config);
  assert.equal(refused.error, "ChatGPT's draft didn't match your original text. Cold Open kept your words.");
  assert.deepEqual(refused.elements, []);
  assert.equal(inventing.starts.length, 2);
  assert.deepEqual(inventing.starts[1]!.messages.map((m) => m.role), ["user", "assistant", "user"]);
  assert.match(inventing.starts[1]!.messages[2]!.content, /^Repair only the invalid structure/);
  // Anchored to what was said, but with the words changed: the take is shown, never applied without review.
  const reworded: Proposal = { ...proposal, elements: proposal.elements.map((e) => e.type === "action" ? { ...e, text: "Maya waits by the window." } : e) };
  const rewording = fakeRunner({ reply: () => ({ text: JSON.stringify(reworded) }) });
  const changed = await pipelineWith(rewording.runner).processText({ takeId: 11, text: SPOKEN, context: EMPTY_CONTEXT }, config);
  assert.equal(changed.error, undefined);
  assert.ok(changed.autoApplyErrors?.length, "the strict checks name the changed words");
  assert.equal(autoApplySafe(changed), false);
  // Not JSON at all: refused the same way.
  const prose = fakeRunner({ reply: () => ({ text: "Sure! Here is your scene." }) });
  const garbled = await pipelineWith(prose.runner).processText({ takeId: 12, text: SPOKEN, context: EMPTY_CONTEXT }, config);
  assert.match(garbled.error ?? "", /didn't match your original text/);
  assert.equal(garbled.transcript, SPOKEN);
});

test("Settings can ask which model the next take would use", async () => {
  const fake = fakeRunner();
  let values: Record<string, unknown> = { [AI_SETTINGS.provider]: "chatgpt" };
  const runtime = new DictationRuntime({ settings: () => values, lookup, ai: () => fake.runner });
  assert.deepEqual(await runtime.formatter(), { where: "cloud", provider: "chatgpt", name: "ChatGPT" });
  values = { ...values, [SETTING_KEYS.formatWith]: "local" };
  assert.deepEqual(await runtime.formatter(), { where: "local", model: "qwen3.5:4b" });
  await runtime.close();
});

test("a ChatGPT answer in a code fence is accepted, and a malformed first answer gets the repair retry", async () => {
  const config = readConfig({}, lookup);
  const fenced = fakeRunner({ reply: () => ({ text: "```json\n" + JSON.stringify(proposal) + "\n```" }) });
  const take = await pipelineWith(fenced.runner).processText({ takeId: 20, text: SPOKEN, context: EMPTY_CONTEXT }, config);
  assert.equal(take.error, undefined);
  assert.equal(take.elements.length, 4);
  assert.equal(fenced.starts[0]!.json, false);
  const sloppy = fakeRunner({ reply: (n) => ({ text: n === 1 ? "Here you go: " + JSON.stringify(proposal) : JSON.stringify(proposal) }) });
  const repaired = await pipelineWith(sloppy.runner).processText({ takeId: 21, text: SPOKEN, context: EMPTY_CONTEXT }, config);
  assert.equal(repaired.error, undefined);
  assert.equal(repaired.elements.length, 4);
  assert.equal(sloppy.starts.length, 2);
  assert.match(sloppy.starts[1]!.messages[2]!.content, /^Repair only the invalid structure/);
});

test("switching to only this Mac during a take stops the cloud send, before the first request or the repair", async () => {
  const take = (values: Record<string, unknown>, fake: Fake) => new DictationRuntime({ settings: () => values, lookup, ai: () => fake.runner })
    .processText({ takeId: 22, text: SPOKEN, context: EMPTY_CONTEXT }, () => {});
  const message = "Formatting is now set to only a model on this Mac, so this text was not sent to ChatGPT. Format it again.";
  // Switched after the cloud was chosen but before anything was sent.
  const before: Record<string, unknown> = {};
  const early = fakeRunner({ onStatus: () => void (before[SETTING_KEYS.formatWith] = "local") });
  const first = await take(before, early);
  assert.equal(first.error, message);
  assert.equal(first.transcript, SPOKEN);
  assert.equal(early.starts.length, 0);
  // Switched while the first request ran: its answer needs repair, and the repair is not sent.
  const during: Record<string, unknown> = {};
  const late = fakeRunner({ reply: () => { during[SETTING_KEYS.formatWith] = "local"; return { text: "not json" }; } });
  const second = await take(during, late);
  assert.equal(second.error, message);
  assert.equal(late.starts.length, 1);
  assert.equal(localCalls, 0);
});

test("ChatGPT Automatic formats dictation on the newest Luna fast model without pinging Ollama", async () => {
  const sentModels: string[] = [];
  let ollamaPings = 0;
  const chatgpt: DirectProvider = {
    status: async () => ({ available: true, signedIn: true, planUsageGranted: true, pending: false }),
    models: async () => ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna", "gpt-5.6-luna"].map((id) => ({ id, label: id })),
    stream: async (chat) => {
      sentModels.push(chat.model);
      return JSON.stringify(proposal);
    },
  };
  const runner = new AiRunner({
    setting: (key) => (key === AI_SETTINGS.provider ? "chatgpt" : undefined) as never,
    keys: { encryption: true, has: () => false, locked: () => false } as unknown as KeyStore,
    fetch: async () => { ollamaPings++; return new Response("{}"); },
    chatgpt,
  });
  const take = await pipelineWith(runner).processText({ takeId: 23, text: SPOKEN, context: EMPTY_CONTEXT, extractCommands: false }, readConfig({}, lookup));
  assert.equal(take.error, undefined);
  assert.deepEqual(sentModels, ["gpt-6-luna"]);
  assert.deepEqual(take.formattedBy, { where: "cloud", provider: "chatgpt", name: "ChatGPT", model: "gpt-6-luna" });
  assert.equal(ollamaPings, 0);
  assert.equal(localCalls, 0);
});
