// What follows the script (pages, the navigator, the phone, the tracked changes) while co-writers type without a pause.
import assert from "node:assert/strict";
import { before, mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as engine from "@screenplay/engine";
import { ScreenplayDoc, type Paragraph } from "@screenplay/engine";
import { build } from "esbuild";
import * as diff from "lib0/diff";
import * as yjs from "yjs";
import type { Decoration } from "../src/renderer/core/editor-bridge.ts";

/** Enough of React to draw a component again when something it uses changes. */
let drawn: { slots: any[]; at: number; effects: (() => void)[]; draw(): void };
const react = {
  useState(initial: unknown) {
    const { slots, draw } = drawn, i = drawn.at++;
    if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
    return [slots[i], (next: unknown) => { slots[i] = typeof next === "function" ? next(slots[i]) : next; draw(); }];
  },
  useRef: (current: unknown) => react.useState(() => ({ current }))[0],
  useCallback: (run: unknown) => run,
  useEffect(run: () => void, deps: unknown[]) {
    const { slots, effects } = drawn, i = drawn.at++;
    if (!slots[i]?.every((dep: unknown, k: number) => dep === deps[k])) effects.push(run);
    slots[i] = deps;
  },
  useLayoutEffect: (run: () => void, deps: unknown[]) => react.useEffect(run, deps),
  useSyncExternalStore(subscribe: (onChange: () => void) => void, snapshot: () => unknown) {
    const { draw } = drawn;
    react.useEffect(() => subscribe(draw), []);
    return snapshot();
  },
  startTransition: (run: () => void) => run(),
};
function show(component: () => void) {
  const screen: typeof drawn = { slots: [], at: 0, effects: [], draw() {
    drawn = Object.assign(screen, { at: 0 });
    component();
    for (const run of screen.effects.splice(0)) run();
  } };
  screen.draw();
}

const stubs: Record<string, string> = {
  react: "module.exports = globalThis.fixture.react;",
  "react/jsx-runtime": "exports.jsx = exports.jsxs = () => null;",
  app: "exports.app = globalThis.fixture.app;",
  platform: "exports.desktop = globalThis.fixture.desktop;",
  runtime: `Object.assign(exports, { rememberProductionBaseline() {}, snapshot: () => { globalThis.fixture.captures++; return {}; }, claimKey: async (key) => key, attachPublisher() {}, setOneOffLink() {}, waitingIn: () => 0, toReview: () => 0, setToReview() {}, onPhones: () => () => {} });`,
  worker: "module.exports = globalThis.fixture.Worker;",
  unused: "exports.historyId = () => null; exports.collab = { name: 'Ana' };",
};
let bundled: string;
before(async () => {
  const result = await build({
    stdin: { resolveDir: fileURLToPath(new URL("../src/renderer", import.meta.url)), contents: `
      export { useScript } from "./core/hooks.ts";
      export { DocumentSession } from "./core/session.ts";
      export { default as phone } from "./features/phone/index.tsx";
      export { startLivePagination } from "./features/print/live.ts";
      export { paginateForPrint } from "./features/print/options.ts";
      export { default as review } from "./features/track-changes/index.tsx";
      export { setTracking, watchChanges } from "./features/track-changes/model.ts";
    ` },
    bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic", packages: "external", loader: { ".css": "empty" },
    plugins: [{ name: "stubs", setup(plugin) {
      plugin.onResolve({ filter: /^react(\/jsx-runtime)?$/ }, ({ path }) => ({ path, namespace: "stub" }));
      plugin.onResolve({ filter: /\/core\/(app|platform)\.ts$|^\.\/(app|runtime)\.ts$/ }, ({ path }) => ({ path: path.match(/(\w+)\.ts$/)![1]!, namespace: "stub" }));
      plugin.onResolve({ filter: /\?worker$/ }, () => ({ path: "worker", namespace: "stub" }));
      plugin.onResolve({ filter: /\/(history|table-read|collab)\/index\.tsx$|\/collab\/controller\.ts$/ }, () => ({ path: "unused", namespace: "stub" }));
      plugin.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({ contents: stubs[path]! }));
    } }],
  });
  bundled = result.outputFiles[0]!.text;
});

const LETTER_EVERY = 40;

/** The open script of one writer, with a co-writer. */
function start(linked = true) {
  const paragraphs = Array.from({ length: 60 }, (_, i): Paragraph => ({ id: `a${i}`, type: "action", runs: [{ text: "Rain falls on the lake. ".repeat(4) }] }));
  const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs }), theirs = ScreenplayDoc.fromUpdate(doc.encodeState());
  /** When each thing was last refreshed. */
  const seen: Record<string, number[]> = { pages: [], script: [], phone: [], changes: [] }, saw = (name: string) => void seen[name]!.push(Date.now());
  const app = {
    revision: 0, ui: {}, settings: {}, setting: (_key: string, fallback: unknown) => fallback,
    session: undefined as any, subscribe: () => () => {}, onSession: () => () => {}, refreshMenu() {}, toast: (message: string) => assert.fail(message),
    editor: { hasFocus: () => true, setPageBreaks: () => saw("pages"), setDecorations: () => saw("changes") },
  };
  class Worker {
    onmessage?: (event: { data: unknown }) => void;
    postMessage({ id, script, settings, locks }: any) {
      setTimeout(() => {
        const pagination = api.paginateForPrint(script, settings, locks);
        this.onmessage!({ data: { id, pagination } });
      }, 150);
    }
    terminate() {}
  }
  let sharingChanged = () => {};
  const desktop = {
    on(channel: string, listen: () => void) {
      if (channel === "phone:sharing-changed") sharingChanged = listen;
      return () => {};
    },
    async invoke(channel: string, _key: string, snapshot?: unknown) {
      if (channel === "phone:publish") return saw("phone");
      if (channel === "phone:inbox") return [];
      return { publishers: [], shared: linked && !!snapshot, needsSnapshot: linked && !snapshot };
    },
  };
  const fixture = { app, desktop, react, Worker, captures: 0 };
  Object.assign(globalThis, { fixture, Worker, location: { protocol: "file:" } });
  const module = { exports: {} as any }, modules: Record<string, unknown> = { "@screenplay/engine": engine, "lib0/diff": diff, yjs };
  new Function("module", "exports", "require", bundled)(module, module.exports, (name: string) => modules[name] ?? assert.fail(name));
  const api = module.exports, session = app.session = new api.DocumentSession(doc);
  let letters = 0;
  theirs.ydoc.on("update", (update: Uint8Array) => doc.applyUpdate(update, "relay"));
  return {
    api, app, session, doc, seen, saw, fixture,
    linkPhone() { linked = true; sharingChanged(); },
    /** The co-writer types for some seconds without a pause. */
    typing(seconds: number) {
      for (let ms = 0; ms < seconds * 1000; ms += LETTER_EVERY) {
        theirs.insertText("a3", letters++, "x");
        mock.timers.tick(LETTER_EVERY);
      }
    },
  };
}

test("an unshared script skips the phone reading until a recipient appears", async t => {
  const { api, app, fixture, linkPhone } = start(false);
  t.after(api.phone.activate(app));
  await new Promise(setImmediate);
  assert.equal(fixture.captures, 0);
  linkPhone();
  await new Promise(setImmediate);
  assert.equal(fixture.captures, 1);
});

test("pages, the navigator's script, tracked changes and the phone follow a co-writer who types without a pause", async (t) => {
  const { api, app, session, doc, seen, saw, typing } = start();
  t.after(() => mock.timers.reset());
  const stop = api.phone.activate(app);
  await new Promise(setImmediate);
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const stopReview = api.watchChanges(session, () => "Ana");
  api.setTracking(session, true);
  session.edit(() => doc.insertText("a9", 0, "Later, "));
  let script: unknown;
  show(() => { if (script !== (script = api.useScript())) saw("script"); });
  show(api.review.status[0].component);
  const stopPages = api.startLivePagination(app);
  const from = Date.now();
  typing(20);
  const late = Object.keys(seen).filter((name) => [...seen[name]!, Date.now()].some((time, i, times) => time - (times[i - 1] ?? from) > 2500));
  assert.deepEqual(late, [], "none is ever more than two and a half seconds behind");
  stop(); stopReview(); stopPages();
});

test("changing another line keeps the same click target for each pending mark", t => {
  const { api, app, session, doc, typing } = start();
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.after(() => mock.timers.reset());
  const stop = api.watchChanges(session, () => "Ana");
  t.after(stop);
  api.setTracking(session, true);
  session.edit(() => doc.insertText("a9", 0, "Later, "));
  session.edit(() => doc.insertText("a23", 0, "Dawn. "));
  let marks: Decoration[] = [], selections = 0;
  Object.assign(app, { emit() { selections++; } });
  app.editor.setDecorations = (_source?: string, next: Decoration[] = []) => { marks = next; };
  show(api.review.status[0].component);
  const click = (id: string) => {
    const handler = marks.find(mark => mark.paragraphId === id)?.onClick;
    assert.ok(handler);
    return handler;
  };
  const later = click("a9"), dawn = click("a23");
  assert.notEqual(later, dawn);
  typing(1);
  mock.timers.tick(150);
  assert.equal(click("a9"), later);
  assert.equal(click("a23"), dawn);
  later();
  click("a9")();
  dawn();
  assert.equal(selections, 2);
});

test("typing at five keys per second in a long review leaves time between redraws", t => {
  const { api, app, session, doc } = start();
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.after(() => mock.timers.reset());
  t.after(api.watchChanges(session, () => "Ana"));
  api.setTracking(session, true);
  for (let n = 0; n < 50; n++) {
    for (const at of [80, 65, 50, 35, 20, 5]) {
      session.edit(() => n % 2 ? doc.insertText("a" + n, at, "Dock") : doc.deleteText("a" + n, at, 3));
    }
  }
  let marks: Decoration[] = [], redraws = 0;
  app.editor.setDecorations = (_source?: string, list: Decoration[] = []) => { marks = list; redraws++; };
  show(api.review.status[0].component);
  show(api.review.panels[0].component);
  assert.equal(marks.length, 300);
  const copies = t.mock.method(doc, "paragraph");
  const scans = t.mock.method(doc.meta, "forEach");
  for (let n = 0; n < 32; n++) {
    session.edit(() => doc.insertText("a51", n + 5, "x"));
    mock.timers.tick(200);
  }
  mock.timers.tick(500);
  assert.equal(marks.length, 301);
  const latest = marks.find(m => m.paragraphId === "a51")!;
  assert.deepEqual([latest.from, latest.to], [5, 37]);
  assert.ok(redraws > 3 && redraws < 8, `${redraws} refreshes during 32 keys`);
  assert.equal(scans.mock.callCount(), 0, "the panel and status share positions with the active writer");
  assert.equal(copies.mock.callCount(), 0);
});

test("tracked changes waiting for review are not all read again for every letter a co-writer types", (t) => {
  const { api, app, session, doc, seen, typing } = start();
  t.after(() => mock.timers.reset());
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const stop = api.watchChanges(session, () => "Ana");
  api.setTracking(session, true);
  session.edit(() => doc.insertText("a9", 0, "Later, "));
  show(api.review.status[0].component);
  let renders = 0;
  show(() => { renders++; api.review.panels[0].component(); });
  const scans = t.mock.method(doc.meta, "forEach");
  typing(20);
  assert.ok(seen.changes!.length > 8);
  const passes = scans.mock.callCount();
  assert.equal(passes, 0, "500 remote letters on a different line need no full review");
  assert.ok(renders > 8 && renders < 25, `${renders} panel renders for 500 letters`);
  app.editor.hasFocus = () => false;
  const before = renders;
  session.edit(() => doc.meta.set("trackChanges.enabled", false));
  assert.ok(renders > before, "panel actions refresh immediately");
  assert.ok(scans.mock.callCount() > passes, "the panel reads the current proposals");
  stop();
});
