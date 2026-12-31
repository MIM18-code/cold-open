import assert from "node:assert/strict";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import * as engine from "@screenplay/engine";
import * as yjs from "yjs";
import * as diff from "lib0/diff";
import { DocumentSession } from "../src/renderer/core/session.ts";
import type { PhoneInbox } from "../src/shared/channels/phone.ts";
import { DICTATION } from "../src/shared/channels/dictation.ts";

interface El {
  type: string | ((props: object) => El | null);
  props: Record<string, any>;
}

let bundleCode = "";

const mockModules: Record<string, string> = {
  react: `
    export const useState = (value) => globalThis.hooks.useState(value);
    export const useEffect = (fn, deps) => globalThis.hooks.useEffect(fn, deps);
    export const useLayoutEffect = (fn, deps) => globalThis.hooks.useEffect(fn, deps);
    export const useRef = (value) => globalThis.hooks.useState(() => ({ current: value }))[0];
    export const useSyncExternalStore = (_subscribe, get) => get();
  `,
  "react/jsx-runtime": `
    export const jsx = (type, props) => ({ type, props });
    export const jsxs = jsx;
    export const Fragment = "fragment";
  `,
  "qrcode.react": `export const QRCodeSVG = () => null;`,
  "hooks.ts": `
    export const useSession = () => globalThis.fixture.session;
    export const useSessionState = () => globalThis.fixture.session;
    export const useDocVersion = () => globalThis.fixture.session.version;
  `,
  "app.ts": `export const app = globalThis.fixture.app;`,
  "platform.ts": `
    export const desktop = globalThis.fixture.desktop;
    export const messageBox = async () => 1;
  `,
  "runtime.ts": `
    export const adoptLegacy = async () => undefined;
    export const attachPublisher = () => {};
    export const claimKey = async (k) => k;
    export const confirmStopSharing = async () => true;
    export const getOneOffRoom = () => "";
    export const moveInbox = async () => undefined;
    export const onPhones = () => () => {};
    export const phonesOn = () => 0;
    export const setToReview = () => {};
    export const waitingIn = () => 0;
    export const pathKey = async (p) => "a".repeat(64);
    export const publishers = new Map();
    export const setOneOffRoom = () => {};
    export const snapshot = () => ({ title: "Draft", revision: "r:1", cues: [] });
  `,
  "history.tsx": `export const historyId = () => null;`,
};

before(async () => {
  const result = await build({
    stdin: {
      contents: `export { PhonePanel } from "./src/renderer/features/phone/panel.tsx";`,
      resolveDir: fileURLToPath(new URL("..", import.meta.url)),
    },
    bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
    packages: "external", loader: { ".css": "empty" },
    plugins: [{
      name: "phone-panel-mocks",
      setup(plugin) {
        plugin.onResolve({ filter: /^react(?:\/jsx-runtime)?$|^qrcode\.react$|\/core\/(hooks|app|platform)\.ts$|^\.\/app\.ts$|^\.\/runtime\.ts$|\.\.\/history\/index\.tsx$/ }, (args) => {
          const name = args.path.startsWith("react") || args.path === "qrcode.react"
            ? args.path
            : args.path.includes("history") ? "history.tsx" : args.path.split("/").at(-1)!;
          return { path: name, namespace: "mock" };
        });
        plugin.onLoad({ filter: /.*/, namespace: "mock" }, (args) => ({ contents: mockModules[args.path]! }));
      },
    }],
  });
  bundleCode = result.outputFiles[0]!.text;
});

function walk(node: unknown): El[] {
  if (Array.isArray(node)) return node.flatMap(walk);
  if (!node || typeof node !== "object") return [];
  const el = node as El;
  if (typeof el.type === "function") return walk(el.type(el.props ?? {}));
  return [el, ...walk(el.props?.children)];
}

function textOf(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (!node || typeof node !== "object") return "";
  const el = node as El;
  if (typeof el.type === "function") return textOf(el.type(el.props ?? {}));
  return textOf(el.props?.children);
}

const flush = () => new Promise(r => setTimeout(r, 10));

function mountHarness(options: {
  session: DocumentSession;
  status: () => Record<string, unknown>;
  onInvoke?: (channel: string, args: unknown[]) => unknown;
}) {
  const modals: string[] = [];
  const toasts: string[] = [];
  const cleared: string[] = [];
  const invokes: { channel: string; args: unknown[] }[] = [];
  let slots: any[] = [], cursor = 0;
  const hooks = {
    reset() { slots = []; cursor = 0; },
    begin() { cursor = 0; },
    useState(init: unknown) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof init === "function" ? (init as () => unknown)() : init;
      return [slots[i], (next: unknown) => {
        slots[i] = typeof next === "function" ? (next as (v: unknown) => unknown)(slots[i]) : next;
      }];
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const i = cursor++;
      const prev = slots[i];
      if (prev && deps && prev.deps && deps.length === prev.deps.length && deps.every((d, k) => Object.is(d, prev.deps[k]))) return;
      prev?.cleanup?.();
      const entry = { deps, cleanup: undefined as void | (() => void) };
      slots[i] = entry;
      entry.cleanup = fn();
    },
  };
  const fixture = {
    session: options.session,
    app: {
      session: options.session,
      ui: { modal: null },
      flushPending() {},
      toast(msg: string) { toasts.push(msg); },
      clearToast(key: string) { cleared.push(key); },
      openModal(id: string) { modals.push(id); },
    },
    desktop: {
      on: () => () => {},
      invoke: async (channel: string, ...args: unknown[]) => {
        invokes.push({ channel, args });
        if (options.onInvoke) {
          const res = await options.onInvoke(channel, args);
          if (res !== undefined) return res;
        }
        if (channel === "phone:status") return options.status();
        return null;
      },
    },
  };
  const mod = { exports: {} as { PhonePanel: () => El } };
  runInNewContext(bundleCode, {
    module: mod, exports: mod.exports, hooks, fixture,
    crypto: globalThis.crypto, structuredClone, TextEncoder: globalThis.TextEncoder,
    document: { activeElement: null }, requestAnimationFrame: () => 0,
    Date, Math, JSON, Set, Map, Promise, Error, Object, Array, Number, String, Boolean,
    require: (id: string) => id === "@screenplay/engine" ? engine : id === "yjs" ? yjs : id === "lib0/diff" ? diff : (() => { throw new Error(`Unexpected require: ${id}`); })(),
  });
  const render = () => { hooks.begin(); return walk(mod.exports.PhonePanel()); };
  const unmount = () => { for (const s of slots) if (s?.cleanup) s.cleanup(); hooks.reset(); };
  return { render, unmount, modals, toasts, cleared, invokes };
}

const baseStatus = (inbox: PhoneInbox[], addresses = [{ address: "192.168.1.20", name: "en0" }]) => ({
  addresses, remembered: [], port: 4456, folderChosen: false, folderError: "", connectionError: "",
  tailscale: { installed: false, running: false, magicDns: false, https: false },
  active: false, liveRemembered: false, keepAwake: false, awake: false, url: "", revision: "",
  urlEncrypted: false, expiresAt: null, inbox,
});

test("nearby pairing comes before remote setup and power settings", async () => {
  const session = DocumentSession.untitled();
  const h = mountHarness({ session, status: () => baseStatus([]) });
  try {
    h.render(); await flush();
    h.render(); await flush();
    const tree = h.render();
    const start = tree.findIndex(n => n.type === "button" && textOf(n).includes("Start phone pairing"));
    assert.ok(start >= 0);
    assert.match(textOf(tree), /Use the same Wi-Fi on both devices/);
    assert.ok(tree.findIndex(n => n.type === "details" && n.props["aria-label"] === "Use from anywhere") > start);
    assert.ok(tree.findIndex(n => n.type === "input" && n.props["aria-label"]?.startsWith("Keep this Mac awake")) > start);
  } finally { h.unmount(); session.destroy(); }
});

test("typed Fountain writing sent to a scene destination accepts with zero AI and hides raw @CHARACTER", async () => {
  const session = DocumentSession.untitled();
  const headingId = session.script().paragraphs[0]!.id;
  session.edit(() => {
    session.doc.setType(headingId, "sceneHeading");
    session.doc.insertText(headingId, 0, "INT. HALL - DAY");
  });
  const inbox: PhoneInbox[] = [
    {
      id: "typed-scene-0001", kind: "scene-after", format: "fountain",
      text: "INT. KITCHEN - DAY\n\n@MARA\nKeep the door closed.",
      cueId: "", paragraphId: headingId, revision: "r:1", created: new Date().toISOString(), sourceText: "INT. HALL - DAY",
    },
    {
      id: "legacy-scene-0002", kind: "scene-end",
      text: "@ELI\nLeave the lamp on.",
      cueId: "", paragraphId: headingId, revision: "r:1", created: new Date().toISOString(), sourceText: "INT. HALL - DAY",
    },
  ];
  const h = mountHarness({ session, status: () => baseStatus(inbox) });
  try {
    h.render(); await flush();
    h.render(); await flush();
    const tree = h.render();
    assert.equal(h.invokes.filter(i => i.channel === DICTATION.format).length, 0, "typed Fountain scenes never invoke AI formatting");
    const renderedText = textOf(tree);
    assert.ok(!renderedText.includes("@MARA") && !renderedText.includes("@ELI"), "raw @CHARACTER cues are not rendered");
    assert.ok(renderedText.includes("MARA") && renderedText.includes("Keep the door closed."));
    const acceptButtons = tree.filter(n => n.type === "button" && textOf(n).trim() === "Accept scene");
    assert.equal(acceptButtons.length, 2);
    assert.ok(acceptButtons.every(b => !b.props.disabled), "Accept scene is enabled immediately with zero AI");

    acceptButtons[0]!.props.onClick();
    await flush(); await flush();
    assert.deepEqual(h.toasts, ["Scene inserted after the selected scene."]);
    assert.deepEqual(h.cleared, []);
    session.undo.undo();
    assert.deepEqual(h.cleared, ["phone.inserted"], "the message goes with the scene it describes");
  } finally { h.unmount(); session.destroy(); }
});

test("spoken scene dictation on a no-AI Mac stops retry loops, offers Set up formatter, Insert raw text, and Save to Cuts", async () => {
  const session = DocumentSession.untitled();
  const headingId = session.script().paragraphs[0]!.id;
  session.edit(() => {
    session.doc.setType(headingId, "sceneHeading");
    session.doc.insertText(headingId, 0, "INT. DOCK - NIGHT");
  });
  const inbox: PhoneInbox[] = [
    {
      id: "spoken-scene-0001", kind: "scene-end",
      text: "Mara looks out at the ferry lights and zips her coat.",
      cueId: "", paragraphId: headingId, revision: "r:1", created: new Date().toISOString(), sourceText: "INT. DOCK - NIGHT",
    },
    {
      id: "spoken-dict-0002", kind: "dictation",
      text: "Eli checks his watch again.",
      cueId: "", paragraphId: headingId, revision: "r:1", created: new Date().toISOString(), sourceText: "INT. DOCK - NIGHT",
    },
  ];
  const h = mountHarness({
    session,
    status: () => baseStatus(inbox),
    onInvoke: (channel) => {
      if (channel === DICTATION.format) {
        return { takeId: 1, source: "text", transcript: "", elements: [], diagnostics: [], warnings: [], commands: [],
          timings: { transcribeMs: 0, formatMs: 0, totalMs: 0 },
          error: "Set up the local formatting model, then try again.", needsFormatterSetup: true };
      }
      return undefined;
    },
  });
  try {
    h.render(); await flush();
    h.render(); await flush();
    h.render(); await flush();
    const tree = h.render();
    assert.equal(h.invokes.filter(i => i.channel === DICTATION.format).length, 1, "stops auto-retrying after needsFormatterSetup");
    const setupBtn = tree.find(n => n.type === "button" && textOf(n).trim() === "Set up AI…");
    const rawBtn = tree.find(n => n.type === "button" && textOf(n).trim() === "Insert raw text");
    const cutsBtn = tree.find(n => n.type === "button" && textOf(n).trim() === "Save to Cuts");
    const saveCutsReviewBtn = tree.find(n => n.type === "button" && textOf(n).trim() === "Save to Cuts for review");
    assert.ok(setupBtn, "Set up formatter button is shown");
    assert.ok(rawBtn && !rawBtn.props.disabled, "Insert raw text is enabled");
    assert.ok(cutsBtn && !cutsBtn.props.disabled, "Save to Cuts is enabled");
    assert.ok(saveCutsReviewBtn && !saveCutsReviewBtn.props.disabled, "Save to Cuts for review works immediately");
    assert.match(textOf(tree), /Save to Cuts for review works right away without formatting/);

    setupBtn.props.onClick();
    assert.deepEqual(h.modals, ["ai.setup"]);

    // Closing and reopening the Phone panel must not auto-retry DICTATION.format again.
    h.unmount();
    h.render(); await flush();
    h.render(); await flush();
    assert.equal(h.invokes.filter(i => i.channel === DICTATION.format).length, 1, "reopening Phone panel does not auto-retry in a loop");
  } finally { h.unmount(); session.destroy(); }
});

test("Remember this iPhone disables Start pairing on an unsaved script and Tailscale start shows certificate status", async () => {
  const session = DocumentSession.untitled();
  let releaseStart = () => {};
  const h = mountHarness({
    session,
    status: () => baseStatus([], [{ address: "100.64.0.1", name: "Tailscale · works away from home", tailscale: true } as any]),
    onInvoke: (channel) => {
      if (channel === "phone:start") return new Promise<null>(resolve => { releaseStart = () => resolve(null); });
      return undefined;
    },
  });
  try {
    h.render(); await flush();
    h.render(); await flush();
    let tree = h.render();
    const rememberBox = tree.find(n => n.type === "input" && n.props["aria-label"] === "Remember this iPhone")!;
    rememberBox.props.onChange({ target: { checked: true } });
    tree = h.render();
    const startBtn = tree.find(n => n.type === "button" && textOf(n).includes("Start phone pairing"))!;
    assert.equal(startBtn.props.disabled, true, "disabled when Remember this iPhone is checked on an unsaved script");
    assert.match(textOf(tree), /Save this script first to remember this iPhone\./);

    // Uncheck Remember and click Start on Tailscale -> shows Preparing Tailscale certificate status.
    tree.find(n => n.type === "input" && n.props["aria-label"] === "Remember this iPhone")!.props.onChange({ target: { checked: false } });
    tree = h.render();
    const tailStart = tree.find(n => n.type === "button" && textOf(n).includes("Start phone pairing"))!;
    assert.equal(tailStart.props.disabled, false);
    tailStart.props.onClick();
    tree = h.render();
    assert.match(textOf(tree), /Preparing Tailscale certificate…/);
    releaseStart();
    await flush();
  } finally { h.unmount(); session.destroy(); }
});
