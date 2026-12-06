// The real thing: macOS `say` speaks a short scene, afconvert makes it 16 kHz WAV, and the real speech
// helper and a local Ollama model turn it into screenplay elements. Skipped, with the reason printed, when
// this Mac has no helper build, no Ollama or no model.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { PROVIDERS, type AiStatus, type ProviderId } from "../src/shared/channels/ai.ts";
import { type FormatRunner } from "../src/main/dictation/ai-formatter.ts";
import { readConfig } from "../src/main/dictation/config.ts";
import { DictationRuntime } from "../src/main/dictation/runtime.ts";
import { EMPTY_CONTEXT, SETTING_KEYS } from "../src/shared/channels/dictation.ts";

const SCENE = "Interior kitchen, night. Maya stands at the sink. Maya says, I can't do this anymore.";
const repoRoot = join(import.meta.dirname, "../../..");

function has(command: string): boolean {
  try {
    execFileSync("which", [command], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

test("a spoken scene becomes a scene heading, action, a cue and dialogue", { timeout: 240_000 }, async (t) => {
  const skip = (reason: string) => {
    console.log(`dictation integration skipped: ${reason}`);
    t.skip(reason);
  };
  if (process.platform !== "darwin") return skip("needs macOS for say and afconvert");
  if (!has("say") || !has("afconvert")) return skip("say or afconvert is missing");
  const runtime = new DictationRuntime({ settings: () => ({}), lookup: { repoRoot, env: process.env } });
  try {
    const { helperPath, exists } = runtime.status();
    if (!exists) return skip(`no speech helper build at ${helperPath}`);
    const check = await runtime.check();
    if (!check.helper.ok) return skip(check.helper.message);
    if (!check.server.ok) return skip(check.server.message);

    const folder = mkdtempSync(join(tmpdir(), "dictation-integration-"));
    try {
      execFileSync("say", ["-o", join(folder, "scene.aiff"), SCENE]);
      execFileSync("afconvert", ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", join(folder, "scene.aiff"), join(folder, "scene.wav")]);
      const audio = new Uint8Array(readFileSync(join(folder, "scene.wav")));

      const prepared = await runtime.prepare();
      console.log(`speech engine ready in ${prepared.speechMs.toFixed(0)} ms${prepared.modelWarning ? `; model warning: ${prepared.modelWarning}` : ""}`);

      // The take's recording goes in a temp folder of its own, so the check below sees only this take: other test
      // runs on the Mac make and remove recordings in the shared temp folder while this one is formatting.
      const stages: string[] = [];
      const sharedTemp = process.env.TMPDIR;
      process.env.TMPDIR = mkdtempSync(join(folder, "temp-"));
      let take, leftovers: string[], recorded: string[] = [];
      try {
        take = await runtime.processAudio({ takeId: 1, audio, context: EMPTY_CONTEXT }, (stage) => {
          if (stage === "saved") recorded = readdirTemp();
          stages.push(stage);
        });
        leftovers = readdirTemp();
      } finally {
        if (sharedTemp === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = sharedTemp;
      }
      console.log(`heard: ${take.transcript}`);
      console.log(take.elements.map((e) => `${e.type}: ${e.text}`).join("\n"));
      console.log(`timings ${JSON.stringify(take.timings)}; diagnostics ${take.diagnostics.map((d) => d.code).join(",") || "none"}`);

      assert.equal(take.error, undefined);
      assert.match(take.transcript, /kitchen/i);
      assert.match(take.transcript, /Maya/i);
      assert.deepEqual(stages, ["saved", "transcribing", "formatting", "done"]);
      const types = take.elements.map((e) => e.type);
      assert.equal(types[0], "sceneHeading");
      assert.ok(types.includes("action"));
      assert.ok(types.includes("character"));
      assert.ok(types.includes("dialogue"));
      assert.match(take.elements[0]!.text, /^INT\. .*KITCHEN.* - NIGHT$/);
      assert.equal(take.elements.find((e) => e.type === "character")?.text, "MAYA");
      assert.match(take.elements.find((e) => e.type === "dialogue")!.text, /anymore/i);
      assert.equal(recorded.length, 1, "the recording was made in the take's own temp folder");
      assert.deepEqual(leftovers, [], "the temporary recording is gone");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  } finally {
    runtime.close();
  }
});

function readdirTemp(): string[] {
  return readdirSync(tmpdir()).filter((name) => name.startsWith("screenplay-dictation-"));
}

function stubRunner(provider: ProviderId, ready: boolean): FormatRunner {
  return {
    provider: () => provider,
    status: async (): Promise<AiStatus> => ({
      encryption: true,
      chatgpt: { available: true, signedIn: provider === "chatgpt" && ready, pending: false },
      active: { provider, model: "", contextChars: 0 },
      providers: PROVIDERS.map((p) => ({ provider: p, ready: p === provider && ready })),
    }),
    start: async () => { throw new Error("not used"); },
    cancel: () => {},
  };
}

test("warmLocal skips Ollama when a cloud provider is active and warms with 30m keep_alive and think: false when local", async () => {
  const realFetch = globalThis.fetch;
  const calls: { url: string; body: any }[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) });
    return new Response(JSON.stringify({ message: { content: "" }, done: true }), { status: 200 });
  }) as typeof fetch;
  try {
    let settings: Record<string, unknown> = {};
    const cloud = stubRunner("chatgpt", true);
    const runtime = new DictationRuntime({ settings: () => settings, lookup: { repoRoot, exists: () => false }, ai: () => cloud });
    try {
      assert.equal(readConfig({}, { repoRoot, exists: () => false }).formatter.ollamaDisableThinking, true);
      // Active cloud provider with formatWith="selected": never touches Ollama.
      assert.equal(await runtime.warmLocal(), false);
      assert.equal(calls.length, 0);

      // Switch to local-only: warms Ollama via /api/chat system prefill with keep_alive="30m" and think=false.
      settings = { [SETTING_KEYS.formatWith]: "local" };
      assert.equal(await runtime.warmLocal(), true);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.url, "http://127.0.0.1:11434/api/chat");
      assert.equal(calls[0]!.body.keep_alive, "30m");
      assert.equal(calls[0]!.body.think, false);
      assert.equal(calls[0]!.body.options.num_ctx, 16384);
      assert.equal(calls[0]!.body.options.num_predict, 1);

      // A second background warm while fresh does not send another request.
      assert.equal(await runtime.warmLocal(), false);
      assert.equal(calls.length, 1);

      // Switching the local model warms the new model.
      settings = { [SETTING_KEYS.formatWith]: "local", [SETTING_KEYS.model]: "gemma4:e4b" };
      assert.equal(await runtime.warmLocal(), true);
      assert.equal(calls.length, 2);
      assert.equal(calls[1]!.body.model, "gemma4:e4b");
    } finally {
      await runtime.close();
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("warmLocal deduplicates concurrent calls and stays out of the way of an active local format", async () => {
  const realFetch = globalThis.fetch;
  let warmCalls = 0;
  let releaseFormat!: () => void;
  const formatStarted = new Promise<void>((resolve) => {
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.options?.num_predict === 1) {
        warmCalls++;
        await new Promise((r) => setTimeout(r, 20));
        return new Response(JSON.stringify({ message: { content: "" }, done: true }), { status: 200 });
      }
      resolve();
      await new Promise<void>((r) => { releaseFormat = r; });
      return new Response(JSON.stringify({
        message: { content: '{"elements":[{"type":"scene_heading","text":"INT. HALLWAY","source_quote":"Interior, hallway.","uncertainty":""}],"omissions":[],"warnings":[]}' },
        done: true, done_reason: "stop",
      }), { status: 200 });
    }) as typeof fetch;
  });
  try {
    const runtime = new DictationRuntime({ settings: () => ({ [SETTING_KEYS.formatWith]: "local" }), lookup: { repoRoot, exists: () => false } });
    try {
      // Concurrent warmLocal calls share one Ollama request.
      const [a, b] = await Promise.all([runtime.warmLocal(), runtime.warmLocal()]);
      assert.equal(a, true);
      assert.equal(b, true);
      assert.equal(warmCalls, 1);

      // Start a real format on a fresh runtime and verify background warm skips while active and stays fresh after.
      const runtime2 = new DictationRuntime({ settings: () => ({ [SETTING_KEYS.formatWith]: "local" }), lookup: { repoRoot, exists: () => false } });
      try {
        const takePromise = runtime2.processText({ takeId: 1, text: "Interior, hallway.", context: EMPTY_CONTEXT }, () => {});
        await formatStarted;
        assert.equal(await runtime2.warmLocal(), false, "does not queue a warm behind an active take");
        assert.equal(warmCalls, 1);
        releaseFormat();
        const take = await takePromise;
        assert.equal(take.error, undefined);
        assert.equal(await runtime2.warmLocal(), false, "format already refreshed Ollama's 30m keep_alive");
        assert.equal(warmCalls, 1);
      } finally {
        await runtime2.close();
      }
    } finally {
      await runtime.close();
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});
