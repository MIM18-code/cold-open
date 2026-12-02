import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { resolve } from "node:path";

// Drive useSpeech with stand-ins for React, AppState and the on-device recognizer, so the phase a writer sees can be
// checked against what the recognizer does and does not answer.
const root = resolve(import.meta.dirname, "..");
const stubs: Record<string, string> = {
  react: `let screens = {}, slots = [], cursor = 0;
    export function begin(screen = 0) { slots = screens[screen] ??= []; cursor = 0; }
    export function unmount(screen = 0) { for (const s of screens[screen] ?? []) if (s && s.effect) s.cleanup?.();
      screens[screen] = []; slots = screens[screen]; cursor = 0; }
    export function useState(value) { const i = cursor++, own = slots;
      if (!(i in own)) own[i] = typeof value === "function" ? value() : value;
      return [own[i], next => { own[i] = typeof next === "function" ? next(own[i]) : next; }]; }
    export function useRef(value) { return useState(() => ({ current: value }))[0]; }
    export function useEffect(fn, deps) { const i = cursor++, old = slots[i];
      if (old && deps.every((d, k) => d === old.deps[k])) return;
      old?.cleanup?.(); slots[i] = { effect: true, deps }; slots[i].cleanup = fn(); }`,
  "react-native": `export const appState = [];
    export const AppState = { addEventListener(_, fn) { appState.push(fn); return { remove() { appState.splice(appState.indexOf(fn), 1); } }; } };`,
  expo: `export const recognizer = { listeners: {}, calls: [], starts: [], startFails: [], auths: [], deferAuth: false,
      addListener(name, fn) { this.listeners[name] = fn; return { remove: () => { delete this.listeners[name]; } }; },
      authorize() { return this.deferAuth ? new Promise(ok => this.auths.push(ok)) : Promise.resolve(true); },
      start() { this.calls.push("start"); return new Promise((ok, fail) => { this.starts.push(ok); this.startFails.push(fail); }); },
      finish() { this.calls.push("finish"); }, cancel() { this.calls.push("cancel"); } };
    export class NativeModule {} export const requireNativeModule = () => recognizer;`,
};
const result = await build({ stdin: { contents: `export { useSpeech } from "./src/useSpeech";
  export { begin, unmount } from "react"; export { appState } from "react-native"; export { recognizer } from "expo";`,
  resolveDir: root },
  bundle: true, write: false, platform: "node", format: "esm",
  plugins: [{ name: "stubs", setup(b) {
    b.onResolve({ filter: /.*/ }, args => args.path in stubs ? { path: args.path, namespace: "stubs" } : undefined);
    b.onLoad({ filter: /.*/, namespace: "stubs" }, ({ path }) => ({ contents: stubs[path], resolveDir: root }));
  } }],
});
const hook = await import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0]!.text).toString("base64"));
const flush = () => new Promise(r => setImmediate(r));
const render = (screen = 0) => { hook.begin(screen); return hook.useSpeech(() => {}, () => {}); };
function fresh() {
  hook.unmount(); hook.recognizer.calls.length = 0; hook.recognizer.starts.length = 0;
  hook.recognizer.startFails.length = 0; hook.recognizer.auths.length = 0; hook.recognizer.deferAuth = false;
  render();
}

test("switching apps while dictation is starting shows Finishing, not Starting", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  fresh();
  void render().start();
  await flush();
  assert.equal(render().phase, "starting");
  for (const fn of [...hook.appState]) fn("background");
  assert.equal(render().phase, "finishing");
  hook.recognizer.starts[0]();
  await flush();
  assert.equal(render().phase, "finishing", "the late start answer leaves Finishing until the recognizer ends");
  t.mock.timers.tick(5000);
  hook.unmount();
});

test("a start that answers after the give-up timer and a second press does not show listening for the second", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  fresh();
  void render().start();
  await flush();
  render().finish();
  t.mock.timers.tick(5000);
  assert.equal(render().phase, "idle");
  void render().start();
  await flush();
  assert.equal(hook.recognizer.starts.length, 1, "the second take waits for the first start to answer");
  hook.recognizer.starts[0]();
  await flush();
  assert.equal(hook.recognizer.starts.length, 2);
  assert.equal(render().phase, "starting", "the first start's answer belongs to a take that was given up");
  hook.recognizer.starts[1]();
  await flush();
  assert.equal(render().phase, "listening");
  hook.unmount();
});

test("releasing and pressing again while authorization is pending starts the recognizer once", async () => {
  fresh();
  hook.recognizer.deferAuth = true;
  void render().start();
  await flush();
  render().finish();
  void render().start();
  await flush();
  hook.recognizer.auths[0](true);
  await flush();
  hook.recognizer.auths[1](true);
  await flush();
  assert.equal(hook.recognizer.calls.filter((c: string) => c === "start").length, 1);
  hook.recognizer.starts[0]();
  await flush();
  assert.equal(render().phase, "listening");
  hook.unmount();
});

test("a start that answers after the give-up timer is stopped when the next press was released before starting", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  fresh();
  void render().start();
  await flush();
  render().finish();
  t.mock.timers.tick(5000);
  hook.recognizer.deferAuth = true;
  void render().start();
  await flush();
  render().finish();
  hook.recognizer.auths[0](true);
  await flush();
  assert.equal(render().phase, "idle");
  const before = hook.recognizer.calls.length;
  hook.recognizer.starts[0]();
  await flush();
  assert.deepEqual(hook.recognizer.calls.slice(before), ["finish"], "the late recognizer is stopped");
  hook.unmount();
});

test("a failed start after release does not leave a give-up timer that cancels the next take", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  fresh();
  void render().start();
  await flush();
  render().finish();
  hook.recognizer.startFails[0](new Error("Audio session unavailable"));
  await flush();
  assert.equal(render().phase, "idle");
  // Start a new take within 5 seconds and let the old timer's window pass.
  void render().start();
  await flush();
  hook.recognizer.starts[1]();
  await flush();
  assert.equal(render().phase, "listening");
  t.mock.timers.tick(5000);
  assert.equal(render().phase, "listening");
  assert.equal(hook.recognizer.calls.includes("cancel"), false);
  hook.unmount();
});

test("a start that answers after its screen closed does not stop the recognizer a new screen started", async () => {
  fresh();
  void render().start();
  await flush();
  hook.unmount();
  render(1);
  void render(1).start();
  await flush();
  assert.equal(hook.recognizer.starts.length, 1, "the new screen's take waits for the old start to answer");
  const before = hook.recognizer.calls.length;
  hook.recognizer.starts[0]();
  await flush();
  assert.deepEqual(hook.recognizer.calls.slice(before), ["start"], "the closed screen leaves the new take alone");
  hook.recognizer.starts[1]();
  await flush();
  assert.equal(render(1).phase, "listening");
  hook.unmount(1);
});

test("a tapped start the recognizer never answers goes back to Dictate instead of staying on Starting", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  fresh();
  // The Capture screen's button is a tap and is off while starting, so nothing but the hook can end this.
  void render().toggle();
  await flush();
  assert.equal(render().phase, "starting");
  t.mock.timers.tick(15000);
  assert.equal(render().phase, "idle");
  assert.ok(hook.recognizer.calls.includes("cancel"));
  assert.match(render().error, /didn’t start/);
  // The abandoned start answering late is stopped and changes nothing on screen.
  const before = hook.recognizer.calls.length;
  hook.recognizer.starts[0]();
  await flush();
  assert.equal(render().phase, "idle");
  assert.deepEqual(hook.recognizer.calls.slice(before), ["finish"]);
  hook.unmount();
});

test("a timed-out start that later fails as cancelled keeps the plain message", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  fresh();
  void render().toggle();
  await flush();
  t.mock.timers.tick(15000);
  assert.match(render().error, /didn’t start/);
  // The native start, superseded while the audio session activated, now refuses instead of starting late.
  hook.recognizer.startFails[0](new Error("Dictation was cancelled before it started."));
  await flush();
  assert.equal(render().phase, "idle");
  assert.match(render().error, /didn’t start/);
  hook.unmount();
});

test("a retry after a timed-out start starts the recognizer though the old start never answers", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  fresh();
  void render().toggle();
  await flush();
  t.mock.timers.tick(15000);
  assert.equal(render().phase, "idle");
  // The old start is still pending and may never answer; the limit gave it up, so the retry doesn't wait for it.
  void render().toggle();
  await flush();
  assert.equal(hook.recognizer.starts.length, 2, "the retry starts the recognizer");
  hook.recognizer.starts[1]();
  await flush();
  assert.equal(render().phase, "listening");
  // The old start answering at last leaves the new take alone.
  const before = hook.recognizer.calls.length;
  hook.recognizer.starts[0]();
  await flush();
  assert.deepEqual(hook.recognizer.calls.slice(before), []);
  assert.equal(render().phase, "listening");
  hook.unmount();
});

test("a take pressed while a given-up start is still within its limit waits for that start to answer", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  fresh();
  void render().start();
  await flush();
  // Released while starting: Finishing gives up after 5 seconds, before the 15-second start limit.
  render().finish();
  t.mock.timers.tick(5000);
  assert.equal(render().phase, "idle");
  void render().start();
  await flush();
  assert.equal(hook.recognizer.starts.length, 1, "the new take does not start alongside the pending one");
  const before = hook.recognizer.calls.length;
  hook.recognizer.starts[0]();
  await flush();
  assert.deepEqual(hook.recognizer.calls.slice(before), ["start"], "the new take starts once the old start answered");
  hook.recognizer.starts[1]();
  await flush();
  assert.equal(render().phase, "listening");
  hook.unmount();
});
