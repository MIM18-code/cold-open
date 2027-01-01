import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { CHANNELS } from "../src/shared/api.ts";
import { AI_SETTINGS, type AiEvent, type AiRequest } from "../src/shared/channels/ai.ts";
import type { Handler, ServiceContext } from "../src/main/context.ts";
import { summarizeBacklot } from "../src/main/ai/backlot.ts";
import { type Cipher, KeyStore } from "../src/main/ai/keys.ts";
import type { DirectProvider } from "../src/main/ai/chatgpt-direct.ts";
import type { AiError } from "../src/main/ai/providers.ts";
import { AiRunner } from "../src/main/ai/runner.ts";
import { register as registerSettings } from "../src/main/services/settings.ts";

const cipher: Cipher = {
  available: async () => true,
  encrypt: async (text) => Buffer.from(text.split("").reverse().join("")),
  decrypt: async (data) => ({ text: data.toString().split("").reverse().join(""), stale: false }),
};
const folder = () => mkdtempSync(join(tmpdir(), "ai-test-"));

function ndjson(...contents: string[]): Response {
  const lines = contents.map((content) => JSON.stringify({ message: { content } }) + "\n").join("") + JSON.stringify({ done: true }) + "\n";
  return new Response(lines);
}

function runnerWith(settings: Record<string, unknown>, fetchFn: (url: string, init: RequestInit) => Promise<Response>, keys = new KeyStore(join(folder(), "keys.json"), cipher)) {
  return { keys, runner: new AiRunner({ setting: (key) => settings[key] as never, keys, fetch: fetchFn }) };
}

const ANTHROPIC_OK = `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "ok" } })}\n\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`;
const OPENAI_OK = `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok" })}\n\ndata: ${JSON.stringify({ type: "response.completed" })}\n\n`;

const request = (extra: Partial<AiRequest> = {}): AiRequest => ({ id: "r1", tier: "smart", system: "SYSTEM", messages: [{ role: "user", content: "hello" }], ...extra });

function collect(): { events: AiEvent[]; emit: (e: AiEvent) => void; finished: Promise<AiEvent> } {
  const events: AiEvent[] = [];
  let resolve!: (e: AiEvent) => void;
  const finished = new Promise<AiEvent>((r) => (resolve = r));
  return { events, finished, emit: (e) => { events.push(e); if (e.type !== "delta") resolve(e); } };
}

test("keys are stored encrypted and read back only inside the main process", async () => {
  const file = join(folder(), "keys.json");
  const keys = new KeyStore(file, cipher);
  assert.equal(keys.has("anthropic"), false);
  await keys.set("anthropic", "  sk-ant-secret-123 ");
  assert.equal(keys.has("anthropic"), true);
  assert.equal(await keys.get("anthropic"), "sk-ant-secret-123");
  assert.ok(!readFileSync(file, "utf8").includes("sk-ant-secret"), "the key is not on disk in the clear");
  await assert.rejects(keys.set("google", "has space"), /no spaces/);
  await assert.rejects(keys.set("google", " "), /Paste the key/);
  await keys.clear("anthropic");
  assert.equal(keys.has("anthropic"), false);
  await assert.rejects(new KeyStore(file, { ...cipher, available: async () => false }).set("openai", "k"), /can't encrypt/);
});

test("status shows only whether a key is set", async () => {
  const { runner } = runnerWith({}, async () => new Response("{}"));
  await runner.setKey("anthropic", "sk-ant-secret-456");
  const status = await runner.status();
  assert.equal(status.providers.find((p) => p.provider === "anthropic")?.keySet, true);
  assert.equal(status.providers.find((p) => p.provider === "google")?.keySet, false);
  assert.ok(!JSON.stringify(status).includes("secret"));
  assert.equal(status.active.provider, "ollama");
  await assert.rejects(runner.setKey("ollama", "x"), /does not use a key/);
});

test("runner returns validated tool calls and preserves tool result history through IPC", async () => {
  const tools = [{ name: "read_scene", description: "Read scene", parameters: { type: "object", properties: { scene: { type: "string" } } } }];
  const { runner } = runnerWith({ "ai.model.ollama": "m" }, async (_url, init) => {
    const body = JSON.parse(String(init.body));
    assert.equal(body.stream, false);
    if (body.messages.length > 2) {
      assert.equal(body.messages[2].tool_calls[0].function.name, "read_scene");
      assert.deepEqual(body.messages[3], { role: "tool", tool_name: "read_scene", content: "Scene text" });
      return new Response(JSON.stringify({ done: true, message: { content: "Answer." } }));
    }
    return new Response(JSON.stringify({ done: true, message: { content: "", tool_calls: [{ function: { name: "read_scene", arguments: { scene: "12" } } }] } }));
  });
  const first = collect();
  await runner.start("w", request({ tools }), first.emit);
  const event = await first.finished;
  assert.equal(event.type, "done");
  assert.ok(event.type === "done" && event.toolCalls?.length);
  if (event.type !== "done") return;
  assert.equal(first.events.length, 1, "no text deltas for tool turns");
  const second = collect();
  await runner.start("w", request({ id: "r2", tools, messages: [{ role: "user", content: "Read scene" },
    { role: "assistant", content: "", toolCalls: event.toolCalls },
    { role: "tool", name: "read_scene", toolCallId: event.toolCalls![0]!.id, content: "Scene text" }] }), second.emit);
  assert.deepEqual(await second.finished, { id: "r2", type: "done", text: "Answer.", model: "m" });
});

test("runner emits tool-parse errors for malformed calls without exposing partial batches", async () => {
  const { runner } = runnerWith({ "ai.model.ollama": "m" }, async () => new Response(JSON.stringify({ done: true, message: { tool_calls: [
    { function: { name: "list_scenes", arguments: {} } }, { function: { name: "read_file", arguments: {} } },
  ] } })));
  const sink = collect();
  await runner.start("w", request({ tools: [{ name: "list_scenes", description: "List scenes", parameters: { type: "object", properties: {} } }] }), sink.emit);
  const event = await sink.finished;
  assert.ok(event.type === "error" && event.code === "tool-parse");
  assert.equal(sink.events.length, 1);
});

test("production-data IPC returns only the existing summary, never the project path", async () => {
  const path = join(folder(), "project.json");
  writeFileSync(path, JSON.stringify({ meta: { title: "Project" }, script: { scenes: [{ number: "12", heading: "INT. ROOM - DAY" }] } }));
  const settings: Record<string, unknown> = { [AI_SETTINGS.backlotPath]: path };
  const { runner } = runnerWith(settings, async () => new Response("{}"));
  const result = await runner.productionData();
  assert.ok(result.ok);
  assert.match(JSON.stringify(result), /INT\. ROOM - DAY/);
  assert.ok(!JSON.stringify(result).includes(path));
  settings[AI_SETTINGS.backlotPath] = "/private/missing.json";
  const missing = await runner.productionData();
  assert.deepEqual(missing, { ok: false, error: "That file can't be found." });
  assert.ok(!JSON.stringify(missing).includes("/private/missing.json"));
  const badJsonPath = join(folder(), "bad.json");
  writeFileSync(badJsonPath, "{broken");
  settings[AI_SETTINGS.backlotPath] = badJsonPath;
  assert.deepEqual(await runner.productionData(), { ok: false, error: "That file is not valid JSON." });
  const otherJsonPath = join(folder(), "other.json");
  writeFileSync(otherJsonPath, JSON.stringify({ hello: "world" }));
  settings[AI_SETTINGS.backlotPath] = otherJsonPath;
  assert.deepEqual(await runner.productionData(), { ok: false, error: "This is not a Backlot project file." });
  delete settings[AI_SETTINGS.backlotPath];
  assert.deepEqual(await runner.productionData(), { ok: false, error: "No Backlot project is set." });
});

test("Ollama: picks the best installed model, streams events and finishes", async () => {
  const calls: { url: string; body?: any }[] = [];
  const { runner } = runnerWith({ "ai.ollama.endpoint": "http://127.0.0.1:9" }, async (url, init) => {
    calls.push({ url, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (url.endsWith("/api/tags")) return new Response(JSON.stringify({ models: [{ name: "gemma4:e4b", size: 9.6e9 }, { name: "qwen3.5:4b", size: 3.3e9 }] }));
    return ndjson("Scene ", "2.");
  });
  const sink = collect();
  const started = await runner.start("w1", request(), sink.emit);
  assert.deepEqual([started.provider, started.model], ["ollama", "qwen3.5:4b"]);
  assert.deepEqual(await sink.finished, { id: "r1", type: "done", text: "Scene 2.", model: "qwen3.5:4b" });
  assert.deepEqual(sink.events.filter((e) => e.type === "delta").map((e) => (e as { text: string }).text), ["Scene ", "2."]);
  const chat = calls.find((c) => c.url.endsWith("/api/chat"))!;
  assert.equal(chat.body.model, "qwen3.5:4b");
  assert.equal(chat.body.messages[0].content, "SYSTEM");
});

test("a model chosen in Settings wins, and the tier picks Anthropic's model", async () => {
  const seen: any[] = [];
  const fetchFn = async (url: string, init: RequestInit) => {
    // The automatic pick lists the models first; this key lists nothing newer than the built-in.
    if (init.method === "GET") return new Response(JSON.stringify({ data: [] }));
    seen.push({ url, headers: init.headers, body: JSON.parse(String(init.body)) });
    return new Response(ANTHROPIC_OK);
  };
  const { runner } = runnerWith({ "ai.provider": "anthropic" }, fetchFn);
  await runner.setKey("anthropic", "sk-ant-x");
  for (const tier of ["fast", "smart"] as const) {
    const sink = collect();
    await runner.start("w1", request({ id: tier, tier }), sink.emit);
    await sink.finished;
  }
  assert.deepEqual(seen.map((s) => s.body.model), ["claude-haiku-5-5", "claude-sonnet-5-5"]);
  assert.equal(seen[0].headers["x-api-key"], "sk-ant-x");
  const custom = runnerWith({ "ai.provider": "anthropic", "ai.model.anthropic": "claude-opus-5-5" }, fetchFn);
  await custom.runner.setKey("anthropic", "k");
  const sink = collect();
  const started = await custom.runner.start("w1", request(), sink.emit);
  assert.equal(started.model, "claude-opus-5-5");
  await sink.finished;
});

test("a caller's last check runs after the key is unlocked, and a no there sends nothing", async () => {
  // Dictation passes its "only a model on this Mac" setting: it can change while the key is being read.
  const requests: string[] = [];
  const keys = new KeyStore(join(folder(), "keys.json"), cipher);
  await keys.set("openai", "sk-test-key-123");
  const { runner } = runnerWith({ [AI_SETTINGS.provider]: "openai", [AI_SETTINGS.model("openai")]: "gpt-test" },
    async (url) => { requests.push(url); return new Response(OPENAI_OK); }, keys);
  let allowed = true;
  const read = keys.get.bind(keys);
  keys.get = async (provider) => { const key = await read(provider); allowed = false; return key; };
  const { emit } = collect();
  await assert.rejects(runner.start("dictation-formatter", request(), emit, () => allowed), (error: AiError) => error.code === "cancelled");
  assert.deepEqual(requests.filter((url) => url.includes("/v1/responses")), []);
});

test("a check pinned to the chosen provider sends nothing once Settings names another", async () => {
  const requests: string[] = [], keys = new KeyStore(join(folder(), "keys.json"), cipher);
  await keys.set("openai", "sk-test-key-123");
  const settings: Record<string, unknown> = { [AI_SETTINGS.provider]: "openai", [AI_SETTINGS.model("openai")]: "gpt-test" };
  const { runner } = runnerWith(settings, async (url) => { requests.push(url); return new Response(OPENAI_OK); }, keys);
  const read = keys.get.bind(keys);
  keys.get = async (provider) => { const key = await read(provider); settings[AI_SETTINGS.provider] = "ollama"; return key; };
  await assert.rejects(runner.start("w", request({ provider: "openai", whileSelected: true }), () => undefined), (error: AiError) => error.code === "cancelled");
  assert.deepEqual(requests.filter((url) => url.includes("/v1/responses")), []);
});

test("switching provider mid-check stops a retry from sending the text again", async () => {
  const keys = new KeyStore(join(folder(), "keys.json"), cipher), sends: string[] = [];
  await keys.set("openai", "sk-test-key-123");
  const settings: Record<string, unknown> = { [AI_SETTINGS.provider]: "openai" };
  const { runner } = runnerWith(settings, async (url, init) => {
    if (url.endsWith("/v1/models")) return new Response(JSON.stringify({ data: [{ id: "gpt-9-luna" }] }));
    sends.push(JSON.parse(String(init.body)).model);
    settings[AI_SETTINGS.provider] = "ollama";
    runner.providerChanged();
    return new Response(JSON.stringify({ error: { message: "model not ready" } }), { status: 404 });
  }, keys);
  const sink = collect();
  await runner.start("w", request({ tier: "fast", provider: "openai", whileSelected: true }), sink.emit);
  const last = await sink.finished;
  assert.deepEqual([sends, last.type], [["gpt-9-luna"], "error"]);

  // A request that isn't tied to the choice (Casting names its own provider) still gets its second try.
  settings[AI_SETTINGS.provider] = "openai"; sends.length = 0;
  const other = collect();
  await runner.start("w", request({ id: "r2", tier: "fast", provider: "openai" }), other.emit);
  await other.finished;
  assert.equal(sends.length, 2);
});

test("an Ollama request approved for one address is refused once Settings names another, and sends nothing", async () => {
  const settings: Record<string, unknown> = { "ai.ollama.endpoint": "http://127.0.0.1:9", "ai.model.ollama": "m" };
  const chats: string[] = [];
  const runner = new AiRunner({ setting: (key) => settings[key] as never, keys: new KeyStore(join(folder(), "keys.json"), cipher),
    fetch: async (url) => { if (url.endsWith("/api/chat")) chats.push(url); return ndjson("ok"); } });
  const sink = collect();
  await runner.start("w", request({ id: "same", ollamaEndpoint: "http://127.0.0.1:9 " }), sink.emit);
  await sink.finished;
  settings["ai.ollama.endpoint"] = "http://192.168.1.20:11434";
  await assert.rejects(runner.start("w", request({ id: "moved", ollamaEndpoint: "http://127.0.0.1:9" }), () => undefined), /Ollama address changed/);
  assert.deepEqual(chats, ["http://127.0.0.1:9/api/chat"]);
  // Without an approved address (the assistant panel, which asks nothing), the current address is used.
  const plain = collect();
  await runner.start("w", request({ id: "plain" }), plain.emit);
  await plain.finished;
  assert.deepEqual(chats, ["http://127.0.0.1:9/api/chat", "http://192.168.1.20:11434/api/chat"]);
});

test("a provider without a key refuses to start", async () => {
  const { runner } = runnerWith({ "ai.provider": "openai" }, async () => new Response("{}"));
  await assert.rejects(runner.start("w1", request(), () => undefined), /No API key is set for OpenAI \(API key\)/);
});

test("provider errors arrive as an error event", async () => {
  const { runner } = runnerWith({ "ai.provider": "google" }, async () => new Response(JSON.stringify({ error: { message: "API key not valid." } }), { status: 400 }));
  await runner.setKey("google", "bad");
  const sink = collect();
  await runner.start("w1", request(), sink.emit);
  const end = await sink.finished;
  assert.equal(end.type, "error");
  assert.match((end as { message: string }).message, /API key not valid/);
  assert.equal((end as { code: string }).code, "unauthorized");
});

test("cancel aborts the request and reports it", async () => {
  const { runner } = runnerWith({ "ai.ollama.endpoint": "http://x", "ai.model.ollama": "m" }, async (_url, init) => new Response(new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(JSON.stringify({ message: { content: "Hi" } }) + "\n"));
      init.signal!.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
    },
  })));
  const sink = collect();
  await runner.start("w1", request(), sink.emit);
  runner.cancel("other-window", "r1");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(sink.events.at(-1)?.type, "delta", "another window can not cancel it");
  runner.cancel("w1", "r1");
  const end = await sink.finished;
  assert.equal((end as { code: string }).code, "cancelled");
});

test("the Backlot summary joins the system prompt, read-only", async () => {
  const dir = folder();
  const path = join(dir, "project.json");
  writeFileSync(path, JSON.stringify(project()));
  const before = readFileSync(path, "utf8");
  let system = "";
  const { runner } = runnerWith({ "ai.ollama.endpoint": "http://x", "ai.model.ollama": "m", [AI_SETTINGS.backlotPath]: path }, async (_url, init) => {
    system = JSON.parse(String(init.body)).messages[0].content;
    return ndjson("ok");
  });
  const sink = collect();
  await runner.start("w1", request({ backlot: true }), sink.emit);
  await sink.finished;
  assert.match(system, /^SYSTEM/);
  assert.match(system, /Backlot project "Test Film"/);
  assert.match(system, /stunts: car flip/);
  assert.equal(readFileSync(path, "utf8"), before);
  // Without the flag it is not added.
  const plain = collect();
  await runner.start("w1", request({ id: "r2" }), plain.emit);
  await plain.finished;
  assert.equal(system, "SYSTEM");
});

test("only a Backlot project chosen in the main process's dialog is read; a page cannot name one", async () => {
  const path = join(folder(), "project.json");
  writeFileSync(path, JSON.stringify(project()));
  // The setting a page could write before: now ignored.
  let system = "";
  const { runner } = runnerWith({ "ai.ollama.endpoint": "http://x", "ai.model.ollama": "m", "backlot.projectPath": path }, async (_url, init) => {
    system = JSON.parse(String(init.body)).messages[0].content;
    return ndjson("ok");
  });
  const sink = collect();
  await runner.start("w1", request({ backlot: true }), sink.emit);
  await sink.finished;
  assert.equal(system, "SYSTEM");
  // The chosen project lives under grants.*, which settings:set refuses.
  assert.match(AI_SETTINGS.backlotPath, /^grants\./);
  const handlers = new Map<string, Handler>();
  registerSettings({ handle: (channel: string, handler: Handler) => void handlers.set(channel, handler), settings: { set: () => undefined } } as unknown as ServiceContext);
  assert.throws(() => handlers.get(CHANNELS.settingsSet)!({} as never, AI_SETTINGS.backlotPath, path), /managed by the app/);
});

test("without the direct ChatGPT provider, ChatGPT requests fail closed", async () => {
  const keys = new KeyStore(join(folder(), "keys.json"), cipher);
  const runner = new AiRunner({ setting: (key) => ({ "ai.provider": "chatgpt" } as Record<string, unknown>)[key] as never, keys, fetch: async () => new Response("{}") });
  await assert.rejects(runner.start("w1", request(), () => undefined), (error: AiError) => error.code === "not-configured" && /not available/.test(error.message));
  const status = await runner.status();
  assert.equal(status.providers.find((p) => p.provider === "chatgpt")?.ready, false);
  assert.match((await runner.test("chatgpt")).message, /not available/);
});

test("connection test for Ollama names the problem", async () => {
  const up = runnerWith({ "ai.ollama.endpoint": "http://x", "ai.model.ollama": "ghost:1b" }, async () => new Response(JSON.stringify({ models: [{ name: "qwen3.5:4b" }] })));
  assert.deepEqual(await up.runner.test("ollama"), { ok: false, message: "Ollama is running, but ghost:1b is not installed." });
  const fine = runnerWith({ "ai.ollama.endpoint": "http://x" }, async () => new Response(JSON.stringify({ models: [{ name: "qwen3.5:4b" }] })));
  const result = await fine.runner.test("ollama");
  assert.equal(result.ok, true);
  assert.equal(result.model, "qwen3.5:4b");
  const down = runnerWith({}, async () => { throw new TypeError("fetch failed"); });
  const failed = await down.runner.test("ollama");
  assert.equal(failed.ok, false);
  assert.match(failed.message, /not running/);
});

function project() {
  return {
    meta: { title: "Test Film" },
    script: {
      characters: [{ id: "c1", name: "MAYA" }, { id: "c2", name: "RAY" }],
      sets: [{ id: "s1", name: "WAREHOUSE" }],
      scenes: [
        { id: "a", number: "1", heading: "INT. WAREHOUSE - NIGHT", setId: "s1", pagesEighths: 10, characterIds: ["c1", "c2"],
          elements: [{ id: "e1", category: "Stunts", text: "car flip" }, { id: "e2", category: "Props", text: "crowbar", quantity: 2 }] },
        { id: "b", number: "2", heading: "EXT. ROAD - DAY", setId: "s1", characterIds: ["c1"], elements: [] },
        { id: "c", number: "3", heading: "INT. CAR - DAY", status: "omitted", characterIds: [], elements: [] },
      ],
    },
    schedule: { items: [
      { kind: "strip", id: "i1", sceneId: "a" }, { kind: "dayBreak", id: "d1", label: "Warehouse" },
      { kind: "strip", id: "i2", sceneId: "b" },
    ] },
  };
}

test("Backlot summary lists elements, cast and shoot day per scene", () => {
  const summary = summarizeBacklot(project());
  assert.equal(summary.scenes, 3);
  const lines = summary.text.split("\n");
  assert.match(summary.text, /3 scenes, 2 shoot days/);
  assert.match(lines.find((l) => l.startsWith("- 1."))!, /1\. INT\. WAREHOUSE - NIGHT \| 1 2\/8 pages \| cast: MAYA, RAY \| stunts: car flip \| props: crowbar x2 \| scheduled day 1 Warehouse/);
  assert.match(lines.find((l) => l.startsWith("- 2."))!, /scheduled day 2$/);
  assert.match(lines.find((l) => l.startsWith("- 3."))!, /\(omitted\).*not scheduled/);
  assert.throws(() => summarizeBacklot({ nope: 1 }), /not a Backlot project/);
});

test("a long Backlot summary shrinks to essentials, then truncates", () => {
  const big = project();
  big.script.scenes = Array.from({ length: 300 }, (_, i) => ({
    id: `s${i}`, number: String(i + 1), heading: `INT. PLACE ${i} - DAY`, setId: "s1", characterIds: ["c1"],
    elements: [{ id: "x", category: "Props", text: "a long prop name ".repeat(4) }, { id: "y", category: "Stunts", text: "fall" }],
  })) as never;
  const compact = summarizeBacklot(big, 20_000);
  assert.ok(compact.text.length <= 20_000);
  assert.ok(!compact.text.includes("a long prop"));
  assert.ok(compact.text.includes("stunts: fall"));
  const cut = summarizeBacklot(big, 3_000);
  assert.ok(cut.text.length <= 3_000);
  assert.ok(cut.text.endsWith("(summary shortened)"));
});

test("a request from the renderer is validated and its length capped", async () => {
  const bodies: any[] = [];
  const { runner } = runnerWith({ "ai.ollama.endpoint": "http://127.0.0.1:9", "ai.model.ollama": "m" }, async (url, init) => {
    if (init.body) bodies.push(JSON.parse(String(init.body)));
    return ndjson("ok");
  });
  await assert.rejects(runner.start("w", { ...request(), system: undefined } as unknown as AiRequest, () => undefined), /instructions/);
  await assert.rejects(runner.start("w", { ...request(), messages: [null, { role: "user", content: 4 }] } as unknown as AiRequest, () => undefined), /first message/);
  const sink = collect();
  await runner.start("w", request({ maxTokens: 1e9 }), sink.emit);
  await sink.finished;
  assert.equal(bodies[0].options.num_predict, 16000);
});

/** A keyed provider whose list request and chat requests are answered by the given functions, with every call logged. */
async function keyed(provider: "anthropic" | "openai" | "google", list: (signal: AbortSignal) => Promise<Response>, chat: (model: string) => Response, settings: Record<string, unknown> = {}) {
  const lists: string[] = [];
  const models: string[] = [];
  const { runner } = runnerWith({ "ai.provider": provider, ...settings }, async (url, init) => {
    if (init.method === "GET") { lists.push(url); return list(init.signal!); }
    const model = JSON.parse(String(init.body)).model;
    models.push(model);
    return chat(model);
  });
  await runner.setKey(provider, "test-key");
  const ask = async (extra: Partial<AiRequest> = {}) => {
    const sink = collect();
    const started = await runner.start("w", request({ id: `r${Math.random()}`, ...extra }), sink.emit);
    return { started, end: await sink.finished, events: sink.events };
  };
  return { runner, lists, models, ask };
}

const listing = (...ids: string[]) => async () => new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }));

test("with no model chosen, the newest listed model in the line is used, and the list is cached", async () => {
  const { lists, models, ask, runner } = await keyed("anthropic", listing("claude-sonnet-5-6", "claude-haiku-4-5-20251001", "claude-opus-6-0"), () => new Response(ANTHROPIC_OK));
  const smart = await ask({ tier: "smart" });
  assert.equal(smart.started.model, "claude-sonnet-5-6");
  assert.equal(smart.end.type, "done");
  await ask({ tier: "fast" });
  assert.deepEqual(models, ["claude-sonnet-5-6", "claude-haiku-5-5"]);
  assert.equal(lists.length, 1);
  assert.ok(lists.every((url) => url.startsWith("https://api.anthropic.com/v1/models")));
  // The Settings list says what Automatic means, and refreshes the same cache.
  assert.deepEqual((await runner.models("anthropic")).automatic, { fast: "claude-haiku-5-5", smart: "claude-sonnet-5-6" });
  assert.equal(lists.length, 2);
  await ask();
  assert.equal(lists.length, 2);
});

test("a failed list gives the built-in model and is not retried for a few minutes", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const { lists, models, ask } = await keyed("openai", async () => new Response("{}", { status: 500 }), () => new Response(OPENAI_OK));
  assert.equal((await ask()).started.model, "gpt-6.2-sol");
  assert.equal((await ask()).end.type, "done");
  assert.deepEqual([lists.length, models], [1, ["gpt-6.2-sol", "gpt-6.2-sol"]]);
  t.mock.timers.tick(5 * 60_000 + 1);
  await ask();
  assert.equal(lists.length, 2);
});

test("a slow list gives the built-in model after a few seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { ask } = await keyed("google", (signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))),
    () => new Response(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] })}\n\n`));
  const pending = ask();
  // The key is decrypted asynchronously before the list request starts its timer.
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(4000);
  const { started, end } = await pending;
  assert.equal(started.model, "gemini-4-hydrogen");
  assert.equal(end.type, "done");
});

test("cancelling while the list loads reports a cancelled request", async () => {
  const { runner } = await keyed("google", (signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))), () => new Response("{}"));
  const started = runner.start("w", request(), () => undefined);
  runner.cancel("w", "r1");
  await assert.rejects(started, (error: AiError) => error.code === "cancelled");
});

test("concurrent requests share one list request, and a chosen model makes none", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { lists, ask } = await keyed("openai", async () => { await gate; return listing("gpt-6.3-sol")(); }, () => new Response(OPENAI_OK));
  const both = Promise.all([ask(), ask()]);
  release();
  assert.deepEqual((await both).map((r) => r.started.model), ["gpt-6.3-sol", "gpt-6.3-sol"]);
  assert.equal(lists.length, 1);
  const chosen = await keyed("openai", listing("gpt-6.3-sol"), () => new Response(OPENAI_OK), { "ai.model.openai": "gpt-6.1-sol" });
  assert.equal((await chosen.ask()).started.model, "gpt-6.1-sol");
  assert.deepEqual([chosen.lists.length, chosen.models], [0, ["gpt-6.1-sol"]]);
});

test("a newer pick the provider refuses is retried once with the built-in, and not picked again", async () => {
  const refuse = (model: string) => model === "gpt-6.3-sol" ? new Response(JSON.stringify({ error: { message: "Unsupported parameter: 'max_output_tokens'." } }), { status: 400 }) : new Response(OPENAI_OK);
  const { models, ask, runner } = await keyed("openai", listing("gpt-6.3-sol"), refuse);
  const first = await ask();
  assert.equal(first.started.model, "gpt-6.3-sol", "start reports the pick; the retry happens after");
  assert.deepEqual(first.end, { id: first.end.id, type: "done", text: "ok", model: "gpt-6.2-sol" });
  assert.deepEqual(models, ["gpt-6.3-sol", "gpt-6.2-sol"]);
  const second = await ask();
  assert.equal(second.started.model, "gpt-6.2-sol");
  assert.deepEqual(models, ["gpt-6.3-sol", "gpt-6.2-sol", "gpt-6.2-sol"]);
  assert.equal((await runner.models("openai")).automatic?.smart, "gpt-6.2-sol");
});

test("a request both models refuse does not count against the newer pick", async () => {
  let refuse = true;
  const { models, ask } = await keyed("openai", listing("gpt-6.3-sol"), () => refuse ? new Response(JSON.stringify({ error: { message: "Input is too long." } }), { status: 400 }) : new Response(OPENAI_OK));
  assert.equal((await ask()).end.type, "error");
  refuse = false;
  assert.equal((await ask()).started.model, "gpt-6.3-sol");
  assert.deepEqual(models, ["gpt-6.3-sol", "gpt-6.2-sol", "gpt-6.3-sol"]);
});

test("a newer pick that is down is answered by the built-in", async () => {
  for (const message of ["The model is unavailable.", "The model is overloaded."]) {
    const { models, ask } = await keyed("openai", listing("gpt-6.3-sol"), (model) => model === "gpt-6.3-sol" ? new Response(JSON.stringify({ error: { message } }), { status: 503 }) : new Response(OPENAI_OK));
    assert.equal((await ask()).end.type, "done", message);
    assert.deepEqual(models, ["gpt-6.3-sol", "gpt-6.2-sol"], message);
  }
});

test("a tool turn refused on the newer pick is retried with the built-in", async () => {
  const tools = [{ name: "list_scenes", description: "List scenes", parameters: { type: "object", properties: {} } }];
  const { models, ask } = await keyed("anthropic", listing("claude-sonnet-5-6"), (model) => model === "claude-sonnet-5-6"
    ? new Response(JSON.stringify({ error: { message: "model not found" } }), { status: 404 })
    : new Response(JSON.stringify({ content: [{ type: "text", text: "Answer." }], stop_reason: "end_turn" })));
  const { end } = await ask({ tools });
  assert.deepEqual([end.type, models], ["done", ["claude-sonnet-5-6", "claude-sonnet-5-5"]]);
});

test("a key, limit or mid-stream failure on the newer pick is not retried", async () => {
  const cases: [() => Response, string][] = [
    [() => new Response(JSON.stringify({ error: { message: "Incorrect API key." } }), { status: 401 }), "unauthorized"],
    [() => new Response(JSON.stringify({ error: { message: "Slow down." } }), { status: 429 }), "rate-limited"],
    [() => new Response(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Half" })}\n\ndata: ${JSON.stringify({ type: "response.failed", response: { error: { message: "Stopped." } } })}\n\n`), "failed"],
  ];
  for (const [answer, code] of cases) {
    const { models, ask } = await keyed("openai", listing("gpt-6.3-sol"), answer);
    const { end } = await ask();
    assert.equal((end as { code: string }).code, code);
    assert.deepEqual(models, ["gpt-6.3-sol"], code);
  }
});

test("done event names the fallback model that answered, and status carries the cached automatic pick", async () => {
  const { runner, ask } = await keyed(
    "openai",
    listing("gpt-6.3-sol", "gpt-6.1-luna"),
    (model) => model === "gpt-6.3-sol"
      ? new Response(JSON.stringify({ error: { message: "Unsupported parameter." } }), { status: 400 })
      : new Response(OPENAI_OK),
  );
  const first = await ask({ tier: "smart" });
  assert.equal(first.started.model, "gpt-6.3-sol");
  assert.equal(first.end.type, "done");
  assert.equal((first.end as { model?: string }).model, "gpt-6.2-sol");
  // Status reflects the cached list and the refusal so Settings matches what requests use even when ai:models fails.
  const status = await runner.status();
  assert.deepEqual(status.providers.find((p) => p.provider === "openai")?.automatic, { fast: "gpt-6.1-luna", smart: "gpt-6.2-sol" });
  // Replacing the key clears the old key's cached pick immediately.
  await runner.setKey("openai", "other-account-key");
  const afterReplace = await runner.status();
  assert.equal(afterReplace.providers.find((p) => p.provider === "openai")?.automatic, undefined);
});

test("replacing an API key while the model list loads keeps the starting key and its picked model together", async () => {
  let releaseList!: () => void;
  const listReady = new Promise<void>((resolve) => { releaseList = resolve; });
  let listStarted!: () => void;
  const enteredList = new Promise<void>((resolve) => { listStarted = resolve; });
  const chatCalls: { auth: string | null; model: string }[] = [];
  const { runner } = runnerWith({ "ai.provider": "openai" }, async (_url, init) => {
    const auth = new Headers(init.headers).get("authorization");
    if (init.method === "GET") {
      listStarted();
      await listReady;
      return new Response(JSON.stringify({ data: [{ id: auth === "Bearer key-old" ? "gpt-6.4-sol" : "gpt-6.2-sol" }] }));
    }
    chatCalls.push({ auth, model: JSON.parse(String(init.body)).model });
    return new Response(OPENAI_OK);
  });
  await runner.setKey("openai", "key-old");
  const sink = collect();
  const pending = runner.start("w", request({ id: "r-swap", tier: "smart" }), sink.emit);
  await enteredList;
  await runner.setKey("openai", "key-new");
  releaseList();
  const started = await pending;
  await sink.finished;
  assert.equal(started.model, "gpt-6.4-sol");
  assert.deepEqual(chatCalls, [{ auth: "Bearer key-old", model: "gpt-6.4-sol" }]);
  // The stale list from the old key must not poison the new key's status.
  assert.equal((await runner.status()).providers.find((p) => p.provider === "openai")?.automatic, undefined);
});

test("runner notifies status listeners when a newer automatic pick is refused or a key changes", async () => {
  let notifications = 0;
  const keys = new KeyStore(join(folder(), "keys.json"), cipher);
  const runner = new AiRunner({
    setting: (key) => ({ "ai.provider": "openai" } as Record<string, unknown>)[key] as never,
    keys,
    fetch: async (_url, init) => {
      if (init.method === "GET") return listing("gpt-6.3-sol")();
      const model = JSON.parse(String(init.body)).model;
      return model === "gpt-6.3-sol"
        ? new Response(JSON.stringify({ error: { message: "Unsupported parameter." } }), { status: 400 })
        : new Response(OPENAI_OK);
    },
    onStatusChange: () => { notifications++; },
  });
  await runner.setKey("openai", "test-key");
  assert.equal(notifications, 1);
  const sink = collect();
  await runner.start("w", request({ id: "r-notify", tier: "smart" }), sink.emit);
  await sink.finished;
  assert.equal(notifications, 2);
  await runner.clearKey("openai");
  assert.equal(notifications, 3);
});

test("a key sealed with a replaced keychain key is sealed again when read", async () => {
  const file = join(folder(), "keys.json");
  let generation = 1;
  // Each seal records the key generation it used; data from an older generation opens but reports itself stale.
  const rotating: Cipher = {
    available: async () => true,
    encrypt: async (text) => Buffer.from(`${generation}:${text}`),
    decrypt: async (data) => { const [used, ...rest] = data.toString().split(":"); return { text: rest.join(":"), stale: Number(used) !== generation }; },
  };
  const keys = new KeyStore(file, rotating);
  await keys.set("anthropic", "sk-ant-old-seal");
  const sealed = () => Buffer.from(JSON.parse(readFileSync(file, "utf8")).anthropic, "base64").toString();
  assert.equal(sealed(), "1:sk-ant-old-seal");
  generation = 2;
  assert.equal(await keys.get("anthropic"), "sk-ant-old-seal");
  await keys.settled();
  assert.equal(sealed(), "2:sk-ant-old-seal", "re-sealed with the current key");
  assert.equal(await keys.get("anthropic"), "sk-ant-old-seal");
});

test("a saved key the keychain won't open says so, instead of saying no key is set", async () => {
  for (const [name, broken] of [
    ["decryption fails", { ...cipher, decrypt: async () => { throw new Error("Error while decrypting the ciphertext provided to safeStorage.decryptString."); } }],
    ["storage is unavailable", { ...cipher, available: async () => false }],
  ] as const) {
    const file = join(folder(), "keys.json");
    await new KeyStore(file, cipher).set("anthropic", "sk-ant-secret-789");
    const sealed = JSON.parse(readFileSync(file, "utf8")).anthropic as string;
    const keys = new KeyStore(file, broken as Cipher);
    const { runner } = runnerWith({ "ai.provider": "anthropic" }, async () => new Response("{}"), keys);
    await assert.rejects(runner.start("w", request(), () => undefined), (error: AiError) => {
      assert.match(error.message, /Could not unlock the saved API key/, name);
      assert.doesNotMatch(error.message, /No API key is set|sk-ant|decrypting/, name);
      assert.ok(!error.message.includes(sealed), name);
      return true;
    });
    const status = (await runner.status()).providers.find((p) => p.provider === "anthropic")!;
    assert.equal(status.keySet, true, name);
    assert.equal(status.ready, false, name);
    assert.match(status.note ?? "", /Could not unlock the saved API key/, name);
  }
  // A provider with no saved key still says so.
  const { runner } = runnerWith({ "ai.provider": "anthropic" }, async () => new Response("{}"));
  await assert.rejects(runner.start("w", request(), () => undefined), /No API key is set/);
});

test("saves and clears of keys land in the order they were made, however long each encryption takes", async () => {
  const file = join(folder(), "keys.json");
  const gates: (() => void)[] = [];
  // Each encryption waits until the test lets it finish, so the later call can finish first.
  const slow: Cipher = { ...cipher, encrypt: (text) => new Promise((done) => gates.push(() => done(cipher.encrypt(text)))) };
  const keys = new KeyStore(file, slow);
  const older = keys.set("anthropic", "sk-ant-older");
  const newer = keys.set("anthropic", "sk-ant-newer");
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 10 && gates.length < 2; i++) await settle();
  for (const open of gates.splice(0).reverse()) open();
  for (let i = 0; i < 10 && gates.length < 1; i++) await settle();
  gates.splice(0).forEach((open) => open());
  await Promise.all([older, newer]);
  assert.equal(await new KeyStore(file, cipher).get("anthropic"), "sk-ant-newer", "the newer save stands");

  const saving = keys.set("openai", "sk-openai-deleted");
  const clearing = keys.clear("openai");
  for (let i = 0; i < 10 && gates.length < 1; i++) await settle();
  gates.splice(0).forEach((open) => open());
  await Promise.all([saving, clearing]);
  assert.equal(keys.has("openai"), false, "a save that was still encrypting does not bring back a cleared key");
});

test("closing the key store waits for a save still encrypting and refuses later changes", async () => {
  const file = join(folder(), "keys.json");
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const keys = new KeyStore(file, { ...cipher, encrypt: async (text) => { await gate; return cipher.encrypt(text); } });
  const saving = keys.set("anthropic", "sk-ant-saved-at-quit");
  let closed = false;
  const closing = keys.close().then(() => { closed = true; });
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closed, false);
  open(); await saving; await closing;
  assert.equal(await new KeyStore(file, cipher).get("anthropic"), "sk-ant-saved-at-quit");
  await assert.rejects(keys.set("openai", "sk-late"), /quitting/);
  await assert.rejects(keys.clear("anthropic"), /quitting/);
});

test("a keychain check or encryption that throws is a plain can't-encrypt error for keys", async () => {
  const throwing = new KeyStore(join(folder(), "keys.json"), { ...cipher, available: async () => { throw new Error("keychain unavailable"); } });
  await assert.rejects(throwing.set("openai", "sk-x"), /can't encrypt/);
  assert.equal(throwing.encryption, false);
  const failing = new KeyStore(join(folder(), "keys.json"), { ...cipher, encrypt: async () => { throw new Error("errSecInteractionNotAllowed sk-x"); } });
  await assert.rejects(failing.set("openai", "sk-x"), (error: Error) => /could not encrypt/i.test(error.message) && !error.message.includes("sk-x"));
});

test("a saved key entry that is empty, or opens to an empty key, is an unlock error too", async () => {
  // Electron's decryptStringAsync answers an empty ciphertext with an empty string rather than an error.
  const lenient: Cipher = { ...cipher, decrypt: async (data) => ({ text: data.length ? (await cipher.decrypt(data)).text : "", stale: false }) };
  for (const [name, stored, opener] of [
    ["empty entry", "", lenient],
    ["empty after decryption", Buffer.from("x").toString("base64"), { ...cipher, decrypt: async () => ({ text: "", stale: false }) }],
  ] as const) {
    const file = join(folder(), "keys.json");
    writeFileSync(file, JSON.stringify({ anthropic: stored }));
    const keys = new KeyStore(file, opener as Cipher);
    await assert.rejects(keys.get("anthropic"), /Could not unlock the saved API key/, name);
    assert.equal(keys.locked("anthropic"), true, name);
  }
});

function directChatgpt(catalog: readonly string[]) {
  const sent: { model: string; tier: string }[] = [];
  const chatgpt: DirectProvider = {
    status: async () => ({ available: true, signedIn: true, planUsageGranted: true, pending: false }),
    models: async () => catalog.map((id) => ({ id, label: id })),
    stream: async (chat) => { sent.push({ model: chat.model, tier: chat.tier }); return "ok"; },
  };
  return { chatgpt, sent };
}

test("ChatGPT Automatic picks newest Luna for fast tier, top model for smart tier, and falls back when no Luna is listed", async () => {
  const keys = new KeyStore(join(folder(), "keys.json"), cipher);
  const full = directChatgpt(["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna", "gpt-5.6-luna"]);
  const settings: Record<string, unknown> = { [AI_SETTINGS.provider]: "chatgpt" };
  let fetchCalls = 0;
  const runner = new AiRunner({
    setting: (key) => settings[key] as never,
    keys,
    fetch: async () => { fetchCalls++; return new Response("{}"); },
    chatgpt: full.chatgpt,
  });

  // status() for a cloud provider does not ping Ollama.
  const status = await runner.status();
  assert.equal(status.providers.find((p) => p.provider === "chatgpt")?.ready, true);
  assert.equal(fetchCalls, 0);

  // models() reports the automatic fast and smart picks from the live catalog.
  const listed = await runner.models("chatgpt");
  assert.deepEqual(listed.automatic, { fast: "gpt-6-luna", smart: "gpt-6.2-sol" });

  // Automatic fast picks newest Luna; automatic smart keeps the top model.
  const fastSink = collect();
  const fastStarted = await runner.start("w", request({ id: "fast-auto", tier: "fast" }), fastSink.emit);
  const fastEnd = await fastSink.finished;
  assert.equal(fastStarted.model, "gpt-6-luna");
  assert.equal(fastEnd.type, "done");
  assert.equal((fastEnd as { model?: string }).model, "gpt-6-luna");

  const smartSink = collect();
  const smartStarted = await runner.start("w", request({ id: "smart-auto", tier: "smart" }), smartSink.emit);
  await smartSink.finished;
  assert.equal(smartStarted.model, "gpt-6.2-sol");
  assert.deepEqual(full.sent, [{ model: "gpt-6-luna", tier: "fast" }, { model: "gpt-6.2-sol", tier: "smart" }]);

  // Explicit user choice in Settings > AI wins for both tiers.
  settings[AI_SETTINGS.model("chatgpt")] = "gpt-6.1-terra";
  const chosenFast = collect();
  assert.equal((await runner.start("w", request({ id: "chosen-fast", tier: "fast" }), chosenFast.emit)).model, "gpt-6.1-terra");
  await chosenFast.finished;
  const chosenSmart = collect();
  assert.equal((await runner.start("w", request({ id: "chosen-smart", tier: "smart" }), chosenSmart.emit)).model, "gpt-6.1-terra");
  await chosenSmart.finished;

  // Version comparison picks newer Luna regardless of catalog order, and never invents an unlisted Luna.
  const reversed = new AiRunner({
    setting: (key) => ({ [AI_SETTINGS.provider]: "chatgpt" } as Record<string, unknown>)[key] as never,
    keys, fetch: async () => new Response("{}"),
    chatgpt: directChatgpt(["gpt-6.2-sol", "gpt-5.6-luna", "gpt-6-luna"]).chatgpt,
  });
  assert.equal(await reversed.model("chatgpt", "fast", new AbortController().signal), "gpt-6-luna");

  const olderOnly = new AiRunner({
    setting: (key) => ({ [AI_SETTINGS.provider]: "chatgpt" } as Record<string, unknown>)[key] as never,
    keys, fetch: async () => new Response("{}"),
    chatgpt: directChatgpt(["gpt-6.2-sol", "gpt-5.6-luna"]).chatgpt,
  });
  assert.equal(await olderOnly.model("chatgpt", "fast", new AbortController().signal), "gpt-5.6-luna");

  // Falls back to models[0] when no Luna model is in the catalog.
  const noLuna = directChatgpt(["gpt-6.2-sol", "gpt-6.1-terra"]);
  const fallbackRunner = new AiRunner({
    setting: (key) => ({ [AI_SETTINGS.provider]: "chatgpt" } as Record<string, unknown>)[key] as never,
    keys, fetch: async () => new Response("{}"), chatgpt: noLuna.chatgpt,
  });
  assert.equal(await fallbackRunner.model("chatgpt", "fast", new AbortController().signal), "gpt-6.2-sol");
  assert.deepEqual((await fallbackRunner.models("chatgpt")).automatic, { fast: "gpt-6.2-sol", smart: "gpt-6.2-sol" });
});
