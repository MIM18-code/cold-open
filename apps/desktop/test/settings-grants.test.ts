// Settings a page can write must never reach the main-owned ones (files.*, grants.*), including through the
// object's prototype: "__proto__" is an ordinary-looking key that would otherwise make every lookup inherit it.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { CHANNELS } from "../src/shared/api.ts";
import { AI_SETTINGS } from "../src/shared/channels/ai.ts";
import type { Handler, ServiceContext } from "../src/main/context.ts";
import { register as registerSettings } from "../src/main/services/settings.ts";
import { Settings } from "../src/main/settings-store.ts";

function page(settings: Settings) {
  const handlers = new Map<string, Handler>();
  registerSettings({ handle: (channel: string, handler: Handler) => void handlers.set(channel, handler), settings } as unknown as ServiceContext);
  return (key: unknown, value: unknown) => handlers.get(CHANNELS.settingsSet)!({} as never, key, value);
}

test("a page cannot reach main-owned settings through __proto__", () => {
  const settings = new Settings(join(mkdtempSync(join(tmpdir(), "settings-")), "settings.json"));
  const set = page(settings);
  const forged = { [AI_SETTINGS.backlotPath]: "/Users/someone/Other Film/project.json", "files.recent": ["/etc/hosts"] };
  for (const key of ["__proto__", "constructor", "prototype"]) {
    try {
      set(key, forged);
    } catch {
      // Refusing the key is fine too; what matters is what the main process reads afterwards.
    }
  }
  assert.equal(settings.get(AI_SETTINGS.backlotPath), undefined);
  assert.equal(settings.get("files.recent"), undefined);
  assert.equal(settings.get("toString"), undefined);
  // The store holds even if a caller forgets to check the key.
  settings.set("__proto__", forged);
  assert.equal(settings.get(AI_SETTINGS.backlotPath), undefined);
  assert.equal(settings.get("files.recent"), undefined);
});

test("a settings file with odd keys loads as plain values", () => {
  const file = join(mkdtempSync(join(tmpdir(), "settings-")), "settings.json");
  writeFileSync(file, JSON.stringify({ "editor.zoom": 1.2, ["__proto__"]: { "grants.speechHelper": "/tmp/x" } }));
  const settings = new Settings(file);
  assert.equal(settings.get("editor.zoom"), 1.2);
  assert.equal(settings.get("grants.speechHelper"), undefined);
  settings.set("editor.zoom", 1.5);
  assert.equal(JSON.parse(readFileSync(file, "utf8"))["editor.zoom"], 1.5);
});

test("settings:set refuses keys that are not strings, and main-owned prefixes", () => {
  const settings = new Settings(join(mkdtempSync(join(tmpdir(), "settings-")), "settings.json"));
  const set = page(settings);
  assert.throws(() => set(42, "x"));
  assert.throws(() => set("grants.speechHelper", "/tmp/x"), /managed by the app/);
  assert.throws(() => set("files.recent", ["/etc/hosts"]), /managed by the app/);
  assert.throws(() => set("phone.port", 8080), /managed by the app/);
  set("editor.zoom", 2);
  assert.equal(settings.get("editor.zoom"), 2);
});

test("a value that cannot be saved changes nothing and does not block later settings", () => {
  const dir = mkdtempSync(join(tmpdir(), "settings-"));
  const settings = new Settings(join(dir, "settings.json"));
  const heard: string[] = [];
  settings.onChange((key) => heard.push(key));
  settings.set("a", 1);
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  // Structured clone carries both of these over IPC; JSON holds neither.
  assert.throws(() => settings.set("ai.x", 10n));
  assert.throws(() => settings.set("c", cycle));
  assert.equal(settings.get("ai.x"), undefined);
  settings.set("b", 2);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")), { a: 1, b: 2 });
  assert.deepEqual(heard, ["a", "b"]);

  // A write that fails leaves memory as it was on disk.
  writeFileSync(join(dir, "blocker"), "");
  const unwritable = new Settings(join(dir, "blocker", "settings.json"));
  assert.throws(() => unwritable.set("a", 1));
  assert.equal(unwritable.get("a"), undefined);
});

const place = "workspace.position." + "a".repeat(64);
const other = "workspace.position." + "b".repeat(64);

test("remembering the writing place leaves settings responsive and preserves concurrent changes", async t => {
  const dir = mkdtempSync(join(tmpdir(), "writing-place-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "settings.json");
  const first = { paragraphId: "dock", offset: 3, scrollTop: 500, at: 1234 };
  const last = { ...first, offset: 4 };
  writeFileSync(file, JSON.stringify({ "editor.zoom": 1, [place]: first, [other]: last }));
  const settings = new Settings(file);
  const set = page(settings);
  const notices: unknown[] = [];
  settings.onChange((key, value) => notices.push([key, value]));
  const moving = set(place, last);
  assert.ok(moving instanceof Promise);
  assert.deepEqual(settings.get(place), first);
  assert.deepEqual(notices, []);
  set("editor.zoom", 2);
  settings.set("grants.helper", "chosen");
  assert.equal(settings.get("editor.zoom"), 2);
  assert.deepEqual(new Settings(file).get(other), last);
  await moving;
  assert.deepEqual(notices, [["editor.zoom", 2], ["grants.helper", "chosen"], [place, last]]);
  assert.deepEqual(new Settings(file).all(), settings.all());
  assert.deepEqual(settings.get(place), last);
  assert.equal(settings.get("grants.helper"), "chosen");
  // The two windows can both move before the previous save finishes.
  const requests = [set(place, first), set(other, null), set(place, last)];
  await settings.flushPositions();
  assert.deepEqual(settings.get(place), last);
  assert.equal(settings.get(other), undefined);
  await Promise.all(requests);
  assert.deepEqual(new Settings(file).all(), settings.all());
  set("editor.zoom", 3);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { "editor.zoom": 3, "grants.helper": "chosen" });
  assert.deepEqual(new Settings(file).all(), settings.all());
});

test("the notes tray's minute-by-minute time is saved without blocking, and an older one is kept", async t => {
  const dir = mkdtempSync(join(tmpdir(), "notes-seen-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "settings.json");
  const since = "notes.since." + "c".repeat(32), older = "notes.since." + "d".repeat(32);
  writeFileSync(file, JSON.stringify({ [since]: { seenAt: 1 }, [older]: { seenAt: 2 }, [place]: 3 }));
  const before = readFileSync(file, "utf8");
  const settings = new Settings(file), set = page(settings);
  const saving = set(since, { seenAt: 9 });
  assert.ok(saving instanceof Promise);
  await saving;
  assert.equal(readFileSync(file, "utf8"), before, "settings.json is left alone");
  assert.deepEqual(new Settings(file).all(), { [since]: { seenAt: 9 }, [older]: { seenAt: 2 }, [place]: 3 });
});

test("a failed position write leaves the old place and does not block the next window", async t => {
  const dir = mkdtempSync(join(tmpdir(), "writing-place-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "settings.json");
  const positions = join(dir, "workspace-positions.json");
  writeFileSync(file, JSON.stringify({ [place]: 1 }));
  const settings = new Settings(file), set = page(settings);
  const notices: unknown[] = [];
  settings.onChange((key, value) => notices.push([key, value]));
  mkdirSync(positions);
  await assert.rejects(async () => set(place, 2));
  assert.equal(settings.get(place), 1);
  assert.deepEqual(notices, []);
  assert.deepEqual(readdirSync(dir).sort(), ["settings.json", "workspace-positions.json"]);
  rmdirSync(positions);
  const bad = set(place, 1n);
  const following = set(other, 3);
  await assert.rejects(async () => bad);
  await following;
  assert.deepEqual(notices, [[other, 3]]);
  assert.deepEqual(new Settings(file).all(), { [place]: 1, [other]: 3 });
});

test("the position file can supply only saved places, even when it contains main-owned keys", t => {
  const dir = mkdtempSync(join(tmpdir(), "writing-place-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "settings.json");
  writeFileSync(file, JSON.stringify({ "grants.helper": "chosen", [place]: "legacy" }));
  writeFileSync(join(dir, "workspace-positions.json"), JSON.stringify({
    [other]: 12, "files.recent": ["/example"], "grants.helper": "other", ["__proto__"]: { test: true },
    "workspace.position.unrelated": "no", "workspace.restorePosition": false,
  }));
  const settings = new Settings(file);
  assert.deepEqual(settings.all(), { "grants.helper": "chosen", [other]: 12 });
  assert.equal(settings.get("test"), undefined);
  assert.equal(settings.get(place), undefined);
});
