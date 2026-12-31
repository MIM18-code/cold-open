import assert from "node:assert/strict";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import * as Y from "yjs";
import * as engine from "@screenplay/engine";

import { DocumentSession } from "../src/renderer/core/session.ts";
import type { PaginatedScript } from "../src/renderer/features/print/latest.ts";

type Component = (props: any) => Element;
interface Element {
  type: string | Component;
  props: Record<string, any>;
}

let javascript: string;
before(async () => {
  const mocks: Record<string, string> = {
    react: `
      export const useState = (value) => globalThis.hooks.useState(value);
      export const useRef = (value) => useState(() => ({ current: value }))[0];
      export const useMemo = (fn) => fn();
      export const useCallback = (fn) => fn;
      export const useEffect = () => {};
      export const useLayoutEffect = () => {};
      export const memo = (fn) => fn;
    `,
    "react/jsx-runtime": `export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx; export const Fragment = "fragment";`,
    "app.ts": "export const app = globalThis.fixture.app;",
    "hooks.ts": `
      export const useSession = () => globalThis.fixture.session;
      export const useSessionState = useSession;
      export const useDocVersion = () => globalThis.fixture.session.version;
    `,
    "live.ts": "export const usePaginatedScript = () => globalThis.fixture.layout;",
    "structure-data.ts": `
      import { useState } from "react";
      export const useKept = (_key, value) => useState(value);
      export const useKeptScroll = () => () => {};
      export const keptViews = () => new Map();
      export const useCaretScene = () => null;
      export const useArrivalFocus = () => {};
      export const revealScene = () => {};
    `,
    "shared.tsx": "export const EditableText = () => null; export const leaveField = (field) => field.blur(); export const PlanHeader = () => null; export const PlanningNotice = () => null; export const ReadOnlyNotice = () => null;",
  };
  const result = await build({
    entryPoints: [fileURLToPath(new URL("../src/renderer/features/story-map/view.tsx", import.meta.url))],
    bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
    packages: "external", loader: { ".css": "empty" },
    plugins: [{ name: "component-hooks", setup(plugin) {
      plugin.onResolve({ filter: /^react(?:\/jsx-runtime)?$|\/core\/(hooks|app)\.ts$|\/print\/live\.ts$|\/navigator\/(structure-data\.ts|shared\.tsx)$/ }, (args) => ({
        path: args.path.startsWith("react") ? args.path : args.path.split("/").at(-1)!, namespace: "mock",
      }));
      plugin.onLoad({ filter: /.*/, namespace: "mock" }, (args) => ({ contents: mocks[args.path]! }));
    } }],
  });
  javascript = result.outputFiles[0]!.text;
});

type Line = { id: string; type: engine.ElementType; text: string };
/** Four one-page scenes. `lines` adds paragraphs to scene n. */
function fixture(lines: (n: number) => Line[] = () => []) {
  const doc = new engine.ScreenplayDoc();
  doc.load({ titlePage: [], paragraphs: [1, 2, 3, 4].flatMap((n) => [
    { id: `s${n}`, sceneId: `s${n}`, type: "sceneHeading" as const, startsNewPage: true, runs: [{ text: `INT. ROOM ${n} - DAY` }] },
    ...lines(n).map(({ id, type, text }) => ({ id, type, runs: [{ text }] })),
  ]) });
  const point = engine.addStructurePoint(doc, { name: "Midpoint", position: 0.5, sceneId: "s3" });
  const session = new DocumentSession(doc);
  const fixture = { session, app: { session, toast() {} }, layout: null as PaginatedScript | null };
  const paginate = (): PaginatedScript => {
    const script = session.script();
    const pagination = engine.paginate(script, { locks: engine.pageLocks(doc) ?? undefined });
    return { sessionId: session.id, version: session.version, script, pagination };
  };
  let cursor = 0;
  let slots: unknown[] = [];
  const componentSlots = new Map<Component, unknown[]>();
  const module = { exports: {} as { StoryMapView: Component; blockLabel(width: number, number: string): string } };
  runInNewContext(javascript, {
    module, exports: module.exports, fixture,
    hooks: { useState(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], (value: unknown) => { slots[index] = value; }];
    } },
    require: (name: string) => {
      if (name === "yjs") return Y;
      assert.equal(name, "@screenplay/engine");
      return engine;
    },
  });
  const render = (component: Component, props = {}) => {
    cursor = 0;
    if (!componentSlots.has(component)) componentSlots.set(component, []);
    slots = componentSlots.get(component)!;
    return component(props);
  };
  const view = (layout: PaginatedScript | null = paginate()) => {
    fixture.layout = layout;
    const root = render(module.exports.StoryMapView);
    return typeof root.type === "function" ? render(root.type, root.props) : root;
  };
  return { doc, point, session, render, view, paginate, blockLabel: module.exports.blockLabel };
}

function elements(root: unknown): Element[] {
  if (Array.isArray(root)) return root.flatMap(elements);
  if (!root || typeof root !== "object" || !("props" in root)) return [];
  const element = root as Element;
  return [element, ...elements(element.props.children)];
}
function find(root: unknown, predicate: (element: Element) => boolean): Element {
  const element = elements(root).find(predicate);
  assert(element, "expected component control");
  return element;
}
const row = (f: ReturnType<typeof fixture>) => {
  const element = find(f.view(), (e) => typeof e.type === "function" && e.type.name === "PointRow");
  return f.render(element.type as Component, element.props);
};

test("the map waits for pages from the current document and opening edit", () => {
  const f = fixture();
  const old = f.paginate();
  f.session.edit(() => f.doc.insertText("s1", 0, "NEW "));
  const current = f.paginate();
  assert.ok(old.version < current.version);
  for (const layout of [null, old, { ...current, sessionId: "another document" }]) {
    const header = find(f.view(layout), (e) => e.props.count?.props.role === "status");
    assert.equal(header.props.count.props.children, "Counting pages…");
  }
  find(f.view(current), (e) => e.props["data-point-id"] === f.point.id);
});

test("a completed drag has its own undo entry before an immediate unpin", () => {
  const f = fixture();
  const label = find(f.view(), (e) => e.props.className === "story-map-marker-label");
  const pointer = { button: 0, clientX: 100, pointerId: 1, preventDefault() {},
    currentTarget: { setPointerCapture() {}, hasPointerCapture: () => false } };
  label.props.onPointerDown(pointer);
  label.props.onPointerMove({ ...pointer, clientX: 116 });
  label.props.onPointerUp(pointer);
  const moved = engine.structurePoints(f.doc)[0]!;
  assert.equal(moved.position, 0.75);
  find(row(f), (e) => e.type === "select").props.onChange({ target: { value: "" } });
  assert.equal(engine.structurePoints(f.doc)[0]!.sceneId, undefined);
  f.session.undo.undo();
  assert.deepEqual(engine.structurePoints(f.doc), [moved]);
  f.session.undo.undo();
  assert.deepEqual(engine.structurePoints(f.doc), [f.point]);
  f.session.undo.redo();
  assert.deepEqual(engine.structurePoints(f.doc), [moved]);
});

test("connector endpoints and dot use the same page scale as scene blocks", () => {
  const f = fixture();
  for (const zoom of [null, "Zoom in", "Zoom out"]) {
    if (zoom) find(f.view(), (e) => e.props["aria-label"] === zoom).props.onClick();
    const view = f.view();
    const track = find(view, (e) => typeof e.type === "function" && e.props.pixelsPerPage !== undefined);
    const blocks = f.render(track.type as Component, track.props);
    const scene = find(blocks, (e) => e.props["data-scene-id"] === "s3");
    const marker = find(view, (e) => e.props["data-point-id"] === f.point.id);
    const dot = find(view, (e) => e.props.className === "story-map-actual-dot");
    const connector = find(view, (e) => e.props.className === "story-map-connector");
    const actual = parseFloat(scene.props.style.left);
    const target = parseFloat(marker.props.style.left);
    assert.equal(target + parseFloat(dot.props.style.left), actual);
    assert.equal(target + parseFloat(connector.props.style.left), Math.min(target, actual));
    assert.equal(parseFloat(connector.props.style.width), Math.abs(actual - target));
  }
});

test("a deleted scene's stored pin stays selected and can be cleared without any scenes", () => {
  const f = fixture();
  f.session.edit(() => { for (const paragraph of [...f.doc.paragraphs()]) f.doc.deleteParagraph(paragraph.id); });
  const select = find(row(f), (e) => e.type === "select");
  assert.equal(select.props.value, "s3");
  select.props.onChange({ target: { value: "" } });
  assert.equal(engine.structurePoints(f.doc)[0]!.sceneId, undefined);
});


test("printed A-page labels reach the ruler, scene references and editable target", () => {
  const f = fixture();
  const pagination = engine.paginate(f.session.script());
  const labels = ["1", "2", "2A", "3"];
  pagination.pages.forEach((page, i) => { page.number = labels[i]!; });
  engine.lockPages(f.doc, pagination);
  for (let i = 0; i < 3; i++) find(f.view(), (e) => e.props["aria-label"] === "Zoom in").props.onClick();
  const view = f.view();
  assert.deepEqual(elements(view).filter((e) => e.props.className === "story-map-tick")
    .map((e) => e.props.children.props.children), labels);
  const track = find(view, (e) => typeof e.type === "function" && e.props.pixelsPerPage !== undefined);
  const scene = find(f.render(track.type as Component, track.props), (e) => e.props["data-scene-id"] === "s3");
  assert.match(scene.props["aria-label"], /page 2A$/);
  const target = find(row(f), (e) => typeof e.type === "function" && e.type.name === "TargetField");
  const input = find(f.render(target.type as Component, target.props), (e) => e.type === "input");
  assert.equal(input.props.value, "p. 2A");
  for (const [value, position] of [["3", 0.75], ["2a", 0.5]] as const) {
    input.props.onChange({ target: { value } });
    input.props.onBlur();
    assert.equal(engine.structurePoints(f.doc)[0]!.position, position);
  }
});

test("a scene block shows its heading where one fits, and its number whole or not at all", () => {
  const { blockLabel } = fixture();
  assert.equal(blockLabel(200, "16"), "across");
  assert.equal(blockLabel(40, "16"), "down");
  // Two digits fit across a 20 px block; four do not, so the number turns with the heading.
  assert.equal(blockLabel(20, "16"), "down");
  assert.equal(blockLabel(20, "116A"), "down-all");
  assert.equal(blockLabel(14, "16"), "down-all");
  assert.equal(blockLabel(4, "16"), "none");
});

test("the presence chart draws each character's scenes at the place and width of the scene blocks", () => {
  // Nell speaks in scenes 1 and 4 and stands in scene 2. Milo speaks once, in scene 3.
  const says = (n: number, name: string): Line[] => [{ id: `c${n}`, type: "character", text: name }, { id: `d${n}`, type: "dialogue", text: "Hello." }];
  const f = fixture((n) => (n === 2 ? [{ id: "a2", type: "action", text: "Nell waits." }] : says(n, n === 3 ? "MILO" : "NELL")));
  const view = f.view();
  const chart = find(view, (e) => typeof e.type === "function" && e.type.name === "PresenceChart");
  const rows = elements(f.render(chart.type as Component, chart.props)).filter((e) => e.props.row?.marks);
  assert.deepEqual(rows.map((e) => e.props.row.name), ["NELL", "MILO"]);
  assert.deepEqual(rows[0]!.props.row.marks.map((mark: any) => [mark.scene.sceneId, mark.number, mark.speeches]), [["s1", "1", 1], ["s2", "2", 0], ["s4", "4", 1]]);

  const track = find(view, (e) => typeof e.type === "function" && e.props.pixelsPerPage !== undefined);
  const blocks = elements(f.render(track.type as Component, track.props));
  const nell = f.render(rows[0]!.type as Component, rows[0]!.props);
  // Two whole pages, and three lines on the last one.
  assert.equal(nell.props["aria-label"], "NELL, in 3 scenes, 2 pages, Longest gap between lines: 2 pages, scenes 1 to 4");
  const marks = elements(nell).filter((e) => e.type === "button");
  assert.equal(marks.length, 3);
  for (const mark of marks) {
    const block = blocks.find((e) => e.props["data-scene-id"] === mark.props["data-scene-id"])!;
    assert.deepEqual([mark.props.style.left, mark.props.style.width], [block.props.style.left, block.props.style.width]);
    // At least 3 px wide, so a scene of a few lines can still be seen and clicked.
    assert.ok(Number.parseFloat(block.props.style.width) >= 3);
    assert.equal(mark.props.className.includes("speaks"), mark.props["data-scene-id"] !== "s2");
  }
  assert.equal(marks[1]!.props["aria-label"], "NELL, scene 2, INT. ROOM 2 - DAY, no lines");
  // One Tab stop for the whole chart.
  const stops = rows.flatMap((row) => elements(f.render(row.type as Component, row.props))).filter((e) => e.type === "button" && e.props.tabIndex === 0);
  assert.equal(stops.length, 1);
});

test("a chart with more characters than fit waits behind Show all", () => {
  const f = fixture((n) => Array.from({ length: 10 }, (_, i): Line[] => [
    { id: `c${n}-${i}`, type: "character", text: `GUEST ${"ABCDEFGHIJ"[i]}` }, { id: `d${n}-${i}`, type: "dialogue", text: "Hello." }]).flat());
  const chart = find(f.view(), (e) => typeof e.type === "function" && e.type.name === "PresenceChart");
  const draw = () => elements(f.render(chart.type as Component, { ...chart.props, limit: 6 }));
  const rows = () => draw().filter((e) => e.props.row?.marks).length;
  const button = () => draw().find((e) => e.props["aria-expanded"] !== undefined)!;
  assert.equal(rows(), 6);
  assert.equal(button().props.children, "Show all 10 characters");
  button().props.onClick();
  assert.equal(rows(), 10);
  assert.equal(button().props.children, "Show fewer");
});

test("an omitted scene is not counted, as in the navigator and the outline", () => {
  const f = fixture();
  const count = () => find(f.view(), (e) => typeof e.props.count === "string").props.count;
  assert.equal(count(), "4 scenes · 4 pages");
  engine.omitScene(f.doc, "s2");
  assert.match(count(), /^3 scenes · /);
});
