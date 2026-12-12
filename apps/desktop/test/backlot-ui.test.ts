import assert from "node:assert/strict";
import { before, test } from "node:test";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import * as engine from "@screenplay/engine";

interface Element { type: unknown; props: Record<string, any> }
const all = (root: unknown): Element[] => Array.isArray(root) ? root.flatMap(all) : root && typeof root === "object" && "props" in root ? [root as Element, ...all((root as Element).props.children)] : [];
const text = (root: unknown): string => Array.isArray(root) ? root.map(text).join("") : typeof root === "string" || typeof root === "number" ? String(root) : root && typeof root === "object" && "props" in root ? text((root as Element).props.children) : "";

let indexJs = "";
let panelJs = "";
let bridgeJs = "";

before(async () => {
  const reactMock = `
    export const lazy = (fn) => fn;
    export const Suspense = ({ children }) => children;
    export const useState = (value) => globalThis.hooks.useState(value);
    export const useEffect = (fn, deps) => globalThis.hooks.useEffect(fn, deps);
    export const useSyncExternalStore = (_subscribe, get) => get();
  `;
  const jsxMock = `export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx; export const Fragment = "fragment";`;
  const commonMocks: Record<string, string> = {
    react: reactMock,
    "react/jsx-runtime": jsxMock,
    "app.ts": "export const app = globalThis.fixture.app;",
    "hooks.ts": "export const useApp = () => false; export const useSession = () => globalThis.fixture.session; export const useSessionState = () => globalThis.fixture.state; export const useScript = () => globalThis.fixture.script;",
    "platform.ts": "export const desktop = { invoke: (...args) => globalThis.fixture.invoke(...args) };",
    "errors.ts": "export const errorMessage = (e) => typeof e?.message === 'string' ? e.message : String(e);",
    "live.ts": "export const useCurrentPagination = () => undefined; export const currentPagination = (_app, script) => globalThis.fixture.paginate(script);",
    "structure-data.ts": "export const revealScene = () => {};",
    "baseline.ts": "export const sessionBaseline = () => globalThis.fixture.baseline; export const subscribeBaseline = () => () => {}; export const acceptProductionBaseline = (...args) => globalThis.fixture.acceptProductionBaseline(...args);",
    "settle.ts": "export const resolveSceneNumbersForDelivery = (...args) => globalThis.fixture.resolveSceneNumbersForDelivery?.(...args) ?? false;",
    "index.tsx": "export const collab = globalThis.fixture.collab;",
  };
  const bundleFile = async (rel: string) => {
    const out = await build({
      entryPoints: [fileURLToPath(new URL(rel, import.meta.url))],
      bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic", packages: "external", loader: { ".css": "empty" },
      plugins: [{ name: "backlot-ui-mocks", setup(plugin) {
        plugin.onResolve({ filter: /^react(?:\/jsx-runtime)?$|\/core\/(hooks|app|platform|errors)\.ts$|\/print\/live\.ts$|\/navigator\/structure-data\.ts$|^\.\/baseline\.ts$|\/revisions\/settle\.ts$|\/collab\/index\.tsx$/ }, (args) => ({
          path: args.path.startsWith("react") ? args.path : args.path.split("/").at(-1)!, namespace: "mock",
        }));
        plugin.onLoad({ filter: /.*/, namespace: "mock" }, (args) => ({ contents: commonMocks[args.path]! }));
      } }],
    });
    return out.outputFiles[0]!.text;
  };
  [indexJs, panelJs, bridgeJs] = await Promise.all([
    bundleFile("../src/renderer/features/backlot/index.tsx"),
    bundleFile("../src/renderer/features/backlot/production-panel.tsx"),
    bundleFile("../src/renderer/features/backlot/bridge-modal.tsx"),
  ]);
});

function createHooks() {
  const slots: unknown[] = [];
  const prevDeps: (unknown[] | undefined)[] = [];
  const effects: (() => unknown)[] = [];
  let stateCursor = 0, effectCursor = 0;
  return {
    reset() { stateCursor = 0; effectCursor = 0; effects.length = 0; },
    effects,
    api: {
      useState(initial: unknown) {
        const i = stateCursor++;
        if (!(i in slots)) slots[i] = typeof initial === "function" ? (initial as () => unknown)() : initial;
        return [slots[i], (v: unknown) => { slots[i] = typeof v === "function" ? (v as (p: unknown) => unknown)(slots[i]) : v; }];
      },
      useEffect(fn: () => unknown, deps?: unknown[]) {
        const i = effectCursor++;
        const prev = prevDeps[i];
        const changed = !prev || !deps || deps.length !== prev.length || deps.some((d, idx) => !Object.is(d, prev[idx]));
        if (changed) { prevDeps[i] = deps; effects.push(fn); }
      },
    },
  };
}

test("Production changes panel sorts at order 85 below Proofread, Breakdown, and Ask", () => {
  const mod = { exports: {} as { default: { panels: { id: string; order?: number }[] } } };
  runInNewContext(indexJs, { module: mod, exports: mod.exports, hooks: createHooks().api, fixture: {}, require: () => ({}) });
  const panel = mod.exports.default.panels.find((p) => p.id === "backlot.productionChanges");
  assert.equal(panel?.order, 85);
});

test("ProductionPanel explains Backlot when unlinked and offers Choose Backlot project directly", async () => {
  const invoked: string[] = [];
  let reply: unknown = { source: "none", reason: "not-chosen", message: "Choose a Backlot project to check schedule impacts." };
  const fixture = {
    session: { id: "script", path: null, fileHash: null }, state: { readOnly: false }, app: { openModal() {} },
    script: { titlePage: [], paragraphs: [{ id: "h1", sceneId: "s1", type: "sceneHeading", runs: [{ text: "EXT. PIER - NIGHT" }] }] },
    baseline: null,
    collab: { subscribe: () => () => {}, state: { mode: "idle", backlotProduction: [] } },
    invoke: async (channel: string, script: { sessionId: string }, mode: string) => {
      invoked.push(channel);
      assert.equal(script.sessionId, "script");
      if (channel === "backlot:unlink") reply = { source: "none", reason: "not-chosen" };
      if (channel === "backlot:choose") {
        assert.equal(mode, "panel");
        reply = { source: "service", state: { projectId: "p1", scenes: [] }, revision: 1, linkedProjectId: "p1", projectTitle: "Harbor Lights" };
        return { projectId: "p1", project: "/film/project.json", title: "Harbor Lights" };
      }
      return reply;
    },
  };
  const h = createHooks();
  const mod = { exports: {} as { ProductionPanel: () => unknown } };
  runInNewContext(panelJs, {
    module: mod, exports: mod.exports, fixture, hooks: h.api,
    setInterval: () => 1, clearInterval: () => {},
    require: (name: string) => { assert.equal(name, "@screenplay/engine"); return engine; },
  });
  const render = () => { h.reset(); return mod.exports.ProductionPanel(); };
  render();
  for (const fx of h.effects.splice(0)) fx();
  await new Promise((r) => setImmediate(r));
  const view = render();
  const rendered = text(view);
  assert.match(rendered, /Backlot is MindInMotion's separate scheduling and production app\. Link a Backlot project only if you are syncing this script with production\./);
  assert.doesNotMatch(rendered, /Settings > AI/);
  const chooseBtn = all(view).find((el) => el.type === "button" && text(el.props.children) === "Choose Backlot project…");
  assert.ok(chooseBtn, "expected direct Choose Backlot project button");
  async function click(button: Element) {
    button.props.onClick();
    render();
    for (const fx of h.effects.splice(0)) fx();
    await new Promise((r) => setImmediate(r));
    render();
    for (const fx of h.effects.splice(0)) fx();
    await new Promise((r) => setImmediate(r));
    return render();
  }
  const linked = await click(chooseBtn);
  assert.deepEqual(invoked, ["backlot:production-state", "backlot:choose", "backlot:production-state"]);
  assert.match(text(linked), /Linked to Harbor Lights/);
  assert.match(text(linked), /Change project…/);
  const unlink = all(linked).find(el => el.type === "button" && text(el) === "Unlink");
  assert.ok(unlink);
  const unlinked = await click(unlink);
  assert.doesNotMatch(text(unlinked), /Harbor Lights/);
  assert.match(text(unlinked), /Choose Backlot project…/);
  assert.ok(!invoked.some(channel => channel.startsWith("ai:")));
});

test("Bridge modal pre-populates connection, preserves revisionLabel/castMode, checks duplicates, clears plan on baseline failure, and avoids legacy jargon", async () => {
  const invoked: string[] = [];
  let scriptParagraphs: engine.Paragraph[] = [
    { id: "h1", sceneId: "s1", sceneNumber: "1", type: "sceneHeading", runs: [{ text: "INT. OFFICE - DAY" }] },
    { id: "h2", sceneId: "s2", sceneNumber: "1", type: "sceneHeading", runs: [{ text: "EXT. STREET - DAY" }] },
  ];
  let baselineThrows = true;
  let unresolved: any[] = [{ incomingNumber: "1", heading: "INT. OFFICE - DAY", reason: "two matches", candidates: [{ sceneId: "b1", number: "1", heading: "INT. OFFICE - DAY" }] }];
  const session = {
    doc: new engine.ScreenplayDoc(),
    version: 1,
    readOnly: false,
    script: () => ({ titlePage: [], paragraphs: scriptParagraphs }),
  };
  const fixture = {
    session,
    app: { session, flushPending() {} },
    paginate: engine.paginate,
    baseline: null,
    acceptProductionBaseline: async () => { if (baselineThrows) throw new Error("disk full"); },
    invoke: async (channel: string) => {
      invoked.push(channel);
      if (channel === "backlot:current") return { title: "Harbor Lights", project: "/film/project.json", projectId: "p1" };
      if (channel === "backlot:choose") return { title: "Second Film", project: "/film2/project.json", projectId: "p2" };
      if (channel === "backlot:preview") return { id: "plan-1", title: "Second Film", project: "/film2/project.json", stagedPath: "/film2/.inklot-drafts/x.fdx", revision: 4, plan: { unresolved }, addedElements: 1, removedElements: 0, unresolved };
      if (channel === "backlot:apply") return { revision: 5, project: "Second Film", baseline: { version: 1, scenes: [], sentAt: "2026-12-06T00:00:00Z", projectId: "p2", revision: 5 } };
      return null;
    },
  };
  const h = createHooks();
  const mod = { exports: {} as { Bridge: (props: { close: () => void }) => unknown } };
  runInNewContext(bridgeJs, {
    module: mod, exports: mod.exports, fixture, hooks: h.api,
    require: (name: string) => { assert.equal(name, "@screenplay/engine"); return engine; },
  });
  const render = () => { h.reset(); return mod.exports.Bridge({ close: () => {} }); };
  const flush = async () => { await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r)); return render(); };

  // Mount triggers backlot:current auto-reconnect.
  render();
  for (const fx of h.effects.splice(0)) fx();
  let view = await flush();
  assert.deepEqual(invoked, ["backlot:current"]);
  assert.match(text(view), /Harbor Lights/);
  // No legacy/engineering jargon.
  assert.doesNotMatch(text(view), /\.inklot-drafts|immutable FDX copy|retained, not silently pruned|Cast reconciliation/i);

  // Edit castMode and revisionLabel, then pick another project -> user values must stay intact.
  const castSelect = all(view).find((el) => el.type === "select" && el.props["aria-label"] === "Backlot cast mode")!;
  castSelect.props.onChange({ target: { value: "sync" } });
  view = render();
  const labelInput = all(view).find((el) => el.type === "input" && el.props["aria-label"] === "Backlot revision label")!;
  assert.equal(labelInput.props.disabled, false);
  labelInput.props.onChange({ target: { value: "Pink Draft" } });
  view = render();

  const chooseBtn = all(view).find((el) => el.type === "button" && text(el.props.children) === "Choose open Backlot project…")!;
  chooseBtn.props.onClick();
  view = await flush();
  assert.match(text(view), /Second Film/);
  assert.equal(all(view).find((el) => el.type === "select" && el.props["aria-label"] === "Backlot cast mode")!.props.value, "sync");
  assert.equal(all(view).find((el) => el.type === "input" && el.props["aria-label"] === "Backlot revision label")!.props.value, "Pink Draft");

  // Duplicate scene numbers block preview before calling backlot:preview.
  const previewBtn = () => all(view).find((el) => el.type === "button" && /Preview captured draft|Review revised choices/.test(text(el.props.children)))!;
  previewBtn().props.onClick();
  view = await flush();
  assert.ok(!invoked.includes("backlot:preview"), "duplicate scene numbers must fail before staging");
  assert.match(text(view), /Duplicate scene numbers: 1/);

  // Fix duplicate scene numbers -> preview returns unresolved scene -> inline explanation + Review button near Apply.
  scriptParagraphs = [
    { id: "h1", sceneId: "s1", sceneNumber: "1", type: "sceneHeading", runs: [{ text: "INT. OFFICE - DAY" }] },
    { id: "h2", sceneId: "s2", sceneNumber: "2", type: "sceneHeading", runs: [{ text: "EXT. STREET - DAY" }] },
  ];
  previewBtn().props.onClick();
  view = await flush();
  assert.match(text(view), /Apply is disabled until the unmatched scene above is resolved and previewed again/);
  assert.equal(all(view).find((el) => el.type === "button" && text(el.props.children) === "Apply reviewed import…")!.props.disabled, true);

  // Resolve and re-preview -> Apply succeeds, acceptProductionBaseline throws -> plan MUST be cleared!
  unresolved = [];
  previewBtn().props.onClick();
  view = await flush();
  const applyBtn = all(view).find((el) => el.type === "button" && text(el.props.children) === "Apply reviewed import…")!;
  assert.equal(applyBtn.props.disabled, false);
  applyBtn.props.onClick();
  view = await flush();
  assert.match(text(view), /baseline could not be saved: disk full/);
  assert.equal(all(view).find((el) => el.type === "button" && text(el.props.children) === "Apply reviewed import…"), undefined, "spent Apply button must disappear after apply even if baseline save fails");
});
