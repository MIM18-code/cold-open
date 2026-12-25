import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { LocalFormatter, ProviderError, buildMessages, contextWindow, localEndpoint } from "../src/formatter.ts";

const fixture = JSON.parse(readFileSync(new URL("./parity/messages.json", import.meta.url), "utf8"));

// Writers Block's instructions are the start of ours, which add rules for longer speeches, pronouns and headings.
test("the take's message is byte-identical to Writers Block's", () => {
  const messages = buildMessages(fixture.transcript, fixture.context);
  assert.deepEqual(messages.map((m) => m.role), ["system", "user"]);
  assert.deepEqual(messages[1], fixture.messages[1]);
  assert.equal(contextWindow(messages, 6000), fixture.window);
});

test("endpoints stay on loopback", () => {
  assert.equal(localEndpoint("http://localhost:11434/"), "http://127.0.0.1:11434");
  assert.throws(() => localEndpoint("https://api.example.com/v1"), ProviderError);
  assert.throws(() => localEndpoint("http://user:pw@127.0.0.1:1234"), ProviderError);
});

test("one repair request, then a saved-transcript failure", async () => {
  const transcript = "Maya waits.";
  const replies = [
    { message: { content: '{"elements":[{"type":"action","text":"Maya waits.","source_quote":"Maya sits.","uncertainty":""}],"omissions":[],"warnings":[]}' }, done: true },
    { message: { content: '{"elements":[{"type":"action","text":"Maya waits.","source_quote":"Maya waits.","uncertainty":""}],"omissions":[],"warnings":[]}' }, done: true },
  ];
  const bodies: any[] = [];
  const fake = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(replies.shift()), { status: 200 });
  }) as typeof fetch;
  const formatter = new LocalFormatter({ provider: "ollama", endpoint: "http://127.0.0.1:11434", model: "qwen3.5:4b", localServerConfirmed: true }, fake);
  const proposal = await formatter.format(transcript, {});
  assert.equal(proposal.elements[0]!.source_quote, "Maya waits.");
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1].messages.at(-1).role, "user");
  assert.equal(bodies[0].options.num_ctx, 16384);
});

test("two drafts that don't match the transcript fail in plain words, with the details kept for the model", async () => {
  const wrong = { message: { content: '{"elements":[{"type":"action","text":"Maya waits.","source_quote":"Maya sits.","uncertainty":""}],"omissions":[],"warnings":[]}' }, done: true };
  const bodies: any[] = [];
  const fake = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(wrong), { status: 200 });
  }) as typeof fetch;
  const formatter = new LocalFormatter({ provider: "ollama", endpoint: "http://127.0.0.1:11434", model: "qwen3.5:4b", localServerConfirmed: true }, fake);
  await assert.rejects(formatter.format("Maya waits.", {}), (error: Error) => {
    assert.ok(error instanceof ProviderError);
    assert.equal(error.message, "The local model's draft didn't match your original text. Cold Open kept your words.");
    return true;
  });
  // The retry still tells the model exactly what to repair.
  assert.match(bodies[1].messages.at(-1).content, /source_quote must be an exact substring/);
});

test("cloud-tagged models are refused before any request", async () => {
  const formatter = new LocalFormatter({ provider: "ollama", endpoint: "http://127.0.0.1:11434", model: "gpt-oss:120b-cloud", localServerConfirmed: true },
    (() => assert.fail("no request")) as unknown as typeof fetch);
  await assert.rejects(formatter.format("Maya waits.", {}), /Cloud-tagged/);
});

test("warm prefills the system prompt with a 30m keep_alive and matching context window", async () => {
  const calls: { url: string; body: any }[] = [];
  const fake = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({ message: { content: "" }, done: true }), { status: 200 });
  }) as typeof fetch;
  const formatter = new LocalFormatter({
    provider: "ollama", endpoint: "http://127.0.0.1:11434", model: "qwen3.5:4b", localServerConfirmed: true, ollamaDisableThinking: true,
  }, fake);
  assert.equal(await formatter.warm(), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "http://127.0.0.1:11434/api/chat");
  assert.equal(calls[0]!.body.keep_alive, "30m");
  assert.equal(calls[0]!.body.think, false);
  assert.equal(calls[0]!.body.options.num_ctx, 16384);
  assert.equal(calls[0]!.body.options.num_predict, 1);
  assert.equal(calls[0]!.body.messages[0].role, "system");
  assert.equal(calls[0]!.body.messages[0].content, buildMessages("", {})[0]!.content);
  assert.deepEqual(calls[0]!.body.messages[1], { role: "user", content: "" });
});

test("warm falls back to /api/generate with 30m keep_alive on HTTP 400 and skips non-ollama servers", async () => {
  const calls: { url: string; body: any }[] = [];
  const fake = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    if (url.endsWith("/api/chat")) return new Response("bad request", { status: 400 });
    return new Response(JSON.stringify({ done: true }), { status: 200 });
  }) as typeof fetch;
  const ollama = new LocalFormatter({
    provider: "ollama", endpoint: "http://127.0.0.1:11434", model: "qwen3.5:4b", localServerConfirmed: true, ollamaDisableThinking: true,
  }, fake);
  assert.equal(await ollama.warm(), true);
  assert.deepEqual(calls.map((c) => c.url), ["http://127.0.0.1:11434/api/chat", "http://127.0.0.1:11434/api/generate"]);
  assert.equal(calls[1]!.body.keep_alive, "30m");
  assert.equal(calls[1]!.body.options.num_ctx, 16384);

  const compatible = new LocalFormatter({
    provider: "compatible", endpoint: "http://127.0.0.1:1234/v1", model: "qwen3.5:4b", localServerConfirmed: true,
  }, (() => assert.fail("no request")) as unknown as typeof fetch);
  assert.equal(await compatible.warm(), false);
});

test("complete retries once without think if an older Ollama rejects think: false", async () => {
  const bodies: any[] = [];
  const fake = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    bodies.push(body);
    if (body.think === false) return new Response('{"error":"model does not support thinking"}', { status: 400 });
    return new Response(JSON.stringify({
      message: { content: '{"elements":[{"type":"action","text":"Maya waits.","source_quote":"Maya waits.","uncertainty":""}],"omissions":[],"warnings":[]}' },
      done: true,
    }), { status: 200 });
  }) as typeof fetch;
  const formatter = new LocalFormatter({
    provider: "ollama", endpoint: "http://127.0.0.1:11434", model: "llama3.2", localServerConfirmed: true, ollamaDisableThinking: true,
  }, fake);
  const proposal = await formatter.format("Maya waits.", {});
  assert.equal(proposal.elements[0]!.text, "Maya waits.");
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].think, false);
  assert.equal("think" in bodies[1], false);
  assert.equal(bodies[0].keep_alive, "30m");
});
