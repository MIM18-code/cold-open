import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

test("choosing a Backlot project again on one window keeps a single cleanup listener", async () => {
  const handlers = new Map<string, (...args: any[]) => any>();
  const result = await build({ entryPoints: [fileURLToPath(new URL("../src/main/services/backlot.ts", import.meta.url))],
    bundle: true, write: false, platform: "node", format: "cjs", plugins: [{ name: "backlot-fixtures", setup(plugin) {
      plugin.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "fixture" }));
      plugin.onResolve({ filter: /backlot\/client\.ts$/ }, () => ({ path: "client", namespace: "fixture" }));
      plugin.onLoad({ filter: /^electron$/, namespace: "fixture" }, () => ({ contents: "export const dialog = globalThis.dialog;" }));
      plugin.onLoad({ filter: /^client$/, namespace: "fixture" }, () => ({ contents: "export const connectProject = globalThis.connectProject; export const stageDraft = () => {}; export const readBounded = () => {}; export const validateOptions = (v) => v; export const runningService = async () => null; export const servesProductionState = () => false; export const productionReviewOf = () => undefined; export const NEWER_BACKLOT = '';" }));
    } }],
  });
  const module = { exports: {} as { register: (ctx: any) => void } };
  runInNewContext(result.outputFiles[0]!.text, { module, exports: module.exports, require: createRequire(import.meta.url), TextDecoder, TextEncoder,
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: ["/film/project.json"] }) },
    connectProject: async (project: string) => ({ client: {}, project, id: "p", title: "Film" }) });
  module.exports.register({ handle: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn), settings: new Map(), windowOf: () => ({}) });
  const sender = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false }), event = { sender };
  for (let i = 0; i < 12; i++) assert.equal((await handlers.get("backlot:choose")!(event)).title, "Film");
  assert.equal(sender.listenerCount("destroyed"), 1);
  sender.emit("destroyed");
  await assert.rejects(handlers.get("backlot:preview")!(event, "<FinalDraft/>", {}, {}), /Choose an open Backlot project/);
  assert.equal((await handlers.get("backlot:choose")!(event)).title, "Film");
  assert.equal(sender.listenerCount("destroyed"), 1);
});

import { createHash } from "node:crypto";
import { productionSnapshot } from "@screenplay/engine";
import { backlotService } from "./backlot-service-harness.ts";

/** A handoff connection to a Backlot with a contract, with the client's calls recorded. */
async function contractHandoff(plan: (token?: string, options?: any) => unknown, stateFails = false, service: () => unknown = () => null) {
  const calls: string[] = [], xml = "<FinalDraft><Content/></FinalDraft>";
  const fake = {
    check: async () => ({ title: "Harbor Lights", revision: 5, contract: { api: 2, projectId: "p", accepts: { breakdownImport: { productionChanges: 1 } }, serves: { productionState: 1 } } }),
    productionState: async () => { calls.push("production-state"); if (stateFails) throw new Error("Backlot refused the request (404)."); return { state: { projectId: "p", scenes: [{ sceneId: "board-1", headingId: "heading-1", scheduled: true, issuedCallSheet: true }] }, revision: 5 }; },
    plan: async (_path: string, options: unknown, token?: string) => { calls.push(token ? `apply ${token}` : "preview"); return plan(token, options); },
  };
  const handlers = await backlotService({
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: ["/film/project.json"] }), showMessageBox: async () => ({ response: 1 }) },
    client: { connectProject: async (project: string) => ({ client: fake, project, id: "p", title: "Harbor Lights", contract: (await fake.check()).contract }),
      stageDraft: async () => "/film/.inklot-drafts/draft.fdx", validateOptions: (v: unknown) => v,
      readBounded: async (path: string) => { if (path === "/film/project.json") throw new Error("the project file was read"); return xml; },
      runningService: async () => service(), servesProductionState: (c: any) => (c?.serves.productionState ?? 0) >= 1, productionReviewOf: (v: unknown) => Array.isArray(v) ? v : undefined, NEWER_BACKLOT: "" },
  });
  const sender = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false }), event = { sender };
  await handlers.get("backlot:choose")!(event);
  const current = productionSnapshot({ titlePage: [], paragraphs: [{ id: "heading-1", sceneId: "scene-1", type: "sceneHeading", runs: [{ text: "EXT. PIER - NIGHT" }] }] });
  const preview = (sceneDecisions: unknown[] = []) => handlers.get("backlot:preview")!(event, xml, { castMode: "add", revisionLabel: "Blue", omitSceneIds: [], sceneDecisions }, { baseline: null, current });
  const apply = (id: string) => handlers.get("backlot:apply")!(event, id);
  return { calls, preview, apply, fake, hash: createHash("sha256").update(xml).digest("hex") };
}

test("a preview from a Backlot with a contract asks it for the board and shows Backlot's own review", async () => {
  const review = [{ sceneId: "scene-1", number: "12", heading: "EXT. PIER - NIGHT", kinds: ["added"], scheduled: true, issuedCallSheet: true, issuedNumbers: ["12"] }];
  const h = await contractHandoff(() => ({ revision: 5, planToken: "t1", plan: { unresolved: [] }, productionReview: review }));
  const plan = await h.preview();
  assert.deepEqual(JSON.parse(JSON.stringify(plan.productionReview)), review);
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
  await assert.rejects(h.apply(first.id), /Review a current import plan first/);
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
  await assert.rejects(h.apply(resolved.id), /Review a current import plan first/);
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
  const fresh = { ...old, check: async () => ({ title: "Harbor Lights", revision: 6, contract: { api: 2, projectId: "p", accepts: { breakdownImport: { productionChanges: 1 } }, serves: { productionState: 1 } } }),
    plan: async () => { h.calls.push("fresh preview"); return { revision: 6, planToken: "t2", plan: { unresolved: [] }, productionReview: [] }; } };
  restarted = { client: fresh, contract: { api: 2, projectId: "p", accepts: { breakdownImport: { productionChanges: 1 } }, serves: { productionState: 1 } }, title: "Harbor Lights", revision: 6 };
  assert.equal((await h.preview(decision)).unresolved.length, 0);
  assert.equal(h.calls.at(-1), "fresh preview");
});

test("backlot:current reconnects from grants.backlotProject or the last chosen project, and reports closed Backlot cleanly", async () => {
  let open = true;
  const connected: string[] = [];
  const handlers = await backlotService({
    settings: { "grants.backlotProject": "/film/project.json" },
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: ["/other/project.json"] }) },
    client: {
      connectProject: async (project: string) => {
        connected.push(project);
        if (!open) throw new Error("Open this project in Backlot first, then try again.");
        return { client: {}, project, id: project.includes("other") ? "p2" : "p1", title: project.includes("other") ? "Second Film" : "Harbor Lights", contract: null };
      },
      stageDraft: async () => "", validateOptions: (v: unknown) => v, readBounded: async () => "",
      runningService: async () => null, servesProductionState: () => false, productionReviewOf: () => undefined, NEWER_BACKLOT: "",
    },
  });
  const sender = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false }), event = { sender };
  assert.deepEqual(JSON.parse(JSON.stringify(await handlers.get("backlot:current")!(event))),
    { title: "Harbor Lights", project: "/film/project.json", projectId: "p1" });

  // Choosing another project updates what reopening in this window reconnects to.
  await handlers.get("backlot:choose")!(event);
  assert.deepEqual(JSON.parse(JSON.stringify(await handlers.get("backlot:current")!(event))),
    { title: "Second Film", project: "/other/project.json", projectId: "p2" });

  // When Backlot closes, backlot:current returns the remembered project and error so the modal can offer Reconnect.
  open = false;
  assert.deepEqual(JSON.parse(JSON.stringify(await handlers.get("backlot:current")!(event))),
    { remembered: "/other/project.json", title: "Second Film", error: "Open this project in Backlot first, then try again." });

  // Reopening Backlot lets Reconnect succeed without browsing again.
  open = true;
  assert.deepEqual(JSON.parse(JSON.stringify(await handlers.get("backlot:current")!(event))),
    { title: "Second Film", project: "/other/project.json", projectId: "p2" });
  assert.deepEqual(connected, ["/film/project.json", "/other/project.json", "/other/project.json", "/other/project.json", "/other/project.json"]);
});

test("replacing grants.backlotProject invalidates a stale window connection so production-state polls the replacement", async () => {
  const { mkdtempSync, rmSync, unlinkSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "backlot-replace-"));
  try {
    const projectA = join(dir, "a.json");
    const projectB = join(dir, "b.json");
    writeFileSync(projectA, JSON.stringify({ id: "proj-a", formatVersion: 14, meta: { title: "Film A" }, script: { scenes: [] }, schedule: { days: [] } }));
    writeFileSync(projectB, JSON.stringify({ id: "proj-b", formatVersion: 14, meta: { title: "Film B" }, script: { scenes: [{ id: "s1", number: "1", heading: "INT. OFFICE - DAY" }] }, schedule: { days: [] } }));

    const listeners = new Set<(key: string, value: unknown) => void>();
    const values = new Map<string, unknown>();
    const settings = {
      get: (key: string) => values.get(key),
      set: (key: string, value: unknown) => {
        if (value === undefined) values.delete(key);
        else values.set(key, value);
        for (const fn of listeners) fn(key, value);
      },
      onChange: (fn: (key: string, value: unknown) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };
    const handlers = new Map<string, (...args: any[]) => any>();
    const bundled = await build({
      entryPoints: [fileURLToPath(new URL("../src/main/services/backlot.ts", import.meta.url))],
      bundle: true, write: false, platform: "node", format: "cjs",
      plugins: [{ name: "backlot-replace-fixtures", setup(plugin) {
        plugin.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "fixture" }));
        plugin.onLoad({ filter: /^electron$/, namespace: "fixture" }, () => ({
          contents: "export const dialog = globalThis.dialog;",
        }));
        plugin.onResolve({ filter: /backlot\/client\.ts$/ }, () => ({ path: "client", namespace: "fixture" }));
        plugin.onLoad({ filter: /^client$/, namespace: "fixture" }, () => ({
          contents: `
            export const NEWER_BACKLOT = "newer";
            export const connectProject = async (path) => ({ id: "proj-a", title: "Film A", project: path });
            export const runningService = async () => null;
            export const servesProductionState = () => false;
            export const productionReviewOf = () => undefined;
            export const stageDraft = async () => ({ path: "", hash: "" });
            export const readBounded = async () => "";
            export const validateOptions = () => {};
          `,
        }));
      } }],
    });
    const mod = { exports: {} as { register: (ctx: any) => void } };
    runInNewContext(bundled.outputFiles[0]!.text, {
      module: mod, exports: mod.exports, require: createRequire(import.meta.url), TextDecoder, TextEncoder, Buffer,
      dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [projectA] }) },
    });
    mod.exports.register({
      handle: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn),
      windowOf: () => ({}),
      settings,
    });
    const event = { sender: { id: 11, isDestroyed: () => false, once: () => {} } };

    // Window connects to project A via handoff dialog, then A is deleted from disk.
    await handlers.get("backlot:choose")!(event);
    unlinkSync(projectA);
    const broken = JSON.parse(JSON.stringify(await handlers.get("backlot:production-state")!(event)));
    assert.equal(broken.source, "none");
    assert.equal(broken.reason, "error");

    // Writer chooses replacement project B via picker/settings; production-state immediately reads B instead of polling A.
    settings.set("grants.backlotProject", projectB);
    const fixed = JSON.parse(JSON.stringify(await handlers.get("backlot:production-state")!(event)));
    assert.equal(fixed.source, "file");
    assert.equal(fixed.state.projectId, "proj-b");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
      settings,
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
