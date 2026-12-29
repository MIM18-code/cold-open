import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Script } from "@screenplay/engine";

import { listen, type Host } from "../src/main/ai-apps/listener.ts";
import { Connection } from "../src/main/ai-apps/stdio.ts";
import { parseRequest, type Request } from "../src/main/ai-apps/tools.ts";
import { socketPath } from "../src/main/ai-apps/wire.ts";
import { cliArguments } from "../src/main/cli/args.ts";
import { answer, type Actions, stillMatches, type MoveSuggestion, type Suggestion } from "../src/renderer/features/ai-apps/draft.ts";

const script: Script = {
  titlePage: [{ key: "Contact", values: ["hidden contact"] }],
  paragraphs: [
    { id: "0", type: "section", runs: [{ text: "hidden section" }] },
    { id: "1", type: "sceneHeading", sceneId: "a", sceneNumber: "8", runs: [{ text: "INT. HOUSE - NIGHT" }, { text: "hidden note", note: true }] },
    { id: "2", type: "action", runs: [{ text: "The door" }, { text: "hidden note", note: true }, { text: " opens." }] },
    { id: "3", type: "synopsis", runs: [{ text: "hidden plan" }] },
    { id: "4", type: "sceneHeading", runs: [{ text: "EXT. FREIGHT YARD - NIGHT" }] },
    { id: "5", type: "character", runs: [{ text: "IDA" }] },
    { id: "6", type: "dialogue", runs: [{ text: "Close the door." }] },
    { id: "7", type: "note", boneyard: true, runs: [{ text: "hidden text" }] },
    { id: "8", type: "sceneHeading", fdx: { after: [{ name: "OmittedScene", attrs: [], children: [] }] },
      runs: [{ text: "hidden omitted" }] },
  ],
};
const actions: Actions = { readOnly: false, focus: () => assert.fail(), propose: () => assert.fail() };
const change = { paragraphId: "6", before: "Close the door.", after: "Shut the door.", reason: "Keep it short." };
const request: Request = { name: "propose_edit", args: change };
const page = { offset: 0, limit: 40 };

test("mcp loads only as an explicit command and accepts no extra tool arguments", () => {
  assert.deepEqual(cliArguments(["exec", "app", "--user-data-dir=/tmp", "mcp"], false), ["mcp"]);
  assert.equal(cliArguments(["exec", "/a/mcp.screenplay"], true), null);
  assert.equal(parseRequest({ name: "save", args: page }), null);
  assert.equal(parseRequest({ name: "read", args: { path: "a.fdx" } }), null);
  assert.equal(parseRequest({ name: "search", args: { query: "  " } }), null);
  assert.equal(parseRequest({ name: "read", args: { limit: 101 } }), null);
  assert.deepEqual(parseRequest({ name: "read", args: {} }), { name: "read", args: page });
  for (const after of ["", "  ", "Wait.\nOr go.", "a\rb", "a\u2028b", "a".repeat(6001)]) {
    assert.equal(parseRequest({ name: "propose_edit", args: { ...change, after } }), null);
  }
});

test("script reads and literal searches never serialize title, inline notes, omitted text or plans", () => {
  assert.deepEqual(answer(script, { name: "outline", args: { ...page, limit: 1 } }, actions), {
    data: { items: [{ sceneId: "a", paragraphId: "1", number: "8", heading: "INT. HOUSE - NIGHT", paragraphs: 2 }], total: 2, nextOffset: 1 },
  });
  const all = answer(script, { name: "read", args: page }, actions);
  assert.doesNotMatch(JSON.stringify(all), /hidden/);
  assert.deepEqual(answer(script, { name: "search", args: { ...page, query: "DOOR", offset: 1 } }, actions), {
    data: { items: [{ sceneId: "4", paragraphId: "6", text: change.before, type: "dialogue" }], total: 2, nextOffset: null },
  });
  const scene = answer(script, { name: "read", args: { ...page, sceneId: "a" } }, actions);
  assert.match(JSON.stringify(scene), /The door opens/);
  assert.doesNotMatch(JSON.stringify(scene), /FREIGHT/);
  assert.ok("error" in answer(script, { name: "read", args: { ...page, sceneId: "8" } }, actions));
  assert.ok("error" in answer(script, { name: "focus", args: { paragraphId: "7" } }, actions));
});

test("proposals require the current text, a writable draft and a free review slot", () => {
  assert.ok("error" in answer(script, request, { ...actions, readOnly: true }));
  assert.ok("error" in answer(script, request, { ...actions, propose: () => false }));
  for (const [paragraphId, before] of [["6", "An old draft"], ["2", "The door opens."], ["7", "hidden text"]] as const) {
    assert.ok("error" in answer(script, { name: "propose_edit", args: { ...change, paragraphId, before } }, actions));
  }
  const reviews: Suggestion[] = [];
  const result = answer(script, request, { ...actions, propose: value => !("move" in value) && !!reviews.push(value) });
  assert.ok("data" in result);
  const line = script.paragraphs[6]!;
  assert.equal(stillMatches(line, reviews[0]!), true);
  assert.equal(stillMatches({ ...line, type: "action" }, reviews[0]!), false);
  assert.equal(stillMatches({ ...line, runs: [{ text: "Changed." }] }, reviews[0]!), false);
});

test("a scene move waits for the writer and cannot expose hidden headings, notes or targets", () => {
  const draft = { ...script, paragraphs: script.paragraphs.map(p => ({ ...p, sceneNumber: undefined })) };
  const args = { sceneIds: ["4"], beforeSceneId: "a", reason: "Open in the freight yard." };
  const request: Request = { name: "propose_scene_move", args };
  assert.deepEqual(parseRequest(request), request);
  for (const fields of [{ sectionId: "0" }, { sceneIds: [] }, { sceneIds: ["a", 12] }, { reason: "" }])
    assert.equal(parseRequest({ name: request.name, args: { ...args, ...fields } }), null);
  for (const fields of [{ sceneIds: ["4", "4"] }, { sceneIds: ["3"] }, { sceneIds: ["8"] },
    { beforeSceneId: "4" }, { beforeSceneId: "8" }, { beforeSceneId: "0" }]) {
    const reply = answer(draft, { name: request.name, args: { ...args, ...fields } }, actions);
    assert.ok("error" in reply);
    assert.doesNotMatch(JSON.stringify(reply), /hidden/i);
  }
  const never = { ...actions, propose() { throw new Error("unusable suggestion took the review slot"); } };
  assert.ok("error" in answer(script, request, never));
  assert.ok("error" in answer(draft, request, { ...never, readOnly: true }));
  assert.ok("error" in answer(draft, request, { ...never, moveBlock: () => "Unlock Pages first." }));
  assert.ok("error" in answer(draft, { name: "propose_scene_move", args: { ...args, sceneIds: ["a"], beforeSceneId: "4" } }, never));
  assert.ok("error" in answer(draft, request, { ...actions, propose: () => false }));
  const queue: MoveSuggestion[] = [];
  const result = answer(draft, request, { ...actions, propose: value => "move" in value && !!queue.push(value) });
  assert.deepEqual(result, { data: { status: "awaiting_writer" } });
  assert.equal(queue[0]!.before, "1 · INT. HOUSE - NIGHT");
  assert.deepEqual(queue[0]!.headings, ["2 · EXT. FREIGHT YARD - NIGHT"]);
  assert.equal(script.paragraphs[1]!.id, "1");
  assert.equal(queue[0]!.move.script.paragraphs[1]!.id, "4");
});

test("search includes a late literal match and reading one long speech does not split a character", () => {
  const words = "a".repeat(5999) + "🎥" + "b".repeat(5044) + " Wait (here)? " + "z".repeat(7400);
  const draft: Script = { titlePage: [], paragraphs: [{ id: "p", type: "dialogue", runs: [
    { text: words.slice(0, 40) }, { text: "private", note: true }, { text: words.slice(40) },
  ] }] };
  const read = (name: "read" | "search", args: object) => {
    const call = parseRequest({ name, args });
    assert.ok(call);
    const reply = answer(draft, call, actions);
    assert.ok("data" in reply);
    const items = reply.data.items as { text: string; textOffset: number; nextTextOffset: number | null }[];
    assert.equal(items.length, 1);
    return items[0]!;
  };
  const hit = read("search", { query: "WAIT (here)?" });
  assert.match(hit.text, /Wait \(here\)\?/);
  assert.equal(hit.text, words.slice(hit.textOffset, hit.textOffset + hit.text.length));
  const first = read("read", {});
  assert.equal(first.nextTextOffset, 5999);
  let text = first.text, next = first.nextTextOffset as number | null;
  while (next !== null) {
    const part = read("read", { paragraphId: "p", textOffset: next });
    assert.equal(part.textOffset, text.length);
    text += part.text;
    next = part.nextTextOffset;
  }
  assert.equal(text, words);
  for (const args of [{ textOffset: 1 }, { paragraphId: "p", textOffset: -1 }, { paragraphId: "p", offset: 2 }]) {
    assert.equal(parseRequest({ name: "read", args }), null);
  }
  for (const paragraphId of ["0", "7", "8", "unknown"]) {
    assert.ok("error" in answer(script, { name: "read", args: { ...page, paragraphId } }, actions));
  }
});

test("denying the first request cancels the queue without another prompt or sharing a line", async t => {
  const dir = mkdtempSync(join(tmpdir(), "co-mcp-"));
  const connection = new Connection(dir);
  let asked = 0;
  const host: Host = {
    async allow() { asked++; return false; },
    connected() { assert.fail(); },
    async call() { return assert.fail(); },
  };
  const stop = await listen(dir, host);
  t.after(async () => { connection.close(); await stop(); rmSync(dir, { recursive: true, force: true }); });
  const replies = await Promise.all([connection.request("read", {}), connection.request("outline", {}), connection.request("search", { query: "door" })]);
  for (const reply of replies) assert.ok("error" in reply);
  assert.equal(asked, 1);
});

test("a second listener leaves the first one running and closing cancels requests waiting on the writer", async t => {
  const dir = mkdtempSync(join(tmpdir(), "co-mcp-"));
  const connection = new Connection(dir);
  let calls = 0;
  const asked = Promise.withResolvers<void>(), gate = Promise.withResolvers<boolean>();
  const host: Host = {
    allow() { asked.resolve(); return gate.promise; }, connected() {},
    async call() { calls++; return { data: {} }; },
  };
  const stop = await listen(dir, host);
  t.after(async () => { connection.close(); gate.resolve(false); await stop(); rmSync(dir, { recursive: true, force: true }); });
  const one = connection.request("outline", {}), two = connection.request("read", {});
  await asked.promise;
  await assert.rejects(listen(dir, host), /in use/);
  connection.close();
  for (const reply of await Promise.all([one, two, connection.request("outline", {})])) assert.ok("error" in reply);
  assert.equal(calls, 0);
});

test("local requests require approval, use one client and stop immediately when sharing ends", async t => {
  const dir = mkdtempSync(join(tmpdir(), "co-mcp-"));
  const a = new Connection(dir), b = new Connection(dir);
  let allow = false, asked = 0, calls = 0;
  const host: Host = {
    async allow() { asked++; return allow; }, connected() {},
    async call(req) { calls++; return answer(script, req, actions); },
  };
  const stop = await listen(dir, host);
  t.after(() => { a.close(); b.close(); rmSync(dir, { recursive: true, force: true }); });
  try {
    assert.ok("error" in await a.request("outline", {}));
    assert.equal(calls, 0);
    allow = true;
    assert.ok("data" in await a.request("read", { sceneId: "a" }));
    assert.ok("data" in await a.request("outline", {}));
    assert.equal(asked, 2);
    assert.ok("error" in await b.request("read", {}));
    assert.equal(calls, 2);
  } finally { await stop(); }
  assert.ok("error" in await a.request("read", {}));
  assert.equal(calls, 2);
  const file = socketPath(dir);
  writeFileSync(file, "keep");
  await assert.rejects(listen(dir, host), /in use/);
  assert.equal(readFileSync(file, "utf8"), "keep");
});

test("a section ends the previous scene even when the next act starts without a heading", () => {
  const draft: Script = { titlePage: [], paragraphs: [
    ...script.paragraphs.slice(0, 3),
    { id: "second", type: "section", runs: [{ text: "Act Two" }] },
    { id: "prologue", type: "action", runs: [{ text: "A ship goes by." }] },
    ...script.paragraphs.slice(4),
  ] };
  assert.doesNotMatch(JSON.stringify(answer(draft, { name: "read", args: { ...page, sceneId: "a" } }, actions)), /ship/);
  assert.match(JSON.stringify(answer(draft, { name: "read", args: page }, actions)), /ship/);
});
