import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

test("choosing a Backlot project again on one window keeps a single cleanup listener", async () => {
  const handlers = await backlotService({
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: ["/film/project.json"] }) },
    client: { connectProject: async (project: string) => ({ client: {}, project, id: "p", title: "Film" }) },
  });
  const sender = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false }), event = { sender };
  for (let i = 0; i < 12; i++) assert.equal((await handlers.get("backlot:choose")!(event, testScript)).title, "Film");
  assert.equal(sender.listenerCount("destroyed"), 1);
  sender.emit("destroyed");
  await assert.rejects(handlers.get("backlot:preview")!(event, "<FinalDraft/>", {}, {}, testScript), /Choose an open Backlot project/);
  assert.equal((await handlers.get("backlot:choose")!(event, testScript)).title, "Film");
  assert.equal(sender.listenerCount("destroyed"), 1);
});

import { createHash } from "node:crypto";
import { productionSnapshot } from "@screenplay/engine";
import { backlotService, testScript } from "./backlot-service-harness.ts";

/** A handoff connection to a Backlot with a contract, with the client's calls recorded. */
async function contractHandoff(plan: (token?: string, options?: any) => unknown, stateFails = false, service: () => unknown = () => null) {
  const confirm = { response: 1 }, staged: string[] = [];
  const calls: string[] = [], xml = "<FinalDraft><Content/></FinalDraft>";
  const fake = {
    check: async () => ({ title: "Harbor Lights", revision: 5, contract: { api: 2, projectId: "p", accepts: { breakdownImport: { productionChanges: 1 } }, serves: { productionState: 1, scheduleLink: 1 } } }),
    productionState: async () => { calls.push("production-state"); if (stateFails) throw new Error("Backlot refused the request (404)."); return { state: { projectId: "p", scenes: [{ sceneId: "board-1", headingId: "heading-1", scheduled: true, issuedCallSheet: true }] }, revision: 5 }; },
    plan: async (_path: string, options: unknown, token?: string) => { calls.push(token ? `apply ${token}` : "preview"); return plan(token, options); },
  };
  const handlers = await backlotService({
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: ["/film/project.json"] }), showMessageBox: async () => confirm },
    client: { connectProject: async (project: string) => ({ client: fake, project, id: "p", title: "Harbor Lights", contract: (await fake.check()).contract }),
      withPreviewDraft: async (_dir: string, _xml: string, read: (path: string) => Promise<unknown>) => read("/local/preview.fdx"),
      stageDraft: async (_project: string, data: string) => { staged.push(data); return "/film/.inklot-drafts/draft.fdx"; },
      validateOptions: (v: unknown) => v,
      readBounded: async (path: string) => { if (path === "/film/project.json") throw new Error("the project file was read"); return xml; },
      runningService: async () => service(), servesProductionState: (c: any) => (c?.serves.productionState ?? 0) >= 1, productionReviewOf: (v: unknown) => Array.isArray(v) ? v : undefined, NEWER_BACKLOT: "" },
  });
  const sender = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false }), event = { sender };
  await handlers.get("backlot:choose")!(event, testScript);
  const current = productionSnapshot({ titlePage: [], paragraphs: [{ id: "heading-1", sceneId: "scene-1", type: "sceneHeading", runs: [{ text: "EXT. PIER - NIGHT" }] }] });
  const preview = (sceneDecisions: unknown[] = [], omitSceneIds: string[] = []) => handlers.get("backlot:preview")!(event, xml, { castMode: "add", revisionLabel: "Blue", omitSceneIds, sceneDecisions }, { baseline: null, current }, testScript);
  const apply = (id: string, script = testScript) => handlers.get("backlot:apply")!(event, id, script);
  return { calls, preview, apply, fake, confirm, staged, hash: createHash("sha256").update(xml).digest("hex") };
}

test("repeated previews and a cancelled update keep the project folder untouched", async () => {
  let previews = 0;
  const h = await contractHandoff(token => ({
    revision: token ? 6 : 5, planToken: token ?? `review-${++previews}`, plan: { unresolved: [] }, productionReview: [],
  }));
  const first = await h.preview(), second = await h.preview();
  await assert.rejects(h.apply(first.id), /Preview the changes first/);
  h.confirm.response = 0;
  assert.equal(await h.apply(second.id), null);
  assert.deepEqual(h.staged, []);
  h.confirm.response = 1;
  assert.equal((await h.apply(second.id)).revision, 6);
  assert.equal(h.staged.length, 1);
  assert.equal(h.calls.at(-1), "apply review-3", "the approved copy has its own plan token");
});

test("approval never applies a different plan, even at the same project revision", async () => {
  let changed = false;
  const h = await contractHandoff(() => ({
    revision: 5, planToken: "t", plan: { unresolved: [], added: [{ number: changed ? "2" : "1" }] }, productionReview: [],
  }));
  const plan = await h.preview();
  changed = true;
  await assert.rejects(h.apply(plan.id), /changed since the preview/);
  await assert.rejects(h.apply(plan.id), /Preview the changes first/);
  assert.ok(!h.calls.some(call => call.startsWith("apply")));
});

test("a cut that reuses a number needs explicit omission and a fresh preview before apply", async () => {
  const active = { sceneId: "cut", number: "1" }, old = { sceneId: "already-omitted", number: "3" };
  const h = await contractHandoff((token, options) => {
    if (options.omitSceneIds) assert.deepEqual([...options.omitSceneIds], ["cut"]);
    if (token) assert.equal(token, "explicit");
    return { revision: 5, planToken: options.omitSceneIds ? "explicit" : "discovery", productionReview: [],
      plan: { unresolved: [], matched: [{ number: "1" }], removed: [active, old], omit: [active] } };
  });
  const first = await h.preview();
  assert.equal(first.plan.removed.length, 1);
  assert.equal(first.plan.removed[0].numberReused, true);
  assert.equal(first.plan.omit.length, 0);
  await assert.rejects(h.apply(first.id), /missing scenes/);
  await assert.rejects(h.preview([], ["already-omitted"]), /Only scenes listed as missing/);
  const revised = await h.preview([], ["cut"]);
  await h.apply(revised.id);
  assert.equal(h.calls.at(-1), "apply explicit");
});

test("a preview from a Backlot with a contract asks it for the board and shows Backlot's own review", async () => {
  const review = [{ sceneId: "scene-1", number: "12", heading: "EXT. PIER - NIGHT", kinds: ["added"], scheduled: true, issuedCallSheet: true, issuedNumbers: ["12"] }];
  const h = await contractHandoff(() => ({ revision: 5, planToken: "t1", plan: { unresolved: [] }, productionReview: review }));
  const plan = await h.preview();
  assert.deepEqual(JSON.parse(JSON.stringify(plan.productionReview)), review);
  assert.equal(plan.scheduleLink, true);
  assert.deepEqual(h.calls, ["production-state", "preview"]);
});

test("a refused apply drops the reviewed plan, so the next try previews again instead of resending the token", async () => {
  let refuse = true;
  const h = await contractHandoff((token) => {
    if (token && refuse) throw new Error("The project, the script or the import choices changed since the preview; preview again with these choices and apply that plan.");
    return { revision: token ? 6 : 5, planToken: token ?? "t-new", plan: { unresolved: [] }, productionReview: [] };
  });
  const first = await h.preview();
  await assert.rejects(h.apply(first.id), /preview again/);
  await assert.rejects(h.apply(first.id), /Preview the changes first/);
  assert.deepEqual(h.calls.filter(c => c.startsWith("apply")), ["apply t-new"]);
  refuse = false;
  const second = await h.preview();
  assert.equal((await h.apply(second.id)).revision, 6);
});

test("a preview goes ahead on Backlot's own review when its separate schedule read fails", async () => {
  const review = [{ sceneId: "scene-1", number: "12", heading: "EXT. PIER - NIGHT", kinds: ["added"], scheduled: true, issuedCallSheet: false, issuedNumbers: [] }];
  const h = await contractHandoff(() => ({ revision: 5, planToken: "t1", plan: { unresolved: [] }, productionReview: review }), true);
  const plan = await h.preview();
  assert.deepEqual(JSON.parse(JSON.stringify(plan.productionReview)), review);
  assert.equal(plan.scheduleLink, true);
  assert.deepEqual(h.calls, ["production-state", "preview"]);
});

test("after a refused apply the writer's scene match still previews, without choosing the project again", async () => {
  const unresolved = [{ incomingNumber: "1", heading: "EXT. PIER - NIGHT", reason: "two candidates", candidates: [{ sceneId: "board-1", number: "1", heading: "EXT. PIER - NIGHT" }, { sceneId: "board-2", number: "1", heading: "EXT. PIER - NIGHT" }] }];
  const h = await contractHandoff((token, options) => {
    if (token) throw new Error("The project, the script or the import choices changed since the preview; preview again with these choices and apply that plan.");
    return { revision: 5, planToken: `t${h.calls.length}`, plan: { unresolved: options.sceneDecisions.length ? [] : unresolved }, productionReview: [] };
  });
  await h.preview();
  const decision = [{ incomingNumber: "1", action: "match", sceneId: "board-2" }];
  const resolved = await h.preview(decision);
  await assert.rejects(h.apply(resolved.id), /preview again/);
  await assert.rejects(h.apply(resolved.id), /Preview the changes first/);
  assert.equal((await h.preview(decision)).unresolved.length, 0);
});

test("after Backlot restarts, the next preview finds its new service and keeps the writer's scene match", async () => {
  const unresolved = [{ incomingNumber: "1", heading: "EXT. PIER - NIGHT", reason: "two candidates", candidates: [{ sceneId: "board-1", number: "1", heading: "EXT. PIER - NIGHT" }, { sceneId: "board-2", number: "1", heading: "EXT. PIER - NIGHT" }] }];
  let restarted: any = null;
  const h = await contractHandoff((token, options) => {
    if (token) throw new Error("The project, the script or the import choices changed since the preview; preview again with these choices and apply that plan.");
    return { revision: 5, planToken: "t", plan: { unresolved: options.sceneDecisions.length ? [] : unresolved }, productionReview: [] };
  }, false, () => restarted);
  await h.preview();
  const decision = [{ incomingNumber: "1", action: "match", sceneId: "board-2" }];
  const resolved = await h.preview(decision);
  await assert.rejects(h.apply(resolved.id), /preview again/);
  // Backlot quit and reopened: the old client no longer answers; the run record names a new service.
  const old = h.fake;
  old.check = async () => { throw new Error("Backlot is not answering. Open this project in Backlot again."); };
  const fresh = { ...old, check: async () => ({ title: "Harbor Lights", revision: 6, contract: { api: 2, projectId: "p", accepts: { breakdownImport: { productionChanges: 1 } }, serves: { productionState: 1, scheduleLink: 1 } } }),
    plan: async () => { h.calls.push("fresh preview"); return { revision: 6, planToken: "t2", plan: { unresolved: [] }, productionReview: [] }; } };
  restarted = { client: fresh, contract: { api: 2, projectId: "p", accepts: { breakdownImport: { productionChanges: 1 } }, serves: { productionState: 1, scheduleLink: 1 } }, title: "Harbor Lights", revision: 6 };
  assert.equal((await h.preview(decision)).unresolved.length, 0);
  assert.equal(h.calls.at(-1), "fresh preview");
});

test("a reviewed plan cannot be applied from another document in the same window", async () => {
  const h = await contractHandoff(() => ({ revision: 5, planToken: "t", plan: { unresolved: [] } }));
  const plan = await h.preview();
  await assert.rejects(h.apply(plan.id, { ...testScript, sessionId: "other" }), /Preview the changes first/);
  assert.deepEqual(h.calls, ["production-state", "preview"]);
});

test("production links follow the chosen script through Save As and restart, independently of assistant settings", async () => {
  const store = new Map<string, unknown>([["grants.backlotProject", "/assistant/project.json"]]);
  const event = { sender: Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false }) };
  const unsaved = { sessionId: "one", path: null, historyId: null, fileHash: null };
  let open = true, projectId = "project-a", chosen = "/film/project.json";
  const start = () => backlotService({
    store,
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [chosen] }) },
    client: { connectProject: async (project: string) => {
      if (!open) throw new Error("Open this project in Backlot first.");
      return { project, client: {}, id: projectId, title: "Harbor Lights" };
    } },
  });
  let handlers = await start();
  const current = (script: unknown) => handlers.get("backlot:current")!(event, script);
  const state = (script: unknown) => handlers.get("backlot:production-state")!(event, script);
  assert.equal(await current(testScript), null);
  assert.equal((await state(testScript)).reason, "not-chosen");
  await handlers.get("backlot:choose")!(event, unsaved);
  assert.equal((await current(unsaved)).projectId, "project-a");
  assert.equal(await current({ ...unsaved, sessionId: "another" }), null);
  assert.equal(await current(testScript), null);
  assert.equal(store.size, 1, "unsaved links stay in memory");
  handlers.get("backlot:script-saved")!(event, unsaved, testScript);
  assert.equal(await current(unsaved), null);
  assert.equal((await current(testScript)).projectId, "project-a");
  const saved = { ...testScript, fileHash: "c".repeat(64) };
  handlers.get("backlot:script-saved")!(event, testScript, saved);
  assert.equal(await current(testScript), null, "an unrelated file at the old path is not linked");
  const master = { ...saved, path: "/screenplays/Harbor.screenplay", historyId: "native-history-1" };
  handlers.get("backlot:script-saved")!(event, saved, master);
  handlers = await start();
  const reopened = { ...master, fileHash: "d".repeat(64), sessionId: "reopened" };
  assert.equal((await current(reopened)).project, chosen);
  assert.equal((await current(saved)).project, chosen, "Save As retained the original script's own grant");
  assert.equal(await current({ ...reopened, historyId: "different-script" }), null);
  assert.equal(await current({ ...reopened, path: "/screenplays/copy.screenplay" }), null);
  await assert.rejects(current({ ...reopened, path: "/not-granted.screenplay" }), /Open this script/);
  assert.equal(store.get("grants.backlotProject"), "/assistant/project.json");
  store.set("grants.backlotProject", "/assistant/other.json");
  open = false;
  const closed = await current(reopened);
  assert.equal(closed.remembered, chosen);
  assert.equal(closed.title, "Harbor Lights");
  assert.match(closed.error, /Open this project/);
  open = true;
  projectId = "project-b";
  assert.match((await current(reopened)).error, /linked Backlot project changed/);
  chosen = "/other/project.json";
  await handlers.get("backlot:choose")!(event, reopened);
  assert.equal((await current(reopened)).projectId, "project-b");
  handlers.get("backlot:unlink")!(event, reopened);
  assert.equal(await current(reopened), null);
  assert.equal((await state(reopened)).reason, "not-chosen");
  assert.equal(store.get("grants.backlotProject"), "/assistant/other.json");
});

test("a linked folder gives the panel and handoff one local destination, even if Backlot is closed", async (t) => {
  const { mkdtemp, rm, writeFile, realpath, symlink } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await realpath(await mkdtemp(join(tmpdir(), "backlot-picker-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const project = join(dir, "project.json");
  const data = { formatVersion: 14, id: "local", meta: { title: "Harbor Lights" }, script: { scenes: [] } };
  await writeFile(project, JSON.stringify(data));
  const store = new Map<string, unknown>();
  const event = { sender: Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false }) };
  const start = () => backlotService({
    store,
    dialog: { showOpenDialog: async (_w: unknown, options: any) => {
      assert.equal(options.defaultPath, dir);
      assert.ok(options.properties.includes("openDirectory"));
      return { canceled: false, filePaths: [dir] };
    } },
    client: { singleProjectFolder: async () => dir, runningService: async () => null,
      connectProject: async () => { throw new Error("Open this project in Backlot first."); } },
  });
  let handlers = await start();
  assert.equal(await handlers.get("backlot:current")!(event, testScript), null);
  const chosen = await handlers.get("backlot:choose")!(event, testScript, "panel");
  assert.equal(chosen.project, project);
  assert.equal(chosen.title, "Harbor Lights");
  assert.equal(store.has("grants.backlotProject"), false);
  handlers = await start();
  const current = await handlers.get("backlot:current")!(event, testScript);
  assert.equal(current.remembered, project);
  assert.equal(current.title, "Harbor Lights");
  const read = () => handlers.get("backlot:production-state")!(event, testScript);
  const status = await read();
  assert.equal(status.source, "file");
  assert.equal(status.linkedProjectId, "local");
  assert.equal(status.projectTitle, current.title);
  await writeFile(project, JSON.stringify({ ...data, id: "replacement" }));
  assert.match((await read()).message, /different Backlot project/);
  const replacement = join(dir, "other.json");
  await writeFile(replacement, JSON.stringify(data));
  await rm(project);
  await symlink(replacement, project);
  assert.match((await read()).message, /project moved/);
  assert.match((await handlers.get("backlot:current")!(event, testScript)).error, /project moved/);
  await assert.rejects(handlers.get("backlot:choose")!(event, testScript, "panel"), /own project.json/);
  handlers.get("backlot:unlink")!(event, testScript);
  assert.equal((await read()).reason, "not-chosen");
});

test("ai:pick-backlot validates the chosen file before saving grants.backlotProject", async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "ai-pick-backlot-"));
  try {
    const validPath = join(dir, "valid.json");
    const invalidPath = join(dir, "invalid.json");
    writeFileSync(validPath, JSON.stringify({ meta: { title: "Harbor Lights" }, script: { scenes: [{ id: "s1", number: "1", heading: "EXT. PIER - NIGHT" }] } }));
    writeFileSync(invalidPath, "{not json");

    let pickedPath = invalidPath;
    const handlers = new Map<string, (...args: any[]) => any>();
    const settings = new Map<string, unknown>([["grants.backlotProject", validPath]]);
    const bundled = await build({
      entryPoints: [fileURLToPath(new URL("../src/main/services/ai.ts", import.meta.url))],
      bundle: true, write: false, platform: "node", format: "cjs",
      plugins: [{ name: "ai-service-fixtures", setup(plugin) {
        plugin.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "fixture" }));
        plugin.onLoad({ filter: /^electron$/, namespace: "fixture" }, () => ({
          contents: "export const app = { isPackaged: false }; export const dialog = globalThis.dialog; export const safeStorage = { isAsyncEncryptionAvailable: async () => false }; export const shell = { openExternal: async () => {} };",
        }));
      } }],
    });
    const mod = { exports: {} as { register: (ctx: any) => void } };
    runInNewContext(bundled.outputFiles[0]!.text, {
      module: mod, exports: mod.exports, require: createRequire(import.meta.url), TextDecoder, TextEncoder, Buffer, URL, process, fetch, setTimeout, clearTimeout, AbortController, AbortSignal,
      dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [pickedPath] }) },
    });
    mod.exports.register({
      handle: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn),
      windowOf: () => ({}),
      send: () => {},
      broadcast: () => {},
      settings: Object.assign(settings, { onChange: () => () => {} }),
      paths: { userData: dir, appRoot: dir, repoRoot: dir },
      onQuit: () => {},
    });

    const bad = JSON.parse(JSON.stringify(await handlers.get("ai:pick-backlot")!({ sender: { id: 1 } })));
    assert.equal(bad.ok, false);
    assert.equal(bad.path, invalidPath);
    assert.match(bad.error, /not valid JSON/);
    assert.equal(settings.get("grants.backlotProject"), validPath, "invalid choice must not overwrite existing setting");

    pickedPath = validPath;
    settings.delete("grants.backlotProject");
    const good = JSON.parse(JSON.stringify(await handlers.get("ai:pick-backlot")!({ sender: { id: 1 } })));
    assert.equal(good.ok, true);
    assert.equal(good.title, "Harbor Lights");
    assert.equal(settings.get("grants.backlotProject"), validPath);

    // Choosing a Backlot project folder resolves project.json inside it, and an empty folder fails cleanly.
    const { mkdirSync } = await import("node:fs");
    const emptyFolder = join(dir, "empty-folder");
    const projectFolder = join(dir, "harbor-folder");
    mkdirSync(emptyFolder);
    mkdirSync(projectFolder);
    const folderProject = join(projectFolder, "project.json");
    writeFileSync(folderProject, JSON.stringify({ meta: { title: "Harbor Folder" }, script: { scenes: [{ id: "s1", number: "1", heading: "EXT. PIER - NIGHT" }] } }));
    pickedPath = emptyFolder;
    const missing = JSON.parse(JSON.stringify(await handlers.get("ai:pick-backlot")!({ sender: { id: 1 } })));
    assert.equal(missing.ok, false);
    assert.match(missing.error, /project\.json/);
    assert.equal(settings.get("grants.backlotProject"), validPath, "empty folder must not overwrite existing setting");
    pickedPath = projectFolder;
    const fromFolder = JSON.parse(JSON.stringify(await handlers.get("ai:pick-backlot")!({ sender: { id: 1 } })));
    assert.equal(fromFolder.ok, true);
    assert.equal(fromFolder.title, "Harbor Folder");
    assert.equal(settings.get("grants.backlotProject"), folderProject);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("backlot:running and backlot:connect-running require opaque ids and native confirmation", async () => {
  let confirmResponse = 0;
  const connected: string[] = [];
  const handlers = await backlotService({
    dialog: { showMessageBox: async () => ({ response: confirmResponse }) },
    client: {
      runningProjects: async () => [{ project: "/film/project.json", title: "Harbor Lights" }],
      connectProject: async (project: string) => {
        connected.push(project);
        return { client: {}, project, id: "p1", title: "Harbor Lights", contract: null };
      },
    },
  });
  const sender = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false }), event = { sender };
  const choices = await handlers.get("backlot:running")!(event);
  assert.equal(choices.length, 1);
  assert.equal(choices[0].title, "Harbor Lights");
  assert.equal("project" in choices[0], false, "renderer must receive opaque id, not raw path");
  await assert.rejects(handlers.get("backlot:connect-running")!(event, "/film/project.json", testScript), /out of date/);
  // Cancelled confirmation connects nothing.
  assert.equal(await handlers.get("backlot:connect-running")!(event, choices[0].id, testScript), null);
  assert.deepEqual(connected, []);
  // Confirmed dialog connects cleanly.
  confirmResponse = 1;
  const link = await handlers.get("backlot:connect-running")!(event, choices[0].id, testScript);
  assert.equal(link.title, "Harbor Lights");
  assert.deepEqual(connected, ["/film/project.json"]);
});
