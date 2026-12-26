import test from "node:test";
import assert from "node:assert/strict";
import { reviewForChange } from "../src/shared/channels/backlot.ts";
import { productionSnapshot, backlotChanges } from "@screenplay/engine";
import { productionState } from "../src/main/ai/backlot.ts";

test("production flags use imported paragraph IDs and issued day breaks, including trailing scheduled strips", () => {
  const result = productionState({ id: "project", script: { scenes: [
    { id: "production-a", scriptKey: { paragraphId: "heading-a" } },
    { id: "production-b", scriptKey: { paragraphId: "heading-b" } },
    { id: "production-c" },
  ] }, schedule: { items: [
    { kind: "strip", sceneId: "production-a" }, { kind: "dayBreak", id: "day-a" },
    { kind: "strip", sceneId: "production-b" },
  ] }, callSheets: [{ dayBreakId: "day-a", issues: [{ issuedAt: "2026-11-01" }] }] });
  assert.deepEqual(result.scenes, [
    { sceneId: "production-a", headingId: "heading-a", scheduled: true, issuedCallSheet: true },
    { sceneId: "production-b", headingId: "heading-b", scheduled: true, issuedCallSheet: false },
    { sceneId: "production-c", scheduled: false, issuedCallSheet: false },
  ]);
  assert.deepEqual(productionState({ id: "p", script: { scenes: [{ id: "a" }] }, callSheets: [{ dayBreakId: "day", issues: [] }] }).scenes,
    [{ sceneId: "a", scheduled: false, issuedCallSheet: false }]);
  assert.throws(() => productionState({}), /not a Backlot/);
});

test("review flags retain the original heading identity after an omission replaces it", () => {
  const old = productionSnapshot({ titlePage: [], paragraphs: [{ id: "old-heading", sceneId: "stable-scene", type: "sceneHeading", runs: [{ text: "INT. ROOM - DAY" }] }] });
  const current = structuredClone(old);
  current.scenes[0]!.headingId = "omission-heading";
  current.scenes[0]!.omitted = true;
  const change = backlotChanges({ ...old, sentAt: "2026-11-01", projectId: "project" }, current).scenes[0]!;
  assert.deepEqual(reviewForChange({ projectId: "project", scenes: [{ sceneId: "production-scene", headingId: "old-heading", scheduled: true, issuedCallSheet: true }] }, change),
    { scheduled: true, issuedCallSheet: true, needsBacklotReview: true });
});

for (const number of ["2", "2A", "", undefined]) test(`review flags follow an explicit match for incoming scene ${number || "without a number"}`, () => {
  const current = productionSnapshot({ titlePage: [], paragraphs: [{ id: "incoming-heading", sceneId: "incoming-scene", sceneNumber: number,
    type: "sceneHeading", runs: [{ text: "INT. ROOM - DAY" }] }] });
  const change = backlotChanges(null, current).scenes[0]!;
  const state = { projectId: "project", scenes: [{ sceneId: "scheduled-scene", headingId: "different-heading", scheduled: true, issuedCallSheet: true }] };
  assert.deepEqual(reviewForChange(state, change, [{ incomingNumber: number || "1", action: "match", sceneId: "scheduled-scene" }]),
    { scheduled: true, issuedCallSheet: true, needsBacklotReview: true });
  assert.deepEqual(reviewForChange(state, change, [{ incomingNumber: number || "1", action: "new" }]),
    { scheduled: false, issuedCallSheet: false, needsBacklotReview: false });
});

import { readFile, mkdtemp, mkdir, writeFile, rm, realpath } from "node:fs/promises";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as client from "../src/main/backlot/client.ts";
import { backlotService, projectGrant, testScript } from "./backlot-service-harness.ts";

const fixture = new URL("./fixtures/backlot-production-state-v1/", import.meta.url);
const fixtureProject = async () => JSON.parse(await readFile(new URL("project.json", fixture), "utf8"));
const fixtureExpected = async () => JSON.parse(await readFile(new URL("expected.json", fixture), "utf8"));
/** expected.json in the shape Cold Open's review reads. */
const asReviewState = (expected: any) => ({ projectId: expected.projectId, scenes: expected.scenes.map((s: any) => ({
  sceneId: s.sceneId, ...(s.headingId !== undefined ? { headingId: s.headingId } : {}), scheduled: s.scheduled, issuedCallSheet: s.issuedCallSheet })) });

test("the shared fixture gives the same flags from Backlot's endpoint and from Cold Open's own read of the project file", async () => {
  const expected = await fixtureExpected(), wanted = asReviewState(expected);
  const served = client.readProductionStateV1({ ...expected, computedAt: "2026-12-03T17:04:11.512Z" });
  assert.deepEqual(served, { state: wanted, revision: 418 });
  assert.deepEqual(productionState(await fixtureProject()), wanted);
  // The split part 16A carries 16's heading id and its own flags; omitted 18 has a strip but is never scheduled.
  const byNumber = new Map(expected.scenes.map((s: any) => [s.number, s]));
  assert.equal((byNumber.get("16A") as any).headingId, (byNumber.get("16") as any).headingId);
  assert.equal(served.state.scenes.find(s => s.sceneId.endsWith("018"))!.scheduled, false);
});

test("a production state reply in any other shape is refused whole", () => {
  const good = { contract: "backlot.production-state/1", projectId: "p", revision: 1, scenes: [{ sceneId: "a", scheduled: true, issuedCallSheet: false }] };
  assert.equal(client.readProductionStateV1(good).state.scenes.length, 1);
  for (const bad of [{ ...good, contract: "backlot.production-state/2" }, { ...good, revision: 1.5 }, { ...good, scenes: [{ sceneId: "a", scheduled: "yes", issuedCallSheet: false }] },
    { ...good, scenes: [{ sceneId: "a", headingId: 7, scheduled: true, issuedCallSheet: false }] }, { ...good, scenes: new Array(1) },
    { ...good, scenes: Array.from({ length: 10001 }, (_, i) => ({ sceneId: `s${i}`, scheduled: false, issuedCallSheet: false })) }])
    assert.throws(() => client.readProductionStateV1(bad), /cannot read/);
});

/** A temporary home with a project and its run file, the real client, and fetch and process.kill answered by the test. */
async function chosenProject(t: any, health: (project: string) => unknown, routes: Record<string, unknown> = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "backlot-chosen-"))), home = process.env.HOME;
  process.env.HOME = dir;
  t.after(async () => { process.env.HOME = home; await rm(dir, { recursive: true, force: true }); });
  const project = join(dir, "Film", "project.json");
  await mkdir(join(dir, "Film"));
  await writeFile(project, await readFile(new URL("project.json", fixture)));
  const seen: string[] = [], bearers: string[] = [];
  t.mock.method(process, "kill", () => true);
  t.mock.method(globalThis, "fetch", async (input: any, init: any) => {
    const url = new URL(String(input));
    seen.push(url.pathname + url.search);
    bearers.push(`${url.port} ${init?.headers?.authorization ?? ""}`);
    if (url.pathname === "/health") return Response.json(health(project));
    const value = routes[url.pathname + url.search];
    return value === undefined ? Response.json({ message: "Not found." }, { status: 404 }) : Response.json(value);
  });
  const writeRun = async (token = "a".repeat(32), url = "http://127.0.0.1:4777") => {
    await mkdir(join(dir, ".backlot", "run"), { recursive: true });
    await writeFile(client.runFileFor(project, dir), JSON.stringify({ project, url, token, pid: 4242 }));
  };
  const handlers = await backlotService({ client: { ...client }, settings: projectGrant(project, (await fixtureExpected()).projectId),
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [project] }) } });
  // Through JSON, as IPC carries it (the handler's objects come from another realm).
  const read = async () => {
    const { projectTitle, linkedProjectId, ...state } = JSON.parse(JSON.stringify(await handlers.get("backlot:production-state")!({ sender: { id: 1 } }, testScript)));
    assert.equal(linkedProjectId, (await fixtureExpected()).projectId);
    return state;
  };
  return { dir, project, seen, bearers, writeRun, read, handlers };
}
const contract = (projectId: string, serves: Record<string, number> = { productionState: 1, projectPath: 1 }) =>
  ({ api: 2, app: "backlot", appVersion: "0.8.0", formatVersion: 14, projectId, accepts: { breakdownImport: { planToken: 1, productionChanges: 1 } }, serves, awareness: { production: 1 }, sharing: "off" });

test("a chosen project's running Backlot with a contract is asked for its production state, and the file is not read", async (t) => {
  const expected = await fixtureExpected();
  const opened: string[] = [];
  const open = fs.promises.open;
  t.mock.method(fs.promises, "open", (path: any, ...rest: any[]) => { opened.push(String(path)); return (open as any)(path, ...rest); });
  syncBuiltinESMExports();
  t.after(() => syncBuiltinESMExports());
  const f = await chosenProject(t, project => ({ ok: true, pid: 4242, project, revision: 418, title: "Harbor Lights", contract: contract(expected.projectId) }), { "/production-state": { ...expected, computedAt: "2026-12-03T17:04:11.512Z" } });
  await f.writeRun();
  const result = await f.read();
  assert.deepEqual(result, { source: "service", state: asReviewState(expected), revision: 418 });
  assert.ok(!opened.includes(f.project), opened.join(", "));
});

test("an api 1 Backlot has its project file read, and a closed Backlot's file is read when its format is known", async (t) => {
  let withContract = false;
  const f = await chosenProject(t, project => ({ ok: true, pid: 4242, project, title: "Harbor Lights", ...(withContract ? { contract: { api: 9 } } : {}) }));
  const wanted = asReviewState(await fixtureExpected());
  // Backlot closed, a format-14 file: today's behaviour, labelled as the project file.
  assert.deepEqual(await f.read(), { source: "file", state: wanted, closed: true });
  await f.writeRun();
  assert.deepEqual(await f.read(), { source: "file", state: wanted });
  assert.ok(!f.seen.includes("/production-state"));
  withContract = true;
  assert.deepEqual(await f.read(), { source: "none", reason: "newer-backlot", message: "This version of Backlot is newer than Cold Open supports. Update Cold Open." });
});

test("a closed Backlot whose file this Cold Open cannot read is reported as not running, by the title it last gave", async (t) => {
  const f = await chosenProject(t, project => ({ ok: true, pid: 4242, project, title: "Harbor Lights" }));
  await writeFile(f.project, JSON.stringify({ ...(await fixtureProject()), formatVersion: 15 }));
  assert.deepEqual(await f.read(), { source: "none", reason: "not-running", message: "Backlot isn’t running. Open this project in Backlot to check schedule impacts." });
  await f.writeRun();
  await f.read();
  await rm(client.runFileFor(f.project, f.dir));
  assert.deepEqual(await f.read(), { source: "none", reason: "not-running", message: "Backlot isn’t running. Open “Harbor Lights” in Backlot to check schedule impacts." });
});

test("a production state is bound to the project and revision /health reported, without contradictions or repeated scenes", () => {
  const good = { contract: "backlot.production-state/1", projectId: "p", revision: 7, scenes: [
    { sceneId: "a", headingId: "h", scheduled: true, issuedCallSheet: true }, { sceneId: "a2", headingId: "h", scheduled: true, issuedCallSheet: false },
    { sceneId: "b", omitted: true, scheduled: false, issuedCallSheet: false }] };
  assert.equal(client.readProductionStateV1(good, { projectId: "p", revision: 7 }).state.scenes.length, 3);
  assert.equal(client.readProductionStateV1({ ...good, revision: 9 }, { projectId: "p", revision: 7 }).revision, 9);
  assert.throws(() => client.readProductionStateV1(good, { projectId: "q", revision: 7 }), /another project or an older revision/);
  assert.throws(() => client.readProductionStateV1(good, { projectId: "p", revision: 8 }), /another project or an older revision/);
  for (const scenes of [[...good.scenes, { sceneId: "a", scheduled: false, issuedCallSheet: false }], [{ sceneId: "c", omitted: true, scheduled: true, issuedCallSheet: false }],
    [{ sceneId: "c", scheduled: false, issuedCallSheet: true }]])
    assert.throws(() => client.readProductionStateV1({ ...good, scenes }), /cannot read/, JSON.stringify(scenes));
});

test("a chosen project's Backlot whose production state names another project is not believed", async (t) => {
  const expected = await fixtureExpected();
  const f = await chosenProject(t, project => ({ ok: true, pid: 4242, project, revision: 418, contract: contract("another-project") }), { "/production-state": expected });
  await f.writeRun();
  const result = await f.read();
  assert.equal(result.source, "none");
  assert.match(result.message, /different project/);
});

test("a handoff connection's panel reads a closed Backlot's file as a chosen project does, then follows Backlot to its new port and token, never resending the old token", async (t) => {
  const expected = await fixtureExpected();
  const f = await chosenProject(t, project => ({ ok: true, pid: 4242, project, revision: 418, title: "Harbor Lights", contract: contract(expected.projectId) }), {
    "/production-state": expected, "/project?path=%2Fmeta%2Ftitle": "Harbor Lights" });
  await f.writeRun();
  const event = { sender: Object.assign(new (await import("node:events")).EventEmitter(), { id: 1, isDestroyed: () => false }) };
  await f.handlers.get("backlot:choose")!(event, testScript);
  assert.equal((await f.read()).source, "service");
  // Backlot quit: no run record, so the panel reads a format-14 file and labels it as the project file.
  await rm(client.runFileFor(f.project, f.dir));
  assert.deepEqual(await f.read(), { source: "file", state: asReviewState(expected), closed: true });
  // A file this Cold Open cannot read: the panel says Backlot isn't running, by the connection's title.
  await writeFile(f.project, JSON.stringify({ ...(await fixtureProject()), formatVersion: 15 }));
  assert.deepEqual(await f.read(), { source: "none", reason: "not-running", message: "Backlot isn’t running. Open “Harbor Lights” in Backlot to check schedule impacts." });
  // Backlot reopened on a new port with a new token: the next poll uses them, with no new choice in the handoff dialog.
  await f.writeRun("b".repeat(32), "http://127.0.0.1:4778");
  const before = f.bearers.length;
  assert.deepEqual(await f.read(), { source: "service", state: asReviewState(expected), revision: 418 });
  const after = f.bearers.slice(before);
  assert.ok(after.length > 0 && after.every(b => b === `4778 Bearer ${"b".repeat(32)}`), after.join(", "));
});

test("with no Backlot project chosen the panel is told where to choose one", async () => {
  const handlers = await backlotService({ client: { ...client } });
  assert.deepEqual(JSON.parse(JSON.stringify(await handlers.get("backlot:production-state")!({ sender: { id: 1 } }, testScript))),
    { source: "none", reason: "not-chosen", message: "Choose a Backlot project to check schedule impacts." });
});

test("the schedule counts only when the service, the handoff and the reply name one project, at a revision /health reported", async (t) => {
  const expected = await fixtureExpected();
  let health: Record<string, unknown> = { revision: 418, contract: contract(expected.projectId) };
  const f = await chosenProject(t, project => ({ ok: true, pid: 4242, project, title: "Harbor Lights", ...health }), {
    "/production-state": expected, "/project?path=%2Fmeta%2Ftitle": "Harbor Lights" });
  await f.writeRun();
  const event = { sender: Object.assign(new (await import("node:events")).EventEmitter(), { id: 1, isDestroyed: () => false }) };
  await f.handlers.get("backlot:choose")!(event, testScript);
  assert.equal((await f.read()).source, "service");
  // Backlot now has project B open, while its schedule reply still names the handed-off A.
  health = { revision: 418, contract: contract("project-b") };
  const other = await f.read();
  assert.equal(other.reason, "error");
  assert.match(other.message, /different project open/);
  health = { contract: contract(expected.projectId) };
  assert.deepEqual(await f.read(), { source: "none", reason: "error", message: "Backlot returned an unreadable response." });
});

test("a live Backlot whose health check fails is not answering, not closed, so its file is not read", async (t) => {
  let down = false;
  const f = await chosenProject(t, project => { if (down) throw new Error("timed out"); return { ok: true, pid: 4242, project, revision: 418, contract: contract("p") }; });
  await f.writeRun();
  down = true;
  assert.deepEqual(await f.read(), { source: "none", reason: "error", message: "Backlot is not answering. Open this project in Backlot again." });
});

test("missing, invalid JSON, or non-Backlot project files report the file problem instead of claiming Backlot isn't running", async (t) => {
  const f = await chosenProject(t, () => ({ ok: true }));
  await writeFile(f.project, "{broken json");
  const badJson = await f.read();
  assert.equal(badJson.source, "none");
  assert.equal(badJson.reason, "error");
  assert.match(badJson.message, /not valid JSON/);

  await writeFile(f.project, JSON.stringify({ name: "not-a-backlot-project" }));
  const wrongFile = await f.read();
  assert.equal(wrongFile.source, "none");
  assert.equal(wrongFile.reason, "error");
  assert.match(wrongFile.message, /not a Backlot project file/);

  await rm(f.project);
  const missing = await f.read();
  assert.equal(missing.source, "none");
  assert.equal(missing.reason, "error");
  assert.match(missing.message, /can’t be found/);
});

test("a quick schedule change in a closed Backlot project can leave the file length unchanged", async (t) => {
  const f = await chosenProject(t, () => ({ ok: true }));
  const project = await fixtureProject();
  const before = JSON.stringify(project);
  await writeFile(f.project, before);
  const planned = (await f.read()).state.scenes.filter((s: any) => s.scheduled);
  assert.ok(planned.length);
  project.schedule.items = [];
  await writeFile(f.project, JSON.stringify(project).padEnd(before.length));
  assert.ok((await f.read()).state.scenes.every((s: any) => !s.scheduled));
});

test("closed Backlot polling caches project.json by stat signature and re-reads only when the file changes", async (t) => {
  // Model the first five-second poll even on disks with second-resolution times.
  const firstPoll = Date.now() + 5_000;
  t.mock.method(Date, "now", () => firstPoll);
  const opened: string[] = [];
  const open = fs.promises.open;
  t.mock.method(fs.promises, "open", (path: any, ...rest: any[]) => { opened.push(String(path)); return (open as any)(path, ...rest); });
  syncBuiltinESMExports();
  t.after(() => syncBuiltinESMExports());

  const f = await chosenProject(t, () => ({ ok: true }));
  const first = await f.read();
  assert.equal(first.source, "file");
  assert.equal(opened.filter(p => p === f.project).length, 1);

  // Repeated 5-second polls while unchanged skip opening/re-parsing project.json.
  assert.deepEqual(await f.read(), first);
  assert.deepEqual(await f.read(), first);
  assert.equal(opened.filter(p => p === f.project).length, 1);

  // Once the file changes on disk, the next poll re-reads it.
  const modified = await fixtureProject();
  modified.schedule.items = [];
  await writeFile(f.project, JSON.stringify(modified));
  const updated = await f.read();
  assert.equal(updated.source, "file");
  assert.equal(opened.filter(p => p === f.project).length, 2);
  assert.ok(updated.state.scenes.every((s: any) => !s.scheduled));
});

test("live Backlot polling reuses cached /production-state at the same epoch, instance and revision", async (t) => {
  const expected = await fixtureExpected();
  const reply = { ...expected, revision: 418 };
  let revision = 418, epoch = "ep-1";
  const f = await chosenProject(
    t,
    project => ({ ok: true, pid: 4242, project, revision, epoch, instance: "run-1", title: "Harbor Lights", contract: contract(expected.projectId) }),
    { "/production-state": reply },
  );
  await f.writeRun();
  const first = await f.read();
  assert.equal(first.source, "service");
  assert.equal(f.seen.filter(p => p === "/production-state").length, 1);

  assert.deepEqual(await f.read(), first);
  assert.deepEqual(await f.read(), first);
  assert.equal(f.seen.filter(p => p === "/production-state").length, 1);

  revision = reply.revision = 419;
  const bumped = await f.read();
  assert.equal(bumped.revision, 419);
  assert.equal(f.seen.filter(p => p === "/production-state").length, 2);

  epoch = "ep-2";
  await f.read();
  assert.equal(f.seen.filter(p => p === "/production-state").length, 3);
});
