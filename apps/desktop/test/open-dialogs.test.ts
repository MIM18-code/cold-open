// Dialogs and fields that stay open while a co-writer goes on editing. Each component is bundled with a small stand-in
// for React and for the app, drawn as a plain element tree, and its handlers called directly.
import assert from "node:assert/strict";
import { before, mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as engine from "@screenplay/engine";
import { plainText, ScreenplayDoc, type Paragraph } from "@screenplay/engine";
import { build } from "esbuild";
import { rendererModules } from "./renderer-modules.ts";

import type { Selection } from "../src/renderer/core/editor-bridge.ts";
import { decodeNative, encodeNative } from "../src/renderer/core/fileformat.ts";
import type { DocumentSession } from "../src/renderer/core/session.ts";
import { holdSelection, selectionNow, type Held } from "../src/renderer/features/editor/positions.ts";
import { anchorAt, createRecord, putRecord } from "../src/renderer/features/rewrite/records.ts";
import { HISTORY } from "../src/shared/channels/history.ts";

type Component = (props: any) => unknown;
interface Element { type: string | Component; props: Record<string, any> }

const stubs: Record<string, string> = {
  react: `
    const screen = () => globalThis.screen;
    export const useState = (initial) => screen().state(initial);
    export const useRef = (current) => screen().state(() => ({ current }))[0];
    export const useDeferredValue = (value) => value;
    export const useMemo = (make, deps) => screen().memo(make, deps);
    export const useCallback = (run, deps) => screen().memo(() => run, deps);
    export const useEffect = (run, deps) => screen().memo(() => screen().effects.push(run), deps);
    export const useLayoutEffect = useEffect;
    export const useImperativeHandle = (ref, make) => { if (ref) ref.current = make(); };
    export const useSyncExternalStore = (_subscribe, snapshot) => snapshot();
    export const startTransition = (run) => run();
    export const memo = (component) => component;
    export const lazy = (load) => load;
    export const Suspense = "suspense", Fragment = "fragment";
  `,
  "react/jsx-runtime": `export const jsx = (type, props) => ({ type, props }), jsxs = jsx, Fragment = "fragment";`,
  hooks: `
    const { app } = globalThis.fixture;
    export const useSession = () => app.session, useSessionState = useSession;
    export const useDocVersion = () => app.session.version;
    export const useScript = () => globalThis.fixture.drawn ?? app.session.script();
    export const useSetting = (_key, fallback) => [fallback, () => {}];
    export const useApp = (select) => select(app);
    export const useEditor = () => app.editor;
  `,
  app: "export const { app } = globalThis.fixture;",
  platform: "export const { desktop, messageBox } = globalThis.fixture, isDesktop = true;",
  collab: `export const collab = { name: "Ana", state: { mode: "idle" }, subscribe: () => () => {} }, NAME_SETTING = "name";`,
  worker: "export default class {}",
};
let bundled: string;
before(async () => {
  const result = await build({
    stdin: { resolveDir: fileURLToPath(new URL("../src/renderer/features", import.meta.url)), contents: `
      export { DocumentSession } from "../core/session.ts";
      export { EditableText, SynopsisField } from "./navigator/shared.tsx";
      export { editSectionTitle, editSynopsis } from "./navigator/structure-data.ts";
      export { default as titlePage, followTitleUndo, saveTitlePage } from "./title-page/index.tsx";
      export { fdxTitlePage, titlePageLines, withTitlePage } from "./title-page/titlepage.ts";
      export { default as tags } from "./tags/index.tsx";
      export { default as paste } from "./smart-paste/index.tsx";
      export { default as scenes } from "./scene-operations/index.tsx";
      export { default as history } from "./history/index.tsx";
      export { default as review } from "./track-changes/index.tsx";
      export { changes, setTracking, watchChanges } from "./track-changes/model.ts";
      export { PRONUNCIATION_KEY, ReaderExtras } from "./table-read/extras.tsx";
      export { Bridge } from "./backlot/bridge-modal.tsx";
      export { ProductionPanel } from "./backlot/production-panel.tsx";
      export { acceptProductionBaseline } from "./backlot/baseline.ts";
      export { daySidesHelp } from "./delivery/open.ts";
      export { NoteRow } from "./rewrite/panel.tsx";
      export { noteItems } from "./rewrite/notes.ts";
      export { PageLayoutDialog } from "./document-style/layout-dialog.tsx";
    ` },
    bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic", packages: "external", loader: { ".css": "empty" },
    plugins: [{ name: "stubs", setup(plugin) {
      plugin.onResolve({ filter: /^react(\/jsx-runtime)?$/ }, ({ path }) => ({ path, namespace: "stub" }));
      plugin.onResolve({ filter: /(?:\/core|^\.)\/(hooks|app|platform)\.ts$/ }, ({ path }) => ({ path: path.match(/(\w+)\.ts$/)![1]!, namespace: "stub" }));
      plugin.onResolve({ filter: /\/collab\/(index\.tsx|controller\.ts)$/ }, () => ({ path: "collab", namespace: "stub" }));
      plugin.onResolve({ filter: /\?worker$/ }, () => ({ path: "worker", namespace: "stub" }));
      plugin.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({ contents: stubs[path]! }));
    } }],
  });
  bundled = result.outputFiles[0]!.text;
});

const p = (id: string, type: Paragraph["type"], text: string): Paragraph => ({ id, type, runs: [{ text }] });
const SCRIPT = (): Paragraph[] => [
  p("act", "section", "ACT ONE"),
  p("h1", "sceneHeading", "INT. ROOM - DAY"), p("s1", "synopsis", "Nell waits."), p("a1", "action", "Nell opens the red door."),
  p("h2", "sceneHeading", "EXT. LAKE - DAY"), p("a2", "action", "Rain falls."),
];

/** The app with a script open, and a co-writer. */
function start() {
  const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: SCRIPT() });
  const modals: { id: string; props: any }[] = [], flushes = new Set<() => void>();
  let held: Held;
  const app = {
    session: undefined as unknown as DocumentSession, settings: {} as Record<string, unknown>, ui: { view: "script" }, views: [],
    // The editor's selection, which follows its text as the real one does.
    editor: {
      getSelection(): Selection { const now = selectionNow(doc, held)!; return { anchor: doc.positionAt(now.anchor)!, head: doc.positionAt(now.head)! }; },
      currentParagraphId: () => "a1", focus() {}, revealParagraph() {},
    },
    setting: (_key: string, fallback: unknown) => fallback, openModal: (id: string, props?: unknown) => modals.push({ id, props }), closeModal() {}, toast() {},
    onFlush: (run: () => void) => (flushes.add(run), () => flushes.delete(run)), flushPending: () => flushes.forEach((run) => run()),
  };
  const fixture = {
    app, drawn: undefined as unknown, answer: async () => 0, invoke: async (_channel: string, ..._args: any[]): Promise<unknown> => undefined,
    messageBox: () => fixture.answer(), desktop: { platform: "darwin", invoke: (channel: string, ...args: any[]) => fixture.invoke(channel, ...args), on: () => () => {} },
  };
  Object.assign(globalThis, { fixture });
  const modules: Record<string, unknown> = { ...rendererModules, "react-dom": {} }, module = { exports: {} as any };
  new Function("module", "exports", "require", bundled)(module, module.exports, (name: string) => modules[name] ?? assert.fail(name));
  const api = module.exports, session: DocumentSession = app.session = new api.DocumentSession(doc);
  return {
    api, app, fixture, session, modals,
    select: (paragraphId: string, from: number, to: number) => { held = holdSelection(doc, { anchor: { paragraphId, offset: from }, head: { paragraphId, offset: to } })!; },
    /** A co-writer's change, which this script then gets. */
    theirs(change: (doc: ScreenplayDoc) => void) {
      const copy = ScreenplayDoc.fromUpdate(doc.encodeState());
      change(copy);
      doc.applyUpdate(copy.encodeState(), "relay");
    },
    open: (feature: { modals: { component: Component }[] }, props: object = {}) => new Screen(feature.modals[0]!.component, { props, close() {} }),
    text: (id: string) => plainText(doc.paragraph(id).runs),
  };
}

function search(node: unknown, match: (element: Element) => unknown): Element | undefined {
  if (Array.isArray(node)) { for (const child of node) { const found = search(child, match); if (found) return found; } }
  if (!node || typeof node !== "object" || !("props" in node)) return undefined;
  return match(node as Element) ? node as Element : search((node as Element).props.children, match);
}

/** One component on the screen, drawn again after each change of its state. */
class Screen {
  effects: (() => void)[] = [];
  private slots: any[] = [];
  private at = 0;
  private stale = false;
  private tree: unknown;
  private component: Component;
  private props: object;
  constructor(component: Component, props: object) {
    this.component = component;
    this.props = props;
    this.draw();
  }
  state(initial: unknown) {
    const i = this.at++;
    if (!(i in this.slots)) this.slots[i] = typeof initial === "function" ? initial() : initial;
    return [this.slots[i], (next: unknown) => {
      const before = this.slots[i];
      this.slots[i] = typeof next === "function" ? next(before) : next;
      this.stale ||= !Object.is(before, this.slots[i]);
    }];
  }
  memo(make: () => unknown, deps?: unknown[]) {
    const i = this.at++, last = this.slots[i];
    if (!last || !deps || deps.some((value, k) => !Object.is(value, last.deps[k]))) this.slots[i] = { deps, value: make() };
    return this.slots[i].value;
  }
  draw(props: object = {}) {
    Object.assign(this.props, props);
    do {
      this.stale = false;
      this.at = 0;
      Object.assign(globalThis, { screen: this });
      this.tree = this.component(this.props);
      for (const run of this.effects.splice(0)) run();
    } while (this.stale);
  }
  find(match: (element: Element) => unknown) { return search(this.tree, match); }
  type(name: string, value: string | boolean) {
    const label = this.find(({ type, props }) => type === "label" && Array.isArray(props.children) && props.children[0]?.props?.children === name);
    (label ? label.props.children[1] : this.find(({ props }) => props.name === name || props["aria-label"] === name)!).props.onChange({ target: { value, checked: value } });
    this.draw();
  }
  press(label: string) {
    this.find(({ type, props }) => type === "button" && props.children === label)!.props.onClick();
    this.draw();
  }
  get alert() { return this.find(({ props }) => props.role === "alert")?.props.children; }
}
/** Lets promises run on. */
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(setImmediate); };

test("a field writes only the writer's own change, and shows a co-writer's once the writer leaves it", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { api, session, theirs, text } = start(), scene = { kind: "scene", id: "h1" };
    const field = new Screen(api.SynopsisField, { value: "Nell waits.", label: "Synopsis", onCommit: (change: any) => api.editSynopsis(scene, change) });
    const box = () => field.find(({ type }) => type === "textarea")!.props;
    const blur = () => { box().onBlur(); field.draw(); };

    box().onFocus();
    field.type("Synopsis", "Nell waits. ");
    mock.timers.tick(600);
    field.draw({ value: "Nell waits." });
    assert.equal(box().value, "Nell waits. ", "the pause keeps the space the writer just typed");
    field.type("Synopsis", "Nell waits. It rains.");
    theirs((doc) => doc.insertText("s1", 4, " Briggs"));
    field.draw({ value: "Nell Briggs waits." });
    assert.equal(box().value, "Nell waits. It rains.", "the field holds still under the writer");
    mock.timers.tick(600);
    assert.equal(text("s1"), "Nell Briggs waits. It rains.");
    field.type("Synopsis", "Nell waits. It rains hard.");
    blur();
    assert.equal(text("s1"), "Nell Briggs waits. It rains hard.");
    assert.equal(box().value, "Nell Briggs waits. It rains hard.");

    // Only looking changes nothing.
    box().onFocus();
    theirs((doc) => doc.rewriteText("s1", "Nell leaves."));
    field.draw({ value: "Nell leaves." });
    blur();
    assert.equal(text("s1"), "Nell leaves.");
    assert.equal(box().value, "Nell leaves.");

    // A synopsis that a co-writer deleted comes back as the writer has it.
    box().onFocus();
    field.type("Synopsis", "Nell leaves early.");
    theirs((doc) => doc.deleteParagraph("s1"));
    field.draw({ value: "" });
    blur();
    assert.deepEqual(session.script().paragraphs.map((q) => plainText(q.runs)).slice(1, 4), ["INT. ROOM - DAY", "Nell leaves early.", "Nell opens the red door."]);

    const title = new Screen(api.EditableText, { value: "ACT ONE", label: "Title", onCommit: (change: any) => api.editSectionTitle("act", change) });
    const input = () => title.find(({ type }) => type === "input")!.props;
    input().onFocus();
    title.type("Title", "ACT ONE: DAWN");
    theirs((doc) => doc.rewriteText("act", "THE ACT ONE"));
    input().onBlur();
    assert.equal(text("act"), "THE ACT ONE: DAWN");

    // Both writers make the same change, or two at one place: the same text on whichever Mac it comes together.
    const results = ["Nell ran.", ...Array<string>(8).fill("Nell SAT.")].map((mine) => {
      const both = start(), box = new Screen(both.api.EditableText, { value: "ACT ONE", label: "Title", onCommit: (change: any) => both.api.editSectionTitle("act", change) });
      box.find(({ type }) => type === "input")!.props.onFocus();
      box.type("Title", mine);
      both.theirs((doc) => doc.rewriteText("act", "Nell ran."));
      box.find(({ type }) => type === "input")!.props.onBlur();
      return both.text("act");
    });
    assert.equal(results[0], "Nell ran.");
    assert.equal(new Set(results.slice(1)).size, 1);
  } finally { mock.timers.reset(); }
});

test("the title page dialog saves only the fields that were typed in", () => {
  const { api, session, theirs, open, fixture } = start(), field = (key: string) => session.script().titlePage.find((f) => f.key === key)?.values.join("\n");
  const set = (fields: Record<string, string>) => (doc: ScreenplayDoc) => doc.meta.set("titlePage", Object.entries(fields).map(([key, value]) => ({ key, values: [value] })));
  const save = (dialog: Screen) => dialog.find(({ type }) => type === "form")!.props.onSubmit({ preventDefault() {} });
  theirs(set({ Title: "Rain", Author: "Ana" }));

  // The form is drawn from a script that waits for a pause in the typing, so the co-writer's change isn't in it yet.
  fixture.drawn = session.script();
  const dialog = open(api.titlePage);
  dialog.type("Title", "Hard Rain");
  theirs(set({ Title: "Rain", Author: "Ana & Ben", Contact: "ben@example.com" }));
  save(dialog);
  assert.deepEqual(["Title", "Author", "Contact"].map(field), ["Hard Rain", "Ana & Ben", "ben@example.com"]);

  const looked = open(api.titlePage);
  theirs(set({ Title: "Soft Rain" }));
  save(looked);
  assert.equal(field("Title"), "Soft Rain");

  const again = open(api.titlePage);
  again.type("Title", "Sleet");
  again.type("Title", "Soft Rain");
  theirs(set({ Title: "Night Train" }));
  save(again);
  assert.equal(field("Title"), "Night Train");
});

test("Undo of a title also takes it off the page that prints, when a co-writer's note is in the FDX value by then", () => {
  const { api, app, session, theirs } = start(), title = (text: string) => [{ key: "Title", values: [text] }];
  const printed = () => api.titlePageLines({ titlePage: [], fdx: session.script().fdx }).flatMap(({ runs }: Paragraph) => plainText(runs)).join(" ").toUpperCase();
  // A script from Final Draft has its title only there, in Final Draft's own layout.
  const page = api.fdxTitlePage({ fdx: api.withTitlePage({ rootAttrs: [], contentAttrs: [], before: [], after: [] }, title("Depot")) });
  page.attrs.push(["Own", "layout"]);
  session.doc.meta.set("fdx", { rootAttrs: [], contentAttrs: [], before: [], after: [page] });
  session.undo.clear();
  const stop = api.followTitleUndo(app.session);
  try {
    api.saveTitlePage(session, title("Station"));
    theirs((doc) => { const fdx = structuredClone(doc.meta.get("fdx")) as { after: unknown[] }; fdx.after.push({ name: "ScriptNotes", attrs: [], children: [] }); doc.meta.set("fdx", fdx); });
    for (const [step, now, not] of [["undo", "DEPOT", "STATION"], ["redo", "STATION", "DEPOT"], ["undo", "DEPOT", "STATION"]] as const) {
      session.undo[step]();
      assert.equal(session.script().titlePage[0]?.values[0]?.toUpperCase() ?? "DEPOT", now);
      if (step === "undo") assert.deepEqual(api.fdxTitlePage(session.script()), page);
      assert.ok(printed().includes(now) && !printed().includes(not), `${step}: ${printed()}`);
      assert.ok(session.script().fdx!.after.some((node) => node.name === "ScriptNotes"));
    }
    // Without a title the fields are as in the script from Final Draft, but not the page.
    for (const fields of [title("Station"), []]) { api.saveTitlePage(session, fields); session.undo.stopCapturing(); }
    theirs((doc) => doc.meta.set("fdx", { ...doc.meta.get("fdx") as object, before: [] }));
    for (const now of ["STATION", "DEPOT"]) { session.undo.undo(); assert.ok(printed().includes(now), printed()); }
    assert.deepEqual(api.fdxTitlePage(session.script()), page);
  } finally { stop(); }
});

test("the Pronunciations box saves what was changed in it", async () => {
  const { api, session, theirs } = start(), key = api.PRONUNCIATION_KEY, rule = (from: string, to: string) => ({ from, to });
  theirs((doc) => doc.meta.set(key, [rule("Mara", "Mah-rah"), rule("Nell", "Nel"), rule("Io", "Eye-oh")]));
  const box = new Screen(api.ReaderExtras, { player: { cues: [] }, voices: {}, options: {}, onExporting() {} });
  box.type("Project pronunciations", "Mara = Mah-ruh\nNell = Nel");
  theirs((doc) => doc.meta.set(key, [rule("Mara", "Mah-rah"), rule("Io", "Eye-oh"), rule("Leo", "Lay-oh")]));
  box.press("Save pronunciations");
  await settle(); box.draw();
  assert.equal(box.alert, undefined);
  assert.deepEqual(session.doc.meta.get(key), [rule("Mara", "Mah-ruh"), rule("Leo", "Lay-oh")]);
  assert.equal(box.find(({ type }) => type === "textarea")!.props.value, "Mara = Mah-ruh\nLeo = Lay-oh");
});

test("Tag Selected Text tags the selected words wherever a co-writer has moved them, and refuses other words", () => {
  const { api, session, theirs, select, open } = start();
  const tagged = () => session.script().paragraphs.flatMap((q) => q.runs.filter((run) => run.fdx?.TagNumber || run.fdx?.InklotTagId).map((run) => run.text)).join("");
  select("a1", 15, 23);
  const dialog = open(api.tags);
  theirs((doc) => { doc.insertText("a2", 0, "Hard "); doc.insertText("a1", 0, "Slowly, "); });
  dialog.press("Apply breakdown tag");
  assert.equal(dialog.alert, undefined);
  assert.equal(tagged(), "red door");

  session.undo.undo();
  const second = open(api.tags);
  theirs((doc) => doc.replaceText("a1", 23, 26, "blue"));
  second.press("Apply breakdown tag");
  assert.match(second.alert, /selection or draft changed/);
  assert.equal(tagged(), "");
});

test("Paste and Clean Up replaces the selected words while a co-writer types elsewhere, and never words that changed", async () => {
  const { api, app, modals, fixture, theirs, select, open, text } = start();
  fixture.invoke = async () => "blue gate";
  select("a1", 15, 23);
  const review = async () => {
    await api.paste.commands.find((c: { id: string }) => c.id === "paste.smart").run(app);
    const dialog = open(api.paste, modals.at(-1)!.props);
    dialog.type("Paste mode", "plain");
    return dialog;
  };
  const dialog = await review();
  theirs((doc) => { doc.insertText("a2", 0, "Hard "); doc.insertText("a1", 0, "Slowly, "); });
  dialog.press("Paste reviewed text");
  assert.equal(dialog.alert, undefined);
  assert.equal(text("a1"), "Slowly, Nell opens the blue gate.");

  select("a1", 23, 32);
  const second = await review();
  theirs((doc) => doc.insertText("a1", 28, "iron "));
  second.press("Paste reviewed text");
  assert.match(second.alert, /text you selected changed/);
  assert.equal(text("a1"), "Slowly, Nell opens the blue iron gate.");

  // While the clipboard is read.
  fixture.invoke = async () => { theirs((doc) => doc.replaceText("a1", 28, 32, "wood")); return "red gate"; };
  select("a1", 23, 37);
  for (const id of ["paste.smart", "paste.plain"]) {
    const command = api.paste.commands.find((c: { id: string }) => c.id === id);
    if (command) await assert.rejects(async () => command.run(app), /changed while reading the clipboard/);
    theirs((doc) => doc.replaceText("a1", 28, 32, "iron"));
  }
  assert.equal(text("a1"), "Slowly, Nell opens the blue iron gate.");
  fixture.invoke = async () => "blue gate";

  // With only a caret, its line has to be there still. Otherwise the caret is in the one above.
  select("a2", 5, 5);
  const third = await review();
  theirs((doc) => doc.deleteParagraph("a2"));
  third.press("Paste reviewed text");
  assert.match(third.alert, /spot in the script is gone/);
  assert.equal(text("h2"), "EXT. LAKE - DAY");
});

test("a paste whose place goes while the clipboard is read lands nowhere", async () => {
  for (const id of ["paste.smart", "paste.plain"]) {
    const { api, app, session, modals, fixture, theirs, select } = start();
    select("a2", 5, 5);
    fixture.invoke = async () => { theirs((doc) => doc.deleteParagraph("a2")); return "blue gate"; };
    await assert.rejects(async () => api.paste.commands.find((c: { id: string }) => c.id === id).run(app), /changed while reading the clipboard/);
    // The writer clicks elsewhere meanwhile.
    select("a1", 5, 5);
    fixture.invoke = async () => { select("h2", 3, 3); return "blue gate"; };
    await assert.rejects(async () => api.paste.commands.find((c: { id: string }) => c.id === id).run(app), /changed while reading the clipboard/);
    assert.equal(modals.length, 0);
    assert.ok(!session.doc.body.toString().includes("blue gate"));
    // A co-writer's typing before the caret moves it along, and the paste goes ahead.
    select("a1", 5, 5);
    fixture.invoke = async () => { theirs((doc) => doc.insertText("a1", 0, "Slowly, ")); return "blue gate"; };
    await api.paste.commands.find((c: { id: string }) => c.id === id).run(app);
    if (id === "paste.smart") assert.equal(modals.at(-1)?.id, "paste.review");
    else assert.ok(session.doc.body.toString().includes("Slowly, Nell blue gate"));
  }
});

test("Page Layout applies while a co-writer types, but not over a layout they changed", () => {
  const { api, session, theirs } = start(), top = () => engine.readStyle(session.script()).page.top;
  const open = () => new Screen(api.PageLayoutDialog, { close() {} });
  const dialog = open(), margin = (screen: Screen) => (screen.find(({ props }) => props["aria-label"] === "Top margin")!.props.onValue(1.5), screen.draw());
  margin(dialog);
  theirs((doc) => doc.insertText("a2", 0, "Hard "));
  dialog.press("Apply layout");
  assert.equal(dialog.alert, undefined);
  assert.equal(top(), 1.5);

  session.undo.undo();
  const second = open();
  margin(second);
  theirs((doc) => { const style = engine.readStyle(doc.toScript()); style.page.top = 2; engine.applyDocumentStyle(doc, style); });
  second.press("Apply layout");
  assert.match(second.alert, /page layout changed/);
  assert.equal(top(), 2);
});

test("Edit Scene splits at the cursor, also when a co-writer has typed before it", () => {
  const { api, session, theirs, select, open } = start();
  select("a1", 11, 11);
  const dialog = open(api.scenes);
  dialog.type("Action", "split");
  theirs((doc) => { doc.insertText("a2", 0, "Hard "); doc.insertText("a1", 0, "Slowly, "); });
  dialog.press("Split scene");
  assert.equal(dialog.alert, undefined);
  assert.deepEqual(session.script().paragraphs.map((q) => plainText(q.runs)).slice(3, 6), ["Slowly, Nell opens ", "INT. NEW LOCATION - DAY", "the red door."]);
});

test("Accept all decides the changes the writer was shown, and leaves what a co-writer writes meanwhile for review", async () => {
  const { api, session, fixture } = start(), { doc } = session;
  const stop = api.watchChanges(session, () => "Ana");
  api.setTracking(session, true);
  for (const id of ["a1", "a2"]) { session.edit(() => doc.insertText(id, 0, "Now ")); session.undo.stopCapturing(); }
  assert.equal(api.changes(doc).length, 2);
  const writer: DocumentSession = new api.DocumentSession(ScreenplayDoc.fromUpdate(doc.encodeState())), stopTheirs = api.watchChanges(writer, () => "Ben");
  fixture.answer = async () => {
    writer.edit(() => writer.doc.insertText("h2", 0, "Meanwhile, "));
    doc.applyUpdate(writer.doc.encodeState(), "relay");
    return 1;
  };
  const panel = new Screen(api.review.panels[0].component, {});
  panel.press("Accept all…");
  await settle();
  panel.draw();
  assert.equal(panel.alert, undefined);
  assert.deepEqual(api.changes(doc).map((c: { author: string; added: string }) => [c.author, c.added]), [["Ben", "Meanwhile, "]]);
  stop(); stopTheirs(); writer.destroy();
});

test("Draft History restores a version while a co-writer types", async () => {
  const { api, session, fixture, theirs, open, text } = start(), kept = encodeNative(session.doc, "Rain");
  const entry = { id: "v1", at: "2026-12-24T10:00:00Z", label: "First", named: true };
  session.historyId = "history";
  session.edit(() => session.doc.insertText("a2", 0, "Hard "));
  fixture.invoke = async (channel) => channel === HISTORY.list ? [entry] : channel === HISTORY.read ? kept : entry;
  fixture.answer = async () => (theirs((doc) => doc.insertText("a1", 0, "Slowly, ")), 0);
  const dialog = open(api.history);
  await settle(); dialog.draw(); await settle(); dialog.draw();
  dialog.find(({ props }) => props.onRestore)!.props.onRestore("");
  await settle(); dialog.draw();
  assert.equal(dialog.alert, undefined);
  assert.deepEqual(["a1", "a2"].map(text), ["Nell opens the red door.", "Rain falls."]);
});

test("Draft History keeps what a co-writer types while the draft before a restore is being saved", async () => {
  const { api, session, fixture, theirs, open, text } = start(), entry = { id: "v1", at: "2026-12-24T10:00:00Z", label: "First", named: true };
  let isFull = false, isBusy = false;
  const kept = encodeNative(session.doc, "Rain"), records: Uint8Array[] = [];
  session.historyId = "history";
  session.edit(() => session.doc.insertText("a2", 0, "Hard "));
  fixture.invoke = async (channel, request) => {
    if (channel === HISTORY.list) return [entry];
    if (channel === HISTORY.read) return kept;
    if (channel !== HISTORY.record) return entry;
    const count = records.push(request.data);
    await null;
    if (count === 1 || isBusy) theirs((doc) => doc.insertText("a2", 16, " A dog barks."));
    else if (isFull) throw new Error("The disk is full.");
    return entry;
  };
  const restore = async () => {
    const dialog = open(api.history);
    await settle(); dialog.draw(); await settle(); dialog.draw();
    records.length = 0;
    dialog.find(({ props }) => props.onRestore)!.props.onRestore("");
    await settle(); dialog.draw();
    return dialog.alert;
  };
  // Without a copy of what is there now, nothing is restored.
  isFull = true;
  assert.match((await restore())!, /disk is full/);
  assert.equal(text("a2"), "Hard Rain falls. A dog barks.");
  [isFull, isBusy] = [false, true];
  assert.match((await restore())!, /co-writers kept typing/);
  assert.ok(text("a2").startsWith("Hard Rain falls. A dog barks."));
  isBusy = false;
  const before = text("a2");
  assert.deepEqual([await restore(), text("a2")], [undefined, "Rain falls."]);
  assert.deepEqual(records.map((data) => plainText(decodeNative(data).doc.paragraph("a2").runs)), [before, "Hard Rain falls. A dog barks." + before.slice(16)]);
});

test("an alternate line swaps in while a co-writer types elsewhere, but not once its own line has changed", async () => {
  const { api, session, fixture, theirs, text } = start(), { doc } = session;
  const line = createRecord("alternative", "", "Nell shuts the door.", { anchor: anchorAt(doc, { paragraphId: "a1", offset: 0 }, { paragraphId: "a1", offset: 24 }) });
  session.edit(() => putRecord(doc, line));
  const row = new Screen(api.NoteRow, { item: api.noteItems(doc)[0], readOnly: false });
  const swap = async (meanwhile: string) => {
    fixture.answer = async () => (theirs((d) => d.insertText(meanwhile, 0, "Then ")), 0);
    row.press("Swap in…");
    await settle(); row.draw();
  };
  await swap("a1");
  assert.match(row.alert, /The script changed/);
  assert.equal(text("a1"), "Then Nell opens the red door.");
  await swap("a2");
  assert.equal(row.alert, undefined);
  assert.deepEqual(["a1", "a2"].map(text), ["Nell shuts the door.", "Then Rain falls."]);
});

test("what goes to Backlot is measured as its live link measures it, whatever paper this Mac prints on", async () => {
  const { api, app, session, fixture } = start(), { doc } = session;
  app.settings["print.paper"] = "a4";
  session.edit(() => { for (let i = 0; i < 40; i++) doc.insertParagraph(6 + i, p(`x${i}`, "action", "Rain.")); });
  let sent: engine.ProductionSnapshot | undefined;
  fixture.invoke = async (channel, _xml, _options, production) => {
    if (channel === "backlot:current") return { title: "Rain", project: "/rain/project.json", projectId: "p1" };
    if (channel === "backlot:preview") { sent = production.current; return { id: "plan", plan: {}, unresolved: [] }; }
    return null;
  };
  const dialog = new Screen(api.Bridge, { close() {} });
  await settle(); dialog.draw();
  dialog.press("Preview changes");
  await settle();
  const script = session.script();
  assert.deepEqual(sent, engine.productionSnapshot(script, engine.paginate(script, engine.scriptPaginationOptions(script))));

  await api.acceptProductionBaseline(session, { ...sent, sentAt: "2026-12-24T10:00:00Z", projectId: "p1" });
  assert.doesNotMatch(api.daySidesHelp(app, script), /differs/);
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const panel = new Screen(api.ProductionPanel, {});
    assert.ok(panel.find(({ props }) => props.children === "No production changes."));
    // A saved comparison still works before Backlot has replied on this Mac.
    session.edit(() => doc.insertText("x0", 0, "Heavy "));
    const offline = new Screen(api.ProductionPanel, {});
    assert.ok(offline.find(({ props }) => props.className === "production-change"));
    assert.equal(offline.find(({ props }) => props.children === "No production changes."), undefined);
  } finally { mock.timers.reset(); }
});
