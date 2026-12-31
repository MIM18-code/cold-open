import assert from "node:assert/strict";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import * as engine from "@screenplay/engine";
import { backlotProductionFrom, backlotProductionsFrom, liveProductionState, ownColor, participantsFrom } from "../src/renderer/features/collab/presence.ts";

const field = (production: Record<string, unknown> = {}, user: Record<string, unknown> = { name: "Backlot", readOnly: true, app: "backlot" }) => ({
  user, cursor: null,
  production: { v: 1, projectId: "p1", revision: 418, at: "2026-12-03T17:04:11Z", complete: true, scenes: [["board-12", "h1", 3], ["board-40", null, 1]], ...production },
});
const states = (...list: unknown[]) => new Map(list.map((state, i) => [i + 1, state]));

test("only older desktop writers need to update before moving scenes together", () => {
  const older = { name: "Jo", app: "screenplay-desktop" };
  const people = participantsFrom(states({ user: older }, { user: older }, { user: { ...older, readOnly: true } },
    { user: { ...older, followsMoves: true } }, field()), 1);
  assert.deepEqual(people.filter(p => p.olderWriter).map(p => p.clientId), [2]);
});

test("a writer whose color is taken by someone with a lower client ID takes the first unused one", () => {
  const colors = (...list: string[]) => {
    const people = participantsFrom(states(...list.map(color => ({ user: { name: "Jo", color } }))), 0);
    return people.map(me => ownColor(people, me));
  };
  assert.deepEqual(colors("#2f6fdf", "#2f6fdf", "#b5442c"), ["#2f6fdf", "#2f7d4f", "#b5442c"]);
  const palette = Array.from({ length: 8 }, (_, id) => participantsFrom(new Map([[id, { user: { name: "Jo" } }]]), 0)[0]!.color);
  assert.deepEqual(colors(...palette, palette[0]!), [...palette, palette[0]!]);
});

test("Backlot's production field is read from its presence and turned into review flags", () => {
  const live = backlotProductionFrom(states(field()), "p1");
  assert.deepEqual(live, { projectId: "p1", revision: 418, at: "2026-12-03T17:04:11Z", complete: true, scenes: [["board-12", "h1", 3], ["board-40", null, 1]] });
  assert.deepEqual(liveProductionState(live!), { projectId: "p1", scenes: [
    { sceneId: "board-12", headingId: "h1", scheduled: true, issuedCallSheet: true },
    { sceneId: "board-40", scheduled: true, issuedCallSheet: false },
  ] });
  assert.equal(backlotProductionFrom(states(field()), "another"), null);
  // An incomplete field says how many scenes Backlot flagged; the key is read only then.
  assert.deepEqual(backlotProductionFrom(states(field({ complete: false, total: 1214 })), "p1")?.total, 1214);
  assert.equal(backlotProductionFrom(states(field({ total: 2 })), "p1")?.complete, true);
  // Older presence readers are not disturbed by the extra key.
  assert.equal(participantsFrom(states(field()), 0)[0]!.name, "Backlot");
});

test("a production field in any other shape, or from anyone but Backlot, is ignored whole", () => {
  const tuples = (n: number) => Array.from({ length: n }, (_, i) => [`s${i}`, null, 1]);
  const bad = [
    field({ scenes: tuples(5001) }), field({ v: 2 }), field({}, { name: "Maya", app: "screenplay-desktop" }), field({}, { name: "Backlot" }),
    field({ scenes: [["a", "h", 0]] }), field({ scenes: [["a", "h", 4]] }), field({ scenes: [["a", "h", 1.5]] }), field({ scenes: [["a", 7, 1]] }),
    field({ scenes: [["a", "h"]] }), field({ scenes: [["x".repeat(201), null, 1]] }), field({ scenes: [["a", "x".repeat(201), 1]] }), field({ scenes: new Array(1) }),
    field({ projectId: "x".repeat(201) }), field({ revision: 1.5 }), field({ at: "x".repeat(41) }), field({ complete: "yes" }), field({ scenes: "s1" }),
    { user: { name: "Backlot", app: "backlot" }, cursor: null },
  ];
  for (const state of bad) assert.equal(backlotProductionFrom(states(state), (state as any).production?.projectId ?? "p1"), null, JSON.stringify(state).slice(0, 200));
  assert.equal(backlotProductionsFrom(states(...bad)).length, 0);
});

test("a field over 32,768 bytes, a complete one whose count disagrees, or one naming a scene twice is ignored", () => {
  const long = Array.from({ length: 200 }, (_, i) => [`${i}`.padStart(199, "s"), null, 1]);
  assert.equal(backlotProductionFrom(states(field({ complete: false, total: 200, scenes: long })), "p1"), null);
  assert.ok(backlotProductionFrom(states(field({ complete: false, total: 200, scenes: long.slice(0, 100) })), "p1"));
  assert.equal(backlotProductionFrom(states(field({ total: 100 })), "p1"), null);
  assert.equal(backlotProductionFrom(states(field({ scenes: [["a", "h", 1], ["a", "h", 3]] })), "p1"), null);
  // Split parts share their source's heading id.
  assert.equal(backlotProductionFrom(states(field({ scenes: [["a", "h", 1], ["a2", "h", 3]] })), "p1")?.scenes.length, 2);
});

test("a field with an empty id, a negative revision or a count below its list is ignored", () => {
  for (const bad of [field({ projectId: "" }), field({ scenes: [["", null, 1]] }), field({ scenes: [["a", "", 1]] }), field({ revision: -1 }),
    field({ complete: false, total: 1 }), field({ complete: false, total: 2.5 })])
    assert.equal(backlotProductionsFrom(states(bad)).length, 0, JSON.stringify(bad.production));
  assert.equal(backlotProductionFrom(states(field({ complete: false, total: 2 })), "p1")?.total, 2);
});

test("of several Backlot fields for one project the highest revision wins", () => {
  const list = states(field({ revision: 3 }), field({ revision: 9, scenes: [["newest", null, 2]] }), field({ revision: 5 }), field({ projectId: "p2", revision: 1 }));
  assert.equal(backlotProductionFrom(list, "p1")?.revision, 9);
  assert.deepEqual(backlotProductionsFrom(list).map(f => [f.projectId, f.revision]), [["p1", 9], ["p2", 1]]);
});

// The production panel, rendered with React's hooks replaced so each render and effect is the test's to run.
type Component = (props: any) => Element;
interface Element { type: string | Component; props: Record<string, any> }
let javascript: string;
before(async () => {
  const mocks: Record<string, string> = {
    react: `
      export const useState = (value) => globalThis.hooks.useState(value);
      export const useEffect = (fn) => globalThis.hooks.effects.push(fn);
      export const useMemo = (fn) => fn();
      export const useRef = (current) => ({ current });
      export const useSyncExternalStore = (subscribe, get) => get();
    `,
    "held-focus.ts": "export const useHeldFocus = () => {};",
    "react/jsx-runtime": `export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx; export const Fragment = "fragment";`,
    "app.ts": "export const app = globalThis.fixture.app;",
    "hooks.ts": "export const useApp = () => false; export const useSession = () => globalThis.fixture.session; export const useSessionState = () => globalThis.fixture.state; export const useScript = () => globalThis.fixture.script;",
    "platform.ts": "export const desktop = { invoke: (...args) => globalThis.fixture.invoke(...args) };",
    "structure-data.ts": "export const revealScene = () => {};",
    "baseline.ts": "export const backlotPagination = () => undefined; export const sessionBaseline = () => globalThis.fixture.baseline; export const subscribeBaseline = () => () => {};",
    "index.tsx": "export const collab = globalThis.fixture.collab;",
  };
  const result = await build({
    entryPoints: [fileURLToPath(new URL("../src/renderer/features/backlot/production-panel.tsx", import.meta.url))],
    bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic", packages: "external", loader: { ".css": "empty" },
    plugins: [{ name: "panel-mocks", setup(plugin) {
      plugin.onResolve({ filter: /^react(?:\/jsx-runtime)?$|\/core\/(hooks|app|platform)\.ts$|\/print\/live\.ts$|\/navigator\/structure-data\.ts$|^\.\/baseline\.ts$|\/collab\/index\.tsx$|\/held-focus\.ts$/ }, (args) => ({
        path: args.path.startsWith("react") ? args.path : args.path.split("/").at(-1)!, namespace: "mock",
      }));
      plugin.onLoad({ filter: /.*/, namespace: "mock" }, (args) => ({ contents: mocks[args.path]! }));
    } }],
  });
  javascript = result.outputFiles[0]!.text;
});

function panel(options: { live?: unknown[]; reply?: unknown; readOnly?: boolean }) {
  const invoked: string[] = [], timers: (() => void)[] = [];
  const script: engine.Script = { titlePage: [], paragraphs: [{ id: "h1", sceneId: "s1", type: "sceneHeading", runs: [{ text: "EXT. PIER - NIGHT" }] }] };
  const fixture = {
    session: { doc: engine.ScreenplayDoc.fromScript(script) }, state: { readOnly: !!options.readOnly }, app: { openModal() {} },
    script,
    baseline: { version: 1, scenes: [], sentAt: "2026-11-01T10:00:00Z", projectId: "p1" },
    collab: { subscribe: () => () => {}, state: { mode: "guest", backlotProduction: options.live ?? [] } },
    invoke: async (channel: string) => { invoked.push(channel); return channel === "backlot:linked" ? null : options.reply; },
  };
  let slots: unknown[] = [], cursor = 0;
  const effects: (() => unknown)[] = [];
  const module = { exports: {} as { ProductionPanel: Component } };
  runInNewContext(javascript, { module, exports: module.exports, fixture, setInterval: (fn: () => void) => timers.push(fn), clearInterval: () => {},
    hooks: { effects, useState(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], (value: unknown) => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }];
    } },
    require: (name: string) => { assert.equal(name, "@screenplay/engine"); return engine; } });
  const render = () => { cursor = 0; effects.length = 0; return module.exports.ProductionPanel({}); };
  /** Render, run the effects the render registered (the first poll), and render what came back. */
  const settle = async () => { render(); for (const effect of effects.splice(0)) effect(); await new Promise(resolve => setImmediate(resolve)); return render(); };
  const setLive = (list: unknown[]) => { fixture.collab.state.backlotProduction = list; };
  /** The panel's next five-second poll, answered with reply. */
  const poll = async (reply: unknown) => { options.reply = reply; timers.at(-1)!(); await new Promise(resolve => setImmediate(resolve)); return render(); };
  return { settle, poll, invoked, render, setLive };
}
const all = (root: unknown): Element[] => Array.isArray(root) ? root.flatMap(all) : root && typeof root === "object" && "props" in root ? [root as Element, ...all((root as Element).props.children)] : [];
const text = (root: unknown): string => Array.isArray(root) ? root.map(text).join("") : typeof root === "string" || typeof root === "number" ? String(root) : root && typeof root === "object" && "props" in root ? text((root as Element).props.children) : "";
const handoffButton = (root: unknown) => all(root).find(e => e.type === "button" && text(e.props.children) === "Review Draft in Backlot…")!;
const live = (extra: Record<string, unknown> = {}) => ({ projectId: "p1", revision: 418, at: "2026-12-03T17:04:11Z", complete: true, scenes: [["board-12", "h1", 3]], ...extra });
const service = { source: "service", state: { projectId: "p1", scenes: [{ sceneId: "board-12", headingId: "h1", scheduled: true, issuedCallSheet: false }] }, revision: 418 };

test("the panel uses Backlot's live field for the handed-off project and then does not poll", async () => {
  const p = panel({ live: [live()], reply: service });
  const view = await p.settle();
  assert.match(text(view), /Live from Backlot/);
  assert.match(text(view), /Needs Backlot review · issued call sheet/);
  assert.deepEqual(p.invoked, ["backlot:linked"], "only read the local link, never poll production");
});

test("the panel falls back to Backlot on this Mac when the live field is for another project or is incomplete", async () => {
  for (const field of [live({ projectId: "p2" }), live({ complete: false, total: 1214 })]) {
    const p = panel({ live: [field], reply: service });
    const view = await p.settle();
    assert.deepEqual(p.invoked, ["backlot:production-state"]);
    assert.match(text(view), /From Backlot on this Mac/);
    assert.doesNotMatch(text(view), /Live from Backlot/);
    assert.match(text(view), /Needs Backlot review · scheduled/);
  }
});

test("an incomplete live field is shown, marked partial, when Backlot is not on this Mac", async () => {
  const p = panel({ live: [live({ complete: false, total: 1214 })], reply: { source: "none", reason: "not-running", message: "Backlot isn’t running. Open this project in Backlot to check schedule impacts." } });
  const view = await p.settle();
  assert.match(text(view), /Live from Backlot/);
  assert.match(text(view), /Backlot sent part of the list \(1 of 1,214 scenes\)\./);
  assert.match(text(view), /Needs Backlot review · issued call sheet/);
});

test("the live field never enables or disables the handoff button", async () => {
  for (const readOnly of [false, true]) for (const fields of [[], [live()], [live({ complete: false })], [live({ projectId: "p2" })]]) {
    const view = await panel({ live: fields, reply: service, readOnly }).settle();
    assert.equal(handoffButton(view).props.disabled, readOnly);
  }
});

test("while Backlot is closed the panel keeps the flags it last received, with their time", async () => {
  const p = panel({ reply: service });
  await p.settle();
  const view = await p.poll({ source: "none", reason: "not-running", message: "Backlot isn’t running. Open “Harbor Lights” in Backlot to check schedule impacts." });
  assert.match(text(view), /Backlot isn’t running\. Open “Harbor Lights” in Backlot/);
  assert.match(text(view), /From Backlot on this Mac, as of \d\d:\d\d/);
  assert.match(text(view), /Needs Backlot review · scheduled/);
  const newer = await p.poll({ source: "none", reason: "newer-backlot", message: "This Backlot is newer than Cold Open knows. Update Cold Open." });
  assert.match(text(newer), /newer than Cold Open knows/);
  assert.doesNotMatch(text(newer), /Needs Backlot review/);
});

test("when the live field takes over the earlier poll stops being current, so it is not shown when the field goes away", async () => {
  const p = panel({ reply: service });
  assert.match(text(await p.settle()), /From Backlot on this Mac/);
  p.setLive([live({ scenes: [["board-12", "h1", 1]] })]);
  assert.match(text(await p.settle()), /Live from Backlot/);
  p.setLive([]);
  const view = p.render();
  assert.doesNotMatch(text(view), /From Backlot on this Mac|Live from Backlot|Needs Backlot review/);
});

test("flags for another project do not hide a partial live list for the handed-off one", async () => {
  const other = { ...service, state: { ...service.state, projectId: "p2" } };
  const view = await panel({ live: [live({ complete: false, total: 1214 })], reply: other }).settle();
  assert.match(text(view), /Live from Backlot/);
  assert.match(text(view), /Backlot sent part of the list/);
  assert.doesNotMatch(text(view), /isn't the one this draft was last sent to/);
  assert.match(text(view), /Needs Backlot review · issued call sheet/);
  const alone = await panel({ reply: other }).settle();
  assert.match(text(alone), /isn't the one this draft was last sent to/);
  assert.doesNotMatch(text(alone), /Needs Backlot review/);
});

test("a closed Backlot's project file is labelled as the project file", async () => {
  const view = await panel({ reply: { source: "file", state: service.state, closed: true } }).settle();
  assert.match(text(view), /From the Backlot project file \(Backlot isn’t running\)/);
  assert.match(text(view), /Needs Backlot review · scheduled/);
});

test("flags kept from earlier are dropped once the project is no longer chosen or this Cold Open cannot read it", async () => {
  for (const reply of [{ source: "none", reason: "not-chosen", message: "Choose a Backlot project in Settings > AI, under Production data, to check schedule impacts." },
    { source: "none", reason: "newer-backlot", message: "This Backlot is newer than Cold Open knows. Update Cold Open." }]) {
    const p = panel({ reply: service });
    await p.settle();
    await p.poll(reply);
    const view = await p.poll({ source: "none", reason: "not-running", message: "Backlot isn’t running. Open this project in Backlot to check schedule impacts." });
    assert.doesNotMatch(text(view), /as of|Needs Backlot review/, reply.reason);
  }
});

test("the latest complete live list is kept, with its time, when Backlot then closes and its file cannot be read", async () => {
  const p = panel({ reply: service });
  await p.settle();
  p.setLive([live()]);
  await p.settle();
  // Backlot unlinks and closes; its file can't be read, so the next poll says it isn't running.
  p.setLive([]);
  const view = await p.poll({ source: "none", reason: "not-running", message: "Backlot isn’t running. Open “Harbor Lights” in Backlot to check schedule impacts." });
  assert.match(text(view), /Live from Backlot, as of \d\d:\d\d/);
  assert.match(text(view), /Needs Backlot review · issued call sheet/);
  assert.doesNotMatch(text(view), /From Backlot on this Mac/);
});
