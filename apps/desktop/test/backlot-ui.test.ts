import assert from "node:assert/strict";
import { before, test } from "node:test";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import * as engine from "@screenplay/engine";

interface Element { type: unknown; props: Record<string, any> }
const all = (root: unknown): Element[] => Array.isArray(root) ? root.flatMap(all) : root && typeof root === "object" && "props" in root ? [root as Element, ...all((root as Element).props.children)] : [];
/** The control in the label with these words. */
const field = (root: unknown, name: string): Element => all(root).find((el) => el.type === "label" && text(el.props.children[0]) === name)!.props.children[1];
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
    export const useMemo = (fn) => fn();
    export const useRef = (current) => ({ current });
    export const useSyncExternalStore = (_subscribe, get) => get();
  `;
  const jsxMock = `export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx; export const Fragment = "fragment";`;
  const commonMocks: Record<string, string> = {
    react: reactMock,
    "react/jsx-runtime": jsxMock,
    "held-focus.ts": "export const useHeldFocus = () => {};",
    "app.ts": "export const app = globalThis.fixture.app;",
    "hooks.ts": "export const useApp = () => false; export const useSession = () => globalThis.fixture.session; export const useSessionState = () => globalThis.fixture.state; export const useScript = () => globalThis.fixture.script;",
    "platform.ts": "export const desktop = { invoke: (...args) => globalThis.fixture.invoke(...args) };",
    "errors.ts": "export const errorMessage = (e) => typeof e?.message === 'string' ? e.message : String(e);",
    "structure-data.ts": "export const revealScene = () => {};",
    "baseline.ts": "export const backlotPagination = (_session, script) => globalThis.fixture.paginate?.(script); export const sessionBaseline = () => globalThis.fixture.baseline; export const subscribeBaseline = () => () => {}; export const acceptProductionBaseline = (...args) => globalThis.fixture.acceptProductionBaseline(...args);",
    "settle.ts": "export const resolveSceneNumbersForDelivery = (...args) => globalThis.fixture.resolveSceneNumbersForDelivery?.(...args) ?? false;",
    "index.tsx": "export const collab = globalThis.fixture.collab;",
  };
  const bundleFile = async (rel: string) => {
    const out = await build({
      entryPoints: [fileURLToPath(new URL(rel, import.meta.url))],
      bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic", packages: "external", loader: { ".css": "empty" },
      plugins: [{ name: "backlot-ui-mocks", setup(plugin) {
        plugin.onResolve({ filter: /^react(?:\/jsx-runtime)?$|\/core\/(hooks|app|platform|errors)\.ts$|\/navigator\/structure-data\.ts$|^\.\/baseline\.ts$|\/revisions\/settle\.ts$|\/collab\/index\.tsx$|\/held-focus\.ts$/ }, (args) => ({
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
    session: { id: "script", path: null, fileHash: null, doc: new engine.ScreenplayDoc() }, state: { readOnly: false }, app: { openModal() {} },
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
  assert.match(rendered, /See which edits affect shoot days and call sheets\./);
  assert.doesNotMatch(rendered, /Settings > AI|Review Draft in Backlot|every scene is new|Added/);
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
  assert.match(text(linked), /Review Draft in Backlot/);
  assert.match(text(linked), /Change project…/);
  const unlink = all(linked).find(el => el.type === "button" && text(el) === "Unlink");
  assert.ok(unlink);
  const unlinked = await click(unlink);
  assert.doesNotMatch(text(unlinked), /Harbor Lights/);
  assert.match(text(unlinked), /Choose Backlot project…/);
  assert.ok(!invoked.some(channel => channel.startsWith("ai:")));
});

test("Production changes says once that a scene was omitted or deleted", () => {
  const scene = (n: number): engine.Paragraph[] => [
    { id: `h${n}`, sceneId: `s${n}`, sceneNumber: String(n), type: "sceneHeading", runs: [{ text: `INT. ROOM ${n} - DAY` }] },
    { id: `a${n}`, type: "action", runs: [{ text: "Rain." }] },
  ];
  const doc = engine.ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [1, 2, 3].flatMap(scene) });
  const baseline = { ...engine.productionSnapshot(doc.toScript()), projectId: "p1", sentAt: "2026-11-01T00:00:00Z" };
  engine.omitScene(doc, "s3");
  for (const id of ["h2", "a2"]) doc.deleteParagraph(id);
  const mod = { exports: {} as { ProductionPanel: () => unknown } };
  runInNewContext(panelJs, {
    module: mod, exports: mod.exports, hooks: createHooks().api, require: () => engine,
    fixture: { session: { doc }, state: { readOnly: false }, script: doc.toScript(), baseline, collab: { subscribe: () => () => {}, state: { mode: "idle", backlotProduction: [] } } },
  });
  const rows = all(mod.exports.ProductionPanel()).filter((el) => el.props.className === "production-change");
  assert.deepEqual(rows.map((row) => all(row.props.children).filter((el) => ["strong", "span"].includes(el.type as string)).map(text).join(" / ")),
    ["3 · INT. ROOM 3 - DAY / Omitted", "2 · INT. ROOM 2 - DAY / Omitted (removed from script)"]);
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
  assert.match(text(view), /temporary file on this Mac.*full FDX copy.*Anyone with access/);
  // No legacy/engineering jargon.
  assert.doesNotMatch(text(view), /\.inklot-drafts|immutable FDX copy|retained, not silently pruned|Cast reconciliation/i);

  // Edit castMode and revisionLabel, then pick another project -> user values must stay intact.
  const castSelect = field(view, "Cast updates");
  castSelect.props.onChange({ target: { value: "sync" } });
  view = render();
  const labelInput = field(view, "Revision label");
  assert.equal(labelInput.props.disabled, false);
  labelInput.props.onChange({ target: { value: "Pink Draft" } });
  view = render();

  const chooseBtn = all(view).find((el) => el.type === "button" && text(el.props.children) === "Change project…")!;
  chooseBtn.props.onClick();
  view = await flush();
  assert.match(text(view), /Second Film/);
  assert.equal(field(view, "Cast updates").props.value, "sync");
  assert.equal(field(view, "Revision label").props.value, "Pink Draft");

  // Duplicate scene numbers block preview before calling backlot:preview.
  const previewBtn = () => all(view).find((el) => el.type === "button" && /Preview changes|Update preview/.test(text(el.props.children)))!;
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
  assert.match(text(view), /Match the scene above and update the preview before updating Backlot/);
  assert.equal(all(view).find((el) => el.type === "button" && text(el.props.children) === "Update Backlot…")!.props.disabled, true);

  // Editing while preview is open shows a one-click Refresh preview button.
  // A failed Refresh preview (e.g. duplicate scene numbers) must preserve reviewed scene choices!
  const matchSelect = all(view).find((el) => el.type === "select" && el.props["aria-label"] === "Match draft scene 1")!;
  matchSelect.props.onChange({ target: { value: "match:b1" } });
  session.version = 2;
  scriptParagraphs = [
    { id: "h1", sceneId: "s1", sceneNumber: "1", type: "sceneHeading", runs: [{ text: "INT. OFFICE - DAY" }] },
    { id: "h2", sceneId: "s2", sceneNumber: "1", type: "sceneHeading", runs: [{ text: "EXT. STREET - DAY" }] },
  ];
  view = render();
  const refreshBtn = all(view).find((el) => el.type === "button" && text(el.props.children) === "Update preview");
  assert.ok(refreshBtn, "expected Refresh preview button after script edit");
  refreshBtn.props.onClick();
  view = await flush();
  assert.match(text(view), /Duplicate scene numbers: 1/);
  assert.equal(all(view).find((el) => el.type === "select" && el.props["aria-label"] === "Match draft scene 1")!.props.value, "match:b1", "failed Refresh preview must preserve previous scene decisions");

  // Once the duplicate is fixed, Refresh preview succeeds and clears Refresh button.
  scriptParagraphs = [
    { id: "h1", sceneId: "s1", sceneNumber: "1", type: "sceneHeading", runs: [{ text: "INT. OFFICE - DAY" }] },
    { id: "h2", sceneId: "s2", sceneNumber: "2", type: "sceneHeading", runs: [{ text: "EXT. STREET - DAY" }] },
  ];
  unresolved = [];
  all(view).find((el) => el.type === "button" && text(el.props.children) === "Update preview")!.props.onClick();
  view = await flush();
  assert.equal(all(view).find((el) => el.type === "button" && text(el.props.children) === "Update preview"), undefined, "Refresh preview clears once re-captured");

  // Apply succeeds, acceptProductionBaseline throws -> plan MUST be cleared!
  const applyBtn = all(view).find((el) => el.type === "button" && text(el.props.children) === "Update Backlot…")!;
  assert.equal(applyBtn.props.disabled, false);
  applyBtn.props.onClick();
  view = await flush();
  assert.match(text(view), /couldn't save the record of what was sent: disk full/);
  assert.equal(all(view).find((el) => el.type === "button" && text(el.props.children) === "Update Backlot…"), undefined, "spent Apply button must disappear after apply even if baseline save fails");
});

test("Bridge modal lists running Backlot projects for one-click connect when unlinked", async () => {
  const calls: unknown[][] = [];
  const session = {
    doc: new engine.ScreenplayDoc(),
    version: 1,
    readOnly: false,
    script: () => ({ titlePage: [], paragraphs: [] }),
  };
  const fixture = {
    session,
    app: { session, flushPending() {} },
    paginate: engine.paginate,
    baseline: null,
    acceptProductionBaseline: async () => {},
    invoke: async (channel: string, ...args: unknown[]) => {
      calls.push([channel, ...args]);
      if (channel === "backlot:current") return null;
      if (channel === "backlot:running") return [{ id: "run-1", title: "Harbor Lights" }];
      if (channel === "backlot:connect-running") return { title: "Harbor Lights", project: "/film/project.json", projectId: "p1" };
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
  render();
  for (const fx of h.effects.splice(0)) fx();
  let view = await flush();
  const connectBtn = all(view).find((el) => el.type === "button" && text(el.props.children) === "Connect to “Harbor Lights”");
  assert.ok(connectBtn, "expected one-click Connect button for running Backlot project");
  connectBtn.props.onClick();
  view = await flush();
  assert.equal(calls.some(([ch, id]) => ch === "backlot:connect-running" && id === "run-1"), true);
  assert.match(text(view), /Harbor Lights/);
});
