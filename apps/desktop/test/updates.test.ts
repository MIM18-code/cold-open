// The update check: which releases count, what is taken from GitHub's answer, and when it asks. No network: every
// request goes to a function written here.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { Handler, ServiceContext } from "../src/main/context.ts";
import { register as registerSettings } from "../src/main/services/settings.ts";
import { Settings } from "../src/main/settings-store.ts";
import { UpdateChecker, type UpdateCheckerDeps } from "../src/main/updates/checker.ts";
import { compareVersions, fetchNewestRelease, isVersion, MAX_RESPONSE_BYTES, newestRelease, releaseTitle, releaseUrl } from "../src/main/updates/releases.ts";
import { CHANNELS } from "../src/shared/api.ts";

const release = (tag_name: unknown, extra: object = {}) => ({ tag_name, draft: false, prerelease: false, name: `Cold Open ${String(tag_name).slice(1)}`, ...extra });
const answer = (body: unknown, init?: ResponseInit) => async () => new Response(typeof body === "string" ? body : JSON.stringify(body), init);
const DAY = 24 * 60 * 60 * 1000;

function checker(options: Partial<UpdateCheckerDeps> & { list?: unknown } = {}) {
  const settings = new Settings(join(mkdtempSync(join(tmpdir(), "updates-")), "settings.json"));
  const seen: unknown[] = [];
  let requests = 0;
  const reply = options.request ?? answer(options.list ?? [release("v0.1.0-beta.43")]);
  const deps: UpdateCheckerDeps = {
    current: "0.1.0-beta.42", settings, homebrew: () => false, changed: (notice) => seen.push(notice?.version ?? null), ...options,
    request: ((...args: Parameters<typeof fetch>) => { requests++; return reply(...args); }) as typeof fetch,
  };
  return { updates: new UpdateChecker(deps), deps, settings, seen, requests: () => requests };
}

test("versions compare by number, and a finished version follows its betas", () => {
  const order = ["0.1.0-beta.9", "0.1.0-beta.42", "0.1.0-beta.100", "0.1.0", "0.1.1-beta.1", "0.2.0", "0.10.0", "1.0.0-beta.1", "1.0.0"];
  for (let i = 0; i < order.length; i++) for (let j = 0; j < order.length; j++) {
    assert.equal(Math.sign(compareVersions(order[i]!, order[j]!)), Math.sign(i - j), `${order[i]} and ${order[j]}`);
  }
});

test("only the exact version shape is accepted", () => {
  for (const good of ["0.1.0", "0.1.0-beta.42", "12.3.4"]) assert(isVersion(good), good);
  for (const bad of ["", "v0.1.0", "0.1", "0.1.0-beta", "0.1.0-beta.", "0.1.0-beta.38-windows.1", "0.1.0-rc.1", "0.1.0-beta.042", "00.1.0",
    "0.1.0\n", " 0.1.0", "0.1.0/../../evil", "0.1.0-beta.1?x=1", "0.1.0-beta.99999999999999999999", 1, null, undefined, {}]) {
    assert(!isVersion(bad), JSON.stringify(bad));
  }
});

test("the newest release is the highest version, not the first, a draft or a Windows preview", () => {
  assert.equal(newestRelease([
    release("v0.1.0-beta.9"), release("v0.1.0-beta.42"), release("v0.1.0-beta.41"),
    release("v0.1.0-beta.60", { draft: true }), release("v0.1.0-beta.61", { draft: undefined }),
    release("v0.1.0-beta.50-windows.1", { prerelease: true }), release("0.1.0-beta.70"), release("nightly"), release(7), null, "x",
  ])?.version, "0.1.0-beta.42");
  // A beta marked as a prerelease on GitHub still counts: every release so far is a beta.
  assert.equal(newestRelease([release("v0.1.0-beta.43", { prerelease: true })])?.version, "0.1.0-beta.43");
  assert.equal(newestRelease([]), null);
  assert.throws(() => newestRelease({ message: "Not Found" }));
});

test("the download address comes from the version alone", () => {
  assert.equal(releaseUrl("0.1.0-beta.43"), "https://github.com/MIM18-code/cold-open/releases/tag/v0.1.0-beta.43");
  assert.equal(releaseUrl("0.1.0/../../../evil"), "https://mindinmotionsoftware.com/cold-open/");
  const found = newestRelease([release("v0.1.0-beta.43", { html_url: "https://evil.example/", body: "<script>", name: "Cold Open 0.1.0 beta 43" })]);
  assert.deepEqual(found, { version: "0.1.0-beta.43" });
});

test("a release name is shown only when it is short plain text that adds something", () => {
  const version = "0.1.0-beta.43";
  assert.equal(releaseTitle("Shortcut recorder and templates", version), "Shortcut recorder and templates");
  assert.equal(releaseTitle("Cold Open 0.1.0 beta 43", version), undefined);
  for (const bad of ["<b>Hi</b>", "[Get it](https://evil.example)", "https://evil.example", "a\nb", "abc\u202Edef", "x".repeat(81), "", 4]) {
    assert.equal(releaseTitle(bad, version), undefined, String(bad));
  }
});

test("the request is one HTTPS GET with a generic name, no cookies and no redirects", async () => {
  let url = "", init: RequestInit = {};
  await fetchNewestRelease((async (input: string, options: RequestInit) => {
    url = input; init = options;
    return new Response(JSON.stringify([release("v0.1.0-beta.43")]));
  }) as unknown as typeof fetch);
  assert.equal(url, "https://api.github.com/repos/MIM18-code/cold-open/releases?per_page=10");
  assert.deepEqual(init.headers, { "User-Agent": "Cold-Open", Accept: "application/vnd.github+json" });
  assert.equal(init.credentials, "omit");
  assert.equal(init.redirect, "error");
  assert.equal(init.method ?? "GET", "GET");
  assert(init.signal instanceof AbortSignal);
});

test("a refused, broken or oversized answer fails, and an oversized one stops downloading", async () => {
  await assert.rejects(fetchNewestRelease(answer("no", { status: 403 }) as typeof fetch));
  await assert.rejects(fetchNewestRelease(answer("<html>") as typeof fetch));
  let sent = 0, cancelled = false;
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) { sent += 65536; controller.enqueue(new Uint8Array(65536).fill(32)); },
    cancel() { cancelled = true; },
  });
  await assert.rejects(fetchNewestRelease((async () => new Response(endless)) as typeof fetch), /too large/);
  assert(cancelled);
  assert(sent < MAX_RESPONSE_BYTES * 2);
});

test("a manual check reports a newer version, the current one, or a failure", async () => {
  const newer = checker({ homebrew: () => true });
  assert.deepEqual(await newer.updates.check(), {
    status: "available", current: "0.1.0 beta 42", update: { version: "0.1.0-beta.43", label: "0.1.0 beta 43", homebrew: true },
  });
  assert.deepEqual(newer.seen, ["0.1.0-beta.43"]);
  assert.equal(newer.updates.downloadUrl(), "https://github.com/MIM18-code/cold-open/releases/tag/v0.1.0-beta.43");
  // Running something newer than the last release (a release candidate on the owner's Mac) is up to date.
  assert.deepEqual(await checker({ current: "0.1.0-beta.44" }).updates.check(), { status: "current", current: "0.1.0 beta 44" });
  assert.deepEqual(await checker({ list: [release("v0.1.0-beta.42")] }).updates.check(), { status: "current", current: "0.1.0 beta 42" });
  assert.deepEqual(await checker({ request: (() => Promise.reject(new Error("offline"))) as typeof fetch }).updates.check(), { status: "failed" });
  assert.deepEqual(await checker({ list: [] }).updates.check(), { status: "failed" });
});

test("two checks at once share one request", async () => {
  const c = checker();
  await Promise.all([c.updates.check(), c.updates.check()]);
  assert.equal(c.requests(), 1);
});

test("the unattended check runs at most once a day and not when turned off", async () => {
  let now = 1_000_000_000_000;
  const c = checker({ now: () => now });
  assert.equal(await c.updates.checkIfDue(), true);
  now += DAY - 1;
  assert.equal(await c.updates.checkIfDue(), false);
  now += 1;
  assert.equal(await c.updates.checkIfDue(), true);
  assert.equal(c.requests(), 2);
  // The clock was set back a year: check rather than wait for the year to pass.
  now -= 365 * DAY;
  assert.equal(await c.updates.checkIfDue(), true);
  c.settings.set("updates.automatic", false);
  now += 10 * DAY;
  assert.equal(await c.updates.checkIfDue(), false);
  assert.equal(c.requests(), 3);
  // A failed check is silent, keeps what was known, and still counts for the day.
  const offline = checker({ now: () => now, request: (() => Promise.reject(new Error("offline"))) as typeof fetch });
  assert.equal(await offline.updates.checkIfDue(), true);
  assert.equal(await offline.updates.checkIfDue(), false);
  assert.deepEqual(offline.seen, []);
});

test("the notice survives a restart, goes away once updated, and ignores damaged settings", async () => {
  const c = checker();
  await c.updates.check();
  assert.equal(new UpdateChecker(c.deps).state().update?.version, "0.1.0-beta.43");
  assert.equal(new UpdateChecker({ ...c.deps, current: "0.1.0-beta.43" }).state().update, null);
  for (const bad of [{ version: "../../evil" }, "0.1.0-beta.43", [], { version: "0.1.0-beta.43", title: "<b>x</b>" }]) {
    c.settings.set("updateCheck.found", bad);
    const { update } = new UpdateChecker(c.deps).state();
    assert.equal(update?.title, undefined);
    if ((bad as { version?: string }).version !== "0.1.0-beta.43") assert.equal(update, null);
  }
});

test("Skip This Version hides that version only, and a manual check still reports it", async () => {
  const c = checker();
  await c.updates.check();
  c.updates.skip("0.1.0-beta.99");
  assert.equal(c.updates.state().update?.version, "0.1.0-beta.43");
  c.updates.skip("0.1.0-beta.43");
  assert.equal(c.updates.state().update, null);
  assert.deepEqual(c.seen, ["0.1.0-beta.43", null]);
  assert.equal((await c.updates.check()).status, "available");
  assert.equal(c.updates.state().update, null);
  const next = new UpdateChecker({ ...c.deps, request: answer([release("v0.1.0-beta.44")]) as typeof fetch });
  await next.check();
  assert.equal(next.state().update?.version, "0.1.0-beta.44");
});

test("a page cannot write what the check found, only whether it runs", () => {
  const settings = new Settings(join(mkdtempSync(join(tmpdir(), "updates-")), "settings.json"));
  const handlers = new Map<string, Handler>();
  registerSettings({ handle: (channel: string, handler: Handler) => void handlers.set(channel, handler), settings } as unknown as ServiceContext);
  const set = (key: string, value: unknown) => handlers.get(CHANNELS.settingsSet)!({} as never, key, value);
  assert.throws(() => set("updateCheck.found", { version: "9.9.9" }));
  set("updates.automatic", false);
  assert.equal(settings.get("updates.automatic"), false);
});

test("the command line never loads the update check", () => {
  // `Cold Open export …` loads cli/run.ts instead of index.ts, so nothing it imports may reach the service.
  const root = join(import.meta.dirname, "../src/main");
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const [, path] of readFileSync(file, "utf8").matchAll(/(?:from|import)\s*\(?\s*"(\.{1,2}\/[^"]+\.tsx?)"/g)) visit(join(file, "..", path!));
  };
  visit(join(root, "cli/run.ts"));
  assert(seen.size > 5);
  const updates = readdirSync(join(root, "updates")).map((name) => join(root, "updates", name));
  for (const file of [...updates, join(root, "services/updates.ts")]) assert(!seen.has(file), file);
});
