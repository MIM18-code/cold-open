// Stopping a co-writing session or the one-off phone link from the menu, and the Leave text a relay host sees. The
// collab and phone features are bundled with stand-ins for React, the app, the controller and the main process,
// and their commands and panel handlers are called directly.
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { build, type Plugin } from "esbuild";
import * as engine from "@screenplay/engine";
import * as protocol from "@screenplay/relay/protocol";

type Component = (props: object) => unknown;
interface Element { type: string | Component; props: Record<string, any> }
interface Command { id: string; run: (app: unknown) => unknown }
interface Feature { commands: Command[]; panels?: { id: string; component: Component }[] }
interface TestApi { collab: Feature; phone: Feature }

const mockModules: Record<string, string> = {
  react: `
    export const useState = (value) => globalThis.hooks.useState(value);
    export const useMemo = (fn) => fn();
    export const useEffect = () => {};
    export const useLayoutEffect = () => {};
    export const useCallback = (fn) => fn;
    export const useSyncExternalStore = (subscribe, snapshot) => snapshot();
    export const useRef = (value) => globalThis.hooks.useState(() => ({ current: value }))[0];
    export const Fragment = "fragment";
  `,
  "react/jsx-runtime": `
    export const jsx = (type, props) => ({ type, props });
    export const jsxs = jsx;
    export const Fragment = "fragment";
  `,
  "hooks.ts": `
    export const useSession = () => globalThis.fixture.app.session;
    export const useSessionState = () => ({ path: "" });
    export const useDocVersion = () => 0;
    export const useScript = () => ({ titlePage: [], paragraphs: [] });
    export const useApp = (select) => select(globalThis.fixture.app);
    export const useEditor = () => null;
    export const useSetting = (key, fallback) => [fallback, () => {}];
  `,
  "app.ts": "export const app = globalThis.fixture.app;",
  "platform.ts": `
    export const desktop = globalThis.fixture.desktop;
    export const isDesktop = true;
    export const messageBox = async (options) => (globalThis.fixture.boxes.push(options), globalThis.fixture.response);
  `,
  "controller.ts": `
    export const NAME_SETTING = "collab.name";
    export const RELAY_SETTING = "collab.relayUrl";
    export const INCOMPLETE = "";
    export class CollabController {
      name = "Tester";
      folder = { eligible: () => false };
      get state() { return globalThis.fixture.state; }
      get undelivered() { return !!globalThis.fixture.undelivered; }
      subscribe() { return () => {}; }
      async stop() { globalThis.fixture.stops++; }
    }
  `,
};

function mocks(): Plugin {
  return { name: "component-mocks", setup(plugin) {
    plugin.onResolve({ filter: /^react(?:\/jsx-runtime)?$|\/core\/(hooks|app|platform)\.ts$|^\.\/controller\.ts$/ }, (args) => {
      // Only the collab feature's controller; other features have their own controller.ts.
      if (args.path === "./controller.ts" && !args.importer.endsWith("/collab/index.tsx")) return undefined;
      const name = args.path.startsWith("react") ? args.path : args.path.split("/").at(-1)!;
      return { path: name, namespace: "mock" };
    });
    plugin.onLoad({ filter: /.*/, namespace: "mock" }, (args) => ({ contents: mockModules[args.path]! }));
  } };
}

let javascript: string;
before(async () => {
  const result = await build({
    stdin: {
      contents: `
        export { default as collab } from "./src/renderer/features/collab/index.tsx";
        export { default as phone } from "./src/renderer/features/phone/index.tsx";
      `,
      resolveDir: fileURLToPath(new URL("..", import.meta.url)),
    },
    bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
    packages: "external", loader: { ".css": "empty", ".mp4": "empty" }, plugins: [mocks()],
  });
  javascript = result.outputFiles[0]!.text;
});

const SELF = { clientId: 1, name: "Tester", color: "#000", self: true, host: true, readOnly: false };
const OTHER = { clientId: 2, name: "Ada", color: "#fff", self: false, host: false, readOnly: false };

function load(state: Record<string, unknown>, response: number) {
  const invoked: string[] = [];
  const fixture = {
    state: { mode: "idle", status: "idle", participants: [], invite: null, readOnlyInvite: null, inviteRoute: null, readOnly: false, folder: { active: false }, ...state },
    response, stops: 0, undelivered: false,
    boxes: [] as { message: string; detail?: string }[],
    desktop: { invoke: async (channel: string) => (invoked.push(channel), undefined), on: () => () => {} },
    app: { session: { dirty: false }, toast() {}, subscribe: () => () => {}, onSession: () => () => {}, setting: (_k: string, fallback: unknown) => fallback },
  };
  const slots: unknown[] = [];
  let cursor = 0;
  const hooks = {
    reset() { cursor = 0; },
    useState(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      return [slots[index], (value: unknown) => { slots[index] = value; }];
    },
  };
  const module = { exports: {} as TestApi };
  const packages: Record<string, unknown> = {
    "@screenplay/engine": engine, "@screenplay/relay/protocol": protocol, "qrcode.react": { QRCodeSVG: () => null },
  };
  runInNewContext(javascript, {
    module, exports: module.exports, fixture, hooks, console, setTimeout, clearTimeout, queueMicrotask, URL, TextEncoder, TextDecoder,
    window: {}, localStorage: { getItem: () => null, setItem() {} },
    // Other packages (the relay client, Yjs) are only reached once a feature connects, which these tests never do.
    require: (name: string) => packages[name] ?? new Proxy({}, { get: () => function stub() {} }),
  });
  const command = (feature: Feature, id: string) => feature.commands.find((c) => c.id === id)!;
  return { api: module.exports, fixture, invoked, command, hooks };
}

function find(node: unknown, match: (element: Element) => boolean): Element | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = find(child, match);
      if (found) return found;
    }
    return undefined;
  }
  if (!node || typeof node !== "object") return undefined;
  const element = node as Element;
  if (match(element)) return element;
  return find(element.props?.children, match);
}

const text = (node: unknown): string =>
  Array.isArray(node) ? node.map(text).join("") : typeof node === "string" ? node : node && typeof node === "object" ? text((node as Element).props?.children) : "";

test("Stop Sharing from the menu asks before disconnecting co-writers", async () => {
  const kept = load({ mode: "host", status: "connected", inviteRoute: "lan", participants: [SELF, OTHER] }, 0);
  await kept.command(kept.api.collab, "collab.stop").run({});
  assert.equal(kept.fixture.boxes.length, 1);
  assert.equal(kept.fixture.boxes[0]!.message, "Stop sharing with your co-writers?");
  assert.equal(kept.fixture.stops, 0, "Keep leaves the session running");

  const stopped = load({ mode: "host", status: "connected", inviteRoute: "lan", participants: [SELF, OTHER] }, 1);
  await stopped.command(stopped.api.collab, "collab.stop").run({});
  assert.equal(stopped.fixture.stops, 1);

  const alone = load({ mode: "host", status: "connected", inviteRoute: "lan", participants: [SELF] }, 0);
  await alone.command(alone.api.collab, "collab.stop").run({});
  assert.equal(alone.fixture.boxes.length, 0, "nobody to disconnect, so no question, as in the panel");
  assert.equal(alone.fixture.stops, 1);
});

test("Leave Session from the menu asks before leaving", async () => {
  const kept = load({ mode: "guest", status: "connected", participants: [{ ...SELF, host: false }, { ...OTHER, host: true }] }, 0);
  await kept.command(kept.api.collab, "collab.leave").run({});
  assert.equal(kept.fixture.boxes[0]?.message, "Leave this session?");
  assert.equal(kept.fixture.stops, 0);

  const left = load({ mode: "guest", status: "connected", participants: [{ ...SELF, host: false }, { ...OTHER, host: true }] }, 1);
  await left.command(left.api.collab, "collab.leave").run({});
  assert.equal(left.fixture.stops, 1);
});

test("Leaving while reconnecting asks if something written here has not reached the others", async () => {
  // Nobody else is listed while the connection is down.
  const cutOff = { mode: "guest", status: "reconnecting", participants: [{ ...SELF, host: false }] };
  const nothing = load(cutOff, 0);
  await nothing.command(nothing.api.collab, "collab.leave").run({});
  assert.deepEqual([nothing.fixture.boxes.length, nothing.fixture.stops], [0, 1]);

  const kept = load(cutOff, 0);
  kept.fixture.undelivered = true;
  await kept.command(kept.api.collab, "collab.leave").run({});
  assert.match(kept.fixture.boxes[0]?.detail ?? "", /haven’t reached the other writers/);
  assert.equal(kept.fixture.stops, 0);
});

test("Stop One-Off Phone Link from the menu asks before stopping", async () => {
  const kept = load({}, 0);
  await kept.command(kept.api.phone, "phone.stop").run({});
  assert.equal(kept.fixture.boxes[0]?.message, "Stop sharing with the phone?");
  assert.ok(!kept.invoked.includes("phone:stop"), "Keep leaves the link working");

  const stopped = load({}, 1);
  await stopped.command(stopped.api.phone, "phone.stop").run({});
  assert.ok(stopped.invoked.includes("phone:stop"));
});

test("A relay host leaving is told that sharing again starts a new session, not that it can rejoin", async () => {
  const relayHost = { mode: "host", status: "connected", inviteRoute: "relay", participants: [SELF, OTHER] };
  const menu = load(relayHost, 0);
  await menu.command(menu.api.collab, "collab.leave").run({});
  const detail = menu.fixture.boxes[0]?.detail ?? "";
  assert.doesNotMatch(detail, /until you rejoin/);
  assert.match(detail, /Sharing again starts a new session/);

  const panel = load(relayHost, 0);
  const tree = panel.api.collab.panels![0]!.component({});
  const note = find(tree, (element) => element.props?.className === "collab-note" && text(element).startsWith("Leaving disconnects"));
  assert.match(text(note), /Sharing again starts a new session/);
  const leave = find(tree, (element) => element.props?.className === "button collab-stop")!;
  assert.equal(text(leave), "Leave session");

  // A guest's own invite still works, so the guest text keeps its promise.
  const guest = load({ mode: "guest", status: "connected", participants: [{ ...SELF, host: false }, { ...OTHER, host: true }] }, 0);
  await guest.command(guest.api.collab, "collab.leave").run({});
  assert.match(guest.fixture.boxes[0]?.detail ?? "", /until you rejoin/);
});
