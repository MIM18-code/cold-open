// Zero-AI / first-time desktop UX: renders real React feature components in Node and verifies that a writer
// with no AI subscription and no Ollama never hits surprise popups, stale copy, or trapped flows.
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import * as engine from "@screenplay/engine";
import * as yjs from "yjs";
import * as diff from "lib0/diff";
import { DocumentSession } from "../src/renderer/core/session.ts";
import { AI_CHANNELS } from "../src/shared/channels/ai.ts";
import { DICTATION } from "../src/shared/channels/dictation.ts";

type Component = (props: object) => unknown;
interface Element { type: string | Component; props: Record<string, any> }
interface SettingsSection { id: string; title: string; order: number; component: Component }
interface Feature { settings?: SettingsSection[]; panels?: { id: string; component: Component }[] }
interface TestApi {
  modelManager: Feature;
  localFeatures: Feature;
  proofread: Feature;
  breakdown: Feature;
  DictationPanel: Component;
  DictationSettings: Component;
  dictationController: { formatText(text: string): Promise<void>; insertPlainTranscript(): void; unresolved(): boolean; discardTake(): void };
  dictationStore: { state: any };
  AiSettings: Component;
  ProofreadSettings: Component;
  ReaderPanel: Component;
  draftFormatter: { format(): Promise<void> };
  ScriptView: Component;
}

const mockModules: Record<string, string> = {
  react: `
    export const useState = (value) => globalThis.hooks.useState(value);
    export const useMemo = (fn) => fn();
    export const useEffect = (fn, deps) => globalThis.hooks.useEffect(fn, deps);
    export const useLayoutEffect = () => {};
    export const useCallback = (fn, deps) => globalThis.hooks.useCallback(fn, deps);
    export const useSyncExternalStore = (subscribe, snapshot) => {
      if (typeof subscribe === "function") subscribe(() => {});
      return snapshot();
    };
    export const useRef = (value) => globalThis.hooks.useState(() => ({ current: value }))[0];
    export const useContext = () => () => {};
    export const createContext = (value) => value;
    export const Fragment = "fragment";
    export class Component {}
  `,
  "react/jsx-runtime": `
    export const jsx = (type, props) => ({ type, props });
    export const jsxs = jsx;
    export const Fragment = "fragment";
  `,
  "hooks.ts": `
    export const useSession = () => globalThis.fixture.session;
    export const useScript = () => globalThis.fixture.session.script();
    export const useSessionState = () => globalThis.fixture.session;
    export const useDocVersion = () => globalThis.fixture.session.version;
    export const useSetting = (key, fallback) => [
      key in globalThis.fixture.settings ? globalThis.fixture.settings[key] : fallback,
      (value) => { globalThis.fixture.settings[key] = value; },
    ];
    export const useApp = (select) => select(globalThis.fixture.app);
    export const useEditor = () => globalThis.fixture.app.editor;
  `,
  "app.ts": "export const app = globalThis.fixture.app;",
  "platform.ts": `
    export const desktop = globalThis.fixture.desktop;
    export const isDesktop = true;
    export const messageBox = async (...args) => globalThis.fixture.messageBox(...args);
  `,
  "Boundary.tsx": "export const Boundary = ({ children }) => children;",
  "controller.ts": "export class EditorController { constructor(_el, session) { this.session = session; } focus() {} destroy() {} }",
  "worklet": 'export default "";',
};

let javascript: string;
before(async () => {
  const result = await build({
    stdin: {
      contents: `
        export { default as modelManager } from "./src/renderer/features/model-manager/index.tsx";
        export { default as localFeatures } from "./src/renderer/features/local-features/index.tsx";
        export { default as proofread, ProofreadSettings } from "./src/renderer/features/proofread/index.tsx";
        export { default as breakdown } from "./src/renderer/features/breakdown/index.tsx";
        export { DictationPanel } from "./src/renderer/features/dictation/Panel.tsx";
        export { DictationSettings } from "./src/renderer/features/dictation/Settings.tsx";
        export * as dictationController from "./src/renderer/features/dictation/controller.ts";
        export { store as dictationStore } from "./src/renderer/features/dictation/store.ts";
        export { AiSettings } from "./src/renderer/features/assistant/Settings.tsx";
        export { ReaderPanel } from "./src/renderer/features/table-read/panel.tsx";
        export { draftFormatter } from "./src/renderer/features/format-draft/index.tsx";
        export { ScriptView } from "./src/renderer/features/editor/view.tsx";
      `,
      resolveDir: fileURLToPath(new URL("..", import.meta.url)),
    },
    bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
    packages: "external", loader: { ".css": "empty", ".svg": "text" },
    plugins: [{ name: "zero-ai-mocks", setup(plugin) {
      plugin.onResolve({ filter: /^react(?:\/jsx-runtime)?$|\/core\/(hooks|app|platform)\.ts$|\/assistant\/Boundary\.tsx$|^\.\/controller\.ts$|\?url/ }, (args) => {
        if (args.path.includes("?url")) return { path: "worklet", namespace: "mock" };
        if (args.path === "./controller.ts" && !args.importer.includes("/features/editor/")) return undefined;
        const name = args.path.startsWith("react") ? args.path : args.path.split("/").at(-1)!;
        return { path: name, namespace: "mock" };
      });
      plugin.onLoad({ filter: /.*/, namespace: "mock" }, (args) => ({ contents: mockModules[args.path]! }));
    } }],
  });
  javascript = result.outputFiles[0]!.text;
});

const DEFAULT_SCRIPT: engine.Script = {
  titlePage: [],
  paragraphs: [
    { id: "s1", type: "sceneHeading", runs: [{ text: "INT. DINER - NIGHT" }] },
    { id: "a1", type: "action", runs: [{ text: "A figure sits alone." }] },
    { id: "c1", type: "character", runs: [{ text: "STRANGER" }] },
    { id: "d1", type: "dialogue", runs: [{ text: "Hello?" }] },
  ],
};

function load(script: engine.Script = DEFAULT_SCRIPT) {
  const session = new DocumentSession(engine.ScreenplayDoc.fromScript(script), { path: "/tmp/zero.fdx", format: "fdx", name: "Zero" });
  const modals: { id: string; props?: unknown }[] = [];
  const panels: { id: string; open?: boolean }[] = [];
  const toasts: { message: string; kind?: string }[] = [];
  const invoked: { channel: string; args: unknown[] }[] = [];
  const listeners = new Set<() => void>();
  const fixture = {
    session,
    settings: {} as Record<string, unknown>,
    invoke: async (_channel: string, ..._args: unknown[]): Promise<unknown> => undefined,
    messageBox: async () => 0,
    desktop: {
      invoke: (channel: string, ...args: unknown[]) => (invoked.push({ channel, args }), fixture.invoke(channel, ...args)),
      on: () => () => {},
      platform: "darwin",
    },
    app: {
      session,
      settings: {} as Record<string, unknown>,
      commands: [{ id: "draftFormat.run", accelerator: "CmdOrCtrl+Shift+Enter" }],
      ui: { modal: null as { id: string; props?: unknown } | null, rightPanel: "breakdown" as string | null, view: "script" },
      editor: {
        currentParagraphId: () => session.script().paragraphs[0]?.id ?? null,
        getSelection: () => null,
        setSelection() {},
        focus() {},
        revealParagraph() {},
        setDecorations() {},
        onSelectionChange: () => () => {},
        onPlainTextPaste: () => () => {},
      },
      openModal(id: string, props?: unknown) {
        this.ui.modal = { id, props };
        modals.push({ id, props });
      },
      togglePanel(id: string, open?: boolean) {
        panels.push({ id, open });
      },
      toast(message: string, kind?: string) {
        toasts.push({ message, kind });
      },
      flushPending() {},
      refreshMenu() {},
      setEditor() {},
      setting: <T,>(key: string, fallback: T) => (key in fixture.settings ? (fixture.settings[key] as T) : fallback),
      setSetting: async (key: string, value: unknown) => { fixture.settings[key] = value; },
      onSession: () => () => {},
      subscribe: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn); },
      runCommand: async () => undefined,
    },
  };
  const slots: unknown[] = [];
  const effects: (() => void)[] = [];
  let cursor = 0;
  const hooks = {
    useState(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      return [slots[index], (value: unknown) => {
        slots[index] = typeof value === "function" ? (value as (v: unknown) => unknown)(slots[index]) : value;
      }];
    },
    useEffect(fn: () => void, deps?: unknown[]) {
      const index = cursor++;
      const previous = slots[index] as unknown[] | undefined;
      if (!deps || !previous || deps.some((v, i) => previous[i] !== v)) effects.push(fn);
      slots[index] = deps;
    },
    useCallback(fn: unknown, deps: unknown[]) {
      const index = cursor++;
      const previous = slots[index] as { fn: unknown; deps: unknown[] } | undefined;
      if (!previous || deps.some((v, i) => previous.deps[i] !== v)) slots[index] = { fn, deps };
      return (slots[index] as { fn: unknown }).fn;
    },
  };
  const storage = new Map<string, string>();
  const module = { exports: {} as TestApi };
  runInNewContext(javascript, {
    module, exports: module.exports, fixture, hooks, console, crypto, structuredClone,
    setTimeout, clearTimeout, setInterval, clearInterval, AbortController, Uint8Array, TextEncoder, TextDecoder, URL, Blob, Event,
    requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
    window: { addEventListener() {}, removeEventListener() {}, dispatchEvent() {}, desktop: fixture.desktop },
    localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v) },
    require: (name: string) => {
      if (name === "@screenplay/engine") return engine;
      if (name === "yjs") return yjs;
      if (name === "lib0/diff") return diff;
      throw new Error(`Unexpected dependency: ${name}`);
    },
  });
  // Expand function components so tests see the whole rendered DOM tree.
  const expand = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(expand);
    if (!node || typeof node !== "object" || !("type" in node)) return node;
    const el = node as Element;
    if (typeof el.type === "function") return expand(el.type(el.props ?? {}));
    if (el.props?.children !== undefined) return { ...el, props: { ...el.props, children: expand(el.props.children) } };
    return el;
  };
  const render = (component: Component, props: object = {}) => {
    cursor = 0;
    const tree = expand(component(props));
    for (const effect of effects.splice(0)) effect();
    return tree;
  };
  return { api: module.exports, fixture, session, modals, panels, toasts, invoked, render };
}

function all(node: unknown, match: (e: Element) => boolean, out: Element[] = []): Element[] {
  if (Array.isArray(node)) for (const child of node) all(child, match, out);
  else if (node && typeof node === "object" && "props" in node) {
    const el = node as Element;
    if (match(el)) out.push(el);
    all(el.props.children, match, out);
  }
  return out;
}
function text(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  return node && typeof node === "object" && "props" in node ? text((node as Element).props.children) : "";
}
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 10));

test("Format Draft with no AI opens Set up AI (not Formatting models) before sending any text", async () => {
  const { api, fixture, modals, toasts } = load();
  const sent: string[] = [];
  fixture.invoke = async (channel) => {
    sent.push(channel);
    if (channel === DICTATION.readiness) return { state: "setup", message: "Formatting needs AI." };
    return undefined;
  };
  await api.draftFormatter.format();
  assert.deepEqual(modals.map((m) => m.id), ["ai.setup"]);
  assert.equal(sent.includes(DICTATION.format), false);
  assert.equal(toasts.length, 0, "no failure toast: nothing failed");
});

test("Format Draft that finds the formatter gone mid-request opens Set up AI and notifies", async () => {
  const { api, fixture, modals, toasts } = load();
  fixture.invoke = async (channel) => {
    if (channel === DICTATION.readiness) return { state: "ready" };
    if (channel === DICTATION.format) {
      return {
        takeId: 1, source: "text", transcript: "A figure sits alone.", elements: [], diagnostics: [], warnings: [], commands: [],
        timings: { transcribeMs: 0, formatMs: 1, totalMs: 1 }, error: "Set up the local formatting model, then try again.", needsFormatterSetup: true,
      };
    }
    return undefined;
  };
  await api.draftFormatter.format();
  assert.deepEqual(modals.map((m) => m.id), ["ai.setup"]);
  assert.equal(toasts.length, 1);
  assert.match(toasts[0]!.message, /Format Draft needs an AI provider or local formatting model/);
  assert.equal(toasts[0]!.kind, "info");
});

test("Dictate never pops Settings over the panel on formatting failure, offers inline Set up formatter and Insert plain transcript", async () => {
  const { api, fixture, session, modals, render } = load();
  fixture.invoke = async (channel) => {
    if (channel === DICTATION.format) {
      return {
        takeId: 1, source: "text", transcript: "First beat.\nSecond beat.", elements: [], diagnostics: [], warnings: [], commands: [],
        timings: { transcribeMs: 0, formatMs: 1, totalMs: 1 }, error: "Set up the local formatting model, then try again.", needsFormatterSetup: true,
      };
    }
    return undefined;
  };
  await api.dictationController.formatText("First beat.\nSecond beat.");
  assert.equal(modals.length, 0, "failed formatting must not forcibly open a modal over Dictate");
  assert.equal(api.dictationController.unresolved(), true);

  const tree = render(api.DictationPanel);
  const insertBtn = all(tree, (e) => e.type === "button" && text(e.props.children) === "Insert plain transcript");
  const setupBtn = all(tree, (e) => e.type === "button" && text(e.props.children) === "Set up formatter…");
  assert.equal(insertBtn.length, 1);
  assert.equal(setupBtn.length, 1);

  setupBtn[0]!.props.onClick();
  assert.deepEqual(modals.map((m) => m.id), ["ai.setup"]);

  insertBtn[0]!.props.onClick();
  const texts = session.script().paragraphs.map((p) => engine.plainText(p.runs));
  assert.deepEqual(texts.slice(-2), ["First beat.", "Second beat."]);
  assert.equal(api.dictationController.unresolved(), false, "inserting plain transcript settles the take");
});

test("Model Manager shows calm status message on initial Ollama failure, reserving role=alert for explicit actions", async () => {
  const { api, fixture, render } = load();
  fixture.invoke = async () => { throw new Error("fetch failed"); };
  const ModelManager = api.modelManager.settings![0]!.component;
  render(ModelManager);
  await flush();
  const initial = render(ModelManager);
  assert.equal(all(initial, (e) => e.props.role === "alert").length, 0);
  const statuses = all(initial, (e) => e.props.role === "status").map((e) => text(e));
  assert.ok(statuses.some((s) => /Ollama is not running/.test(s) && /Set up formatting on this Mac/.test(s)));

  const refreshBtn = all(initial, (e) => e.type === "button" && text(e.props.children) === "Refresh model status")[0]!;
  refreshBtn.props.onClick();
  await flush();
  const afterClick = render(ModelManager);
  assert.equal(all(afterClick, (e) => e.props.role === "alert").length, 1);
});

test("Table Read Assign distinct voices uses quiet AI call without popping setup modal and avoids claiming local model is installed", async () => {
  const { api, fixture, modals, render } = load();
  fixture.invoke = async (channel) => {
    if (channel === "table-read:status") {
      return {
        engines: [{
          id: "system", tier: "Built in", label: "Apple Premium voices", ready: true, available: true, note: "Ready",
          voices: [
            { id: "v1", label: "Alex", language: "en-US" },
            { id: "v2", label: "Samantha", language: "en-US" },
          ],
        }],
        models: [], cacheBytes: 0,
      };
    }
    if (channel === AI_CHANNELS.status) {
      return { active: { provider: "ollama", contextChars: 36000 }, providers: [{ provider: "ollama", ready: false }] };
    }
    return undefined;
  };
  render(api.ReaderPanel);
  await flush();
  const before = render(api.ReaderPanel);
  const fullText = text(before);
  assert.doesNotMatch(fullText, /the local model reads the character/);
  assert.match(fullText, /Optional AI can help cast ambiguous characters/);

  const assign = all(before, (e) => e.type === "button" && text(e.props.children) === "Assign distinct voices")[0]!;
  await assign.props.onClick();
  await flush();
  assert.deepEqual(modals, [], "Assign distinct voices must never pop Set up AI when falling back locally");
  const after = render(api.ReaderPanel);
  assert.match(text(after), /Voices were matched by name and pronouns/);
  assert.equal(all(after, (e) => e.type === "button" && text(e.props.children) === "Set up AI…").length, 1);
});

test("Local Features shows Ollama-specific copy when Ollama isn't running, keeping sign-in text only for ChatGPT", async () => {
  const { api, fixture, render } = load();
  const LocalFeatures = api.localFeatures.settings![0]!.component;
  fixture.invoke = async (channel) => {
    if (channel === AI_CHANNELS.status) return { active: { provider: "ollama" }, providers: [{ provider: "ollama", ready: false }] };
    if (channel === "table-read:models") return [];
    if (channel === "table-read:status") return { engines: [], models: [], memoryGB: 16, cacheBytes: 0 };
    return { helperPath: "", exists: false };
  };
  render(LocalFeatures);
  await flush();
  const ollamaTree = render(LocalFeatures);
  assert.doesNotMatch(text(ollamaTree), /Sign-in alone does not enable/);
  assert.match(text(ollamaTree), /Ollama is not running on this Mac yet/);

  const chatgptLoad = load();
  const LocalFeatures2 = chatgptLoad.api.localFeatures.settings![0]!.component;
  chatgptLoad.fixture.invoke = async (channel) => {
    if (channel === AI_CHANNELS.status) return { active: { provider: "chatgpt" }, providers: [{ provider: "chatgpt", ready: false }] };
    if (channel === "table-read:models") return [];
    if (channel === "table-read:status") return { engines: [], models: [], memoryGB: 16, cacheBytes: 0 };
    return { helperPath: "", exists: false };
  };
  chatgptLoad.render(LocalFeatures2);
  await flush();
  assert.match(text(chatgptLoad.render(LocalFeatures2)), /Sign-in alone does not enable an unavailable integration/);
});

test("Settings > Dictation checks real local server readiness and tucks raw Ollama fields under Advanced local server settings", async () => {
  const { api, fixture, modals, render } = load();
  fixture.invoke = async (channel) => {
    if (channel === DICTATION.formatter) return { where: "local", model: "qwen3.5:4b" };
    if (channel === DICTATION.check) return { helper: { ok: true, path: "/bin/h", message: "ok" }, server: { ok: false, models: [], message: "down" } };
    if (channel === DICTATION.status) return { helperPath: "", exists: false };
    return undefined;
  };
  render(api.DictationSettings);
  await flush();
  const tree = render(api.DictationSettings);
  const full = text(tree);
  assert.doesNotMatch(full, /Formatting uses qwen3\.5:4b on this Mac/);
  assert.match(full, /Local formatting is not set up yet\./);

  const details = all(tree, (e) => e.type === "details" && text(e).includes("Advanced local server settings"));
  assert.equal(details.length, 1);
  assert.equal(details[0]!.props.open, undefined, "Advanced local server settings must start collapsed");
  const detailsText = text(details[0]!);
  assert.match(detailsText, /Model server/);
  assert.match(detailsText, /Endpoint/);
  assert.match(detailsText, /Model/);
  assert.match(detailsText, /This server runs the model on this computer/);

  const setupLink = all(tree, (e) => e.type === "button" && text(e.props.children) === "Set up AI")[0]!;
  setupLink.props.onClick();
  assert.deepEqual(modals.map((m) => m.id), ["ai.setup"]);
});

test("Settings > AI opens with zero-AI note, moves proofreading checkboxes to Proofreading settings, and shows Backlot errors as alerts", async () => {
  const { api, fixture, render } = load();
  fixture.invoke = async (channel) => {
    if (channel === AI_CHANNELS.status) return { active: { provider: "ollama" }, encryption: true, chatgpt: { available: false, signedIn: false }, providers: [{ provider: "ollama", ready: false }] };
    if (channel === AI_CHANNELS.backlot) return { ok: false };
    if (channel === AI_CHANNELS.pickBacklot) return { ok: false, error: "That file is not a Backlot project." };
    return { models: [] };
  };
  render(api.AiSettings);
  await flush();
  const tree = render(api.AiSettings);
  assert.match(text(tree), /Writing, saving, and exporting never need AI\. Configure a provider below only if you want optional AI features\./);
  // Non-AI proofreading checkboxes are no longer inside Settings > AI.
  assert.doesNotMatch(text(tree), /Spelling/);

  const choose = all(tree, (e) => e.type === "button" && text(e.props.children) === "Choose…")[0]!;
  choose.props.onClick();
  await flush();
  const afterPick = render(api.AiSettings);
  const alerts = all(afterPick, (e) => e.props.role === "alert" && e.props.className === "ai-settings-error");
  assert.equal(alerts.length, 1);
  assert.match(text(alerts[0]!), /not a Backlot project/);

  // Dedicated Proofreading settings section registered on proofread feature has all non-AI finding kinds.
  const section = api.proofread.settings?.find((s) => s.title === "Proofreading");
  assert.ok(section, "Proofreading settings section should be registered");
  const proofTree = render(api.ProofreadSettings);
  for (const kind of engine.FINDING_KINDS.filter((k) => k !== "ai")) {
    assert.ok(text(proofTree).includes(engine.FINDING_KIND_LABELS[kind]), `missing toggle for ${kind}`);
  }
});

test("Breakdown panel uses neutral copy when no AI provider is ready and Blank Page hint is writing-first", async () => {
  const { api, fixture, render } = load();
  fixture.invoke = async (channel) => {
    if (channel === AI_CHANNELS.status) return { active: { provider: "ollama" }, providers: [{ provider: "ollama", ready: false }] };
    return undefined;
  };
  const BreakdownPanel = api.breakdown.panels![0]!.component;
  const panelTree = render(BreakdownPanel);
  assert.doesNotMatch(text(panelTree), /Suggestions from the local model/);
  assert.match(text(panelTree), /Cast comes from character cues\. Optional AI suggestions use your configured provider\./);

  const blank = load({ titlePage: [], paragraphs: [{ id: "empty", type: "sceneHeading", runs: [] }] });
  const viewTree = blank.render(blank.api.ScriptView);
  const welcome = all(viewTree, (e) => e.props.className === "editor-welcome");
  assert.equal(welcome.length, 1);
  const welcomeText = text(welcome[0]!);
  assert.match(welcomeText, /Writing, saving, and exporting never need AI/);
  assert.match(welcomeText, /Optional:/);
  assert.match(welcomeText, /Format Draft/);
  assert.doesNotMatch(welcomeText, /\bTab\b/);
});
