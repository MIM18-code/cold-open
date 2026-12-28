import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { resolve } from "node:path";
import { formatInvite } from "@screenplay/relay/protocol";

// Drive useRemote's poll loop with stand-ins for React, the keychain, SQLite, the relay and the share sheet, so the
// status a writer sees can be checked against what the Mac answers.
const root = resolve(import.meta.dirname, "..");
const stubs: Record<string, string> = {
  react: `let slots = [], cursor = 0;
    export function begin() { cursor = 0; }
    export function unmount() { for (const s of slots) if (s && s.effect) s.cleanup?.(); slots = []; cursor = 0; }
    export function useState(value) { const i = cursor++;
      if (!(i in slots)) slots[i] = typeof value === "function" ? value() : value;
      return [slots[i], next => { slots[i] = typeof next === "function" ? next(slots[i]) : next; }]; }
    export function useRef(value) { return useState(() => ({ current: value }))[0]; }
    export function useEffect(fn, deps) { const i = cursor++, old = slots[i];
      if (old && deps.every((d, k) => d === old.deps[k])) return;
      old?.cleanup?.(); slots[i] = { effect: true, deps }; slots[i].cleanup = fn(); }`,
  "react-native": `export const appState = [];
    export const AppState = { addEventListener(_, fn) { appState.push(fn); return { remove() { appState.splice(appState.indexOf(fn), 1); } }; } };`,
  "expo-secure-store": `export const keychain = { raw: null };
    export async function getItemAsync() { return keychain.raw; }
    export async function setItemAsync() {} export async function deleteItemAsync() {}
    export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = 0;`,
  "expo-crypto": `import { randomUUID as uuid } from "node:crypto"; export const randomUUID = () => uuid();`,
  expo: `export const folder = { chosen: false, reads: 0, configured() { return this.chosen; }, deviceName: () => "iPhone", async read() { this.reads++; return null; }, async write() {} };
    export class NativeModule {} export const requireNativeModule = () => folder;`,
  "./crypto": `import { createHash } from "node:crypto";
    export const sha256 = async bytes => new Uint8Array(createHash("sha256").update(bytes).digest());`,
  "./link-crypto": `export { nodeLinkCrypto as linkCrypto } from "@screenplay/relay/sealed-node";`,
  "./live": `export const relay = {}; export const readScript = () => [];
    export function connect(pair, script, presence, status) { relay.status = status; return () => { relay.status = undefined; }; }`,
  "./production.ts": `export const folderProduction = () => ({});`,
  "./share.ts": `export const shared = [], sheet = { ok: true };
    export async function shareTakes(name, json) { shared.push(json); await sheet.gate; return sheet.ok; }`,
  "./store": `export const takes = [], ended = new Map(); export const UNPAIRED = "";
    export const listTakes = () => [...takes].sort((a, b) => b.created - a.created).map(t => ({ ...t }));
    export function saveTake(t) { takes.push({ ...t }); } export const saveNote = saveTake;
    export function mark(id, outcome, error) { Object.assign(takes.find(t => t.id === id) ?? {}, { outcome, error }); }
    export const endedPairing = room => ended.get(room); export function rememberEnd(room, reason) { ended.set(room, reason); }
    export const claimUnpairedNotes = () => 0, cachedRows = () => [], cacheRows = () => {},
      cachedProduction = () => undefined, cacheProduction = () => {};`,
};
const result = await build({ stdin: { contents: `export { useRemote } from "./src/useRemote"; export { begin, unmount } from "react";
  export { appState } from "react-native"; export { keychain } from "expo-secure-store"; export { relay } from "./live";
  export { takes, ended } from "./store"; export { shared, sheet } from "./share.ts"; export { folder } from "expo";`, resolveDir: root },
  bundle: true, write: false, platform: "node", format: "esm",
  plugins: [{ name: "stubs", setup(b) {
    b.onResolve({ filter: /.*/ }, args => args.path in stubs ? { path: args.path, namespace: "stubs" } : undefined);
    b.onLoad({ filter: /.*/, namespace: "stubs" }, ({ path }) => ({ contents: stubs[path], resolveDir: root }));
  } }],
});
const hook = await import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0]!.text).toString("base64"));

const room = "r".repeat(22);
const remembered = JSON.stringify({ v: 1, url: `https://mac.tail123.ts.net:4456/#${"t".repeat(43)}`,
  invite: formatInvite({ relay: "wss://mac.tail123.ts.net:4456", key: "k".repeat(22), room, readOnly: true }),
  remembered: true, deviceId: "device-123456789", scriptId: "a".repeat(64), expiresAt: null });
const flush = () => new Promise(r => setImmediate(r));
const render = () => { hook.begin(); return hook.useRemote(); };
async function paired() {
  hook.unmount(); hook.takes.length = 0; hook.ended.clear(); hook.shared.length = 0; hook.sheet.ok = true;
  hook.keychain.raw = remembered;
  render(); await flush();
  render(); await flush();
  return render();
}
async function poll() {
  for (const fn of [...hook.appState]) fn("active");
  await flush();
  return render();
}
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

test("a poll that succeeds after a failed one shows Live again while the relay is connected", async t => {
  let offline = true;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (offline) throw new TypeError("Network request failed");
    return answer(200, url.endsWith("/api/device") ? { open: true } : {});
  });
  hook.unmount(); hook.takes.length = 0; hook.ended.clear(); hook.keychain.raw = remembered;
  render(); await flush(); render();
  hook.relay.status("Live");
  await flush();
  assert.match(render().status, /^Can’t reach the Mac/, "one slow poll");
  offline = false;
  assert.equal((await poll()).status, "Live");
  hook.unmount();
});

test("only the Mac's revocation ends a remembered pairing; any other 403 is retried like an unreachable Mac", async t => {
  let reply = answer(403, { error: "Host refused." });
  t.mock.method(globalThis, "fetch", async () => reply.clone());
  assert.match((await paired()).status, /^Can’t reach the Mac/);
  assert.equal(hook.ended.size, 0);
  reply = answer(403, { error: "Origin refused." });
  assert.match((await poll()).status, /^Can’t reach the Mac/);
  assert.equal(hook.ended.size, 0, "the pairing still polls");
  reply = answer(403, { error: "This Mac revoked the pairing" });
  assert.equal((await poll()).status, "This Mac revoked the pairing");
  assert.equal(hook.ended.get(room), "This Mac revoked the pairing");
  hook.unmount();
});

test("takes sent by AirDrop with no decision from the Mac can be sent again", async t => {
  t.mock.method(globalThis, "fetch", async () => { throw new TypeError("Network request failed"); });
  await paired();
  hook.takes.push({ id: "receipt-123456789", room, kind: "note", text: "Lamp.", paragraphId: "p", sourceText: "",
    scene: "Scene 1", created: Date.now(), outcome: "pending" });
  assert.equal(await render().sendToMac(), 1);
  assert.equal(hook.takes[0].outcome, "airdropped");
  // The AirDrop was declined or failed: the share sheet cannot tell.
  assert.equal(await render().sendToMac(), 1);
  assert.equal(hook.shared.length, 2);
  assert.equal(JSON.parse(hook.shared[1]).takes[0].id, "receipt-123456789");
  hook.unmount();
});

test("AirDrop again moves on to the next 100 undecided takes after each share and wraps to the first", async t => {
  t.mock.method(globalThis, "fetch", async () => { throw new TypeError("Network request failed"); });
  await paired();
  const start = Date.now();
  for (let i = 0; i < 250; i++) hook.takes.push({ id: `receipt-${String(i).padStart(9, "0")}`, room, kind: "note",
    text: "Lamp.", paragraphId: "p", sourceText: "", scene: "Scene 1", created: start + i, outcome: "airdropped" });
  const first = () => JSON.parse(hook.shared.at(-1)).takes[0].id;
  assert.equal(await render().sendToMac(), 100);
  assert.equal(first(), "receipt-000000000");
  hook.sheet.ok = false;
  assert.equal(await render().sendToMac(), 0);
  assert.equal(first(), "receipt-000000100", "the cancelled share offered the next batch");
  hook.sheet.ok = true;
  assert.equal(await render().sendToMac(), 100, "a cancelled share does not advance");
  assert.equal(first(), "receipt-000000100");
  assert.equal(render().nextBatch, 50, "the button counts what the next share sends, not all 250 waiting");
  assert.equal(await render().sendToMac(), 50);
  assert.equal(first(), "receipt-000000200");
  assert.equal(await render().sendToMac(), 100);
  assert.equal(first(), "receipt-000000000");
  hook.unmount();
});

test("a poll cut off by the relay ending the pairing leaves the ended status and skips the folder fallback", async t => {
  t.mock.method(globalThis, "fetch", (_url: string, options: RequestInit) =>
    new Promise((_, fail) => options.signal!.addEventListener("abort", () => fail(new Error("Aborted")))));
  hook.folder.chosen = true; hook.folder.reads = 0;
  await paired();
  hook.relay.status("The Mac refused this pairing");
  await flush();
  assert.equal(render().status, "This Mac revoked the pairing");
  assert.equal(hook.folder.reads, 0);
  hook.folder.chosen = false;
  hook.unmount();
});

test("closing the share sheet does not overwrite a decision the Mac made while it was open", async t => {
  t.mock.method(globalThis, "fetch", async () => { throw new TypeError("Network request failed"); });
  await paired();
  hook.takes.push({ id: "receipt-123456789", room, kind: "note", text: "Lamp.", paragraphId: "p", sourceText: "",
    scene: "Scene 1", created: Date.now(), outcome: "airdropped" });
  hook.takes.push({ id: "receipt-987654321", room, kind: "note", text: "Rope.", paragraphId: "p", sourceText: "",
    scene: "Scene 1", created: Date.now(), outcome: "airdropped" });
  const sending = render().sendToMac();
  hook.takes[0].outcome = "accepted";
  assert.equal(await sending, 2);
  assert.deepEqual(hook.takes.map((t: { outcome: string }) => t.outcome), ["accepted", "airdropped"]);
  hook.unmount();
});

test("pairing with a different script starts AirDrop again from its oldest undecided take", async t => {
  t.mock.method(globalThis, "fetch", async () => { throw new TypeError("Network request failed"); });
  await paired();
  const start = Date.now(), other = "s".repeat(22);
  const take = (id: string, inRoom: string, created: number) => ({ id, room: inRoom, kind: "note", text: "Lamp.",
    paragraphId: "p", sourceText: "", scene: "Scene 1", created, outcome: "airdropped" });
  for (let i = 0; i < 150; i++) hook.takes.push(take(`receipt-${String(i).padStart(9, "0")}`, room, start + i));
  assert.equal(await render().sendToMac(), 100);
  hook.takes.push(take("receipt-older0000", other, start + 50), take("receipt-newer0000", other, start + 120));
  await render().scan(remembered.replace(room, other));
  render(); await flush();
  assert.equal(await render().sendToMac(), 2);
  assert.equal(JSON.parse(hook.shared.at(-1)).takes[0].id, "receipt-older0000");
  hook.unmount();
});

test("a resend that finishes after pairing with a different script does not move the new script's position", async t => {
  t.mock.method(globalThis, "fetch", async () => { throw new TypeError("Network request failed"); });
  await paired();
  const start = Date.now(), other = "s".repeat(22);
  const take = (id: string, inRoom: string, created: number) => ({ id, room: inRoom, kind: "note", text: "Lamp.",
    paragraphId: "p", sourceText: "", scene: "Scene 1", created, outcome: "airdropped" });
  for (let i = 0; i < 150; i++) hook.takes.push(take(`receipt-${String(i).padStart(9, "0")}`, room, start + i));
  let close = () => {};
  hook.sheet.gate = new Promise<void>(ok => { close = ok; });
  const sending = render().sendToMac();
  await flush();
  hook.takes.push(take("receipt-older0000", other, start + 50), take("receipt-newer0000", other, start + 120));
  await render().scan(remembered.replace(room, other));
  render(); await flush();
  close(); hook.sheet.gate = undefined;
  assert.equal(await sending, 100);
  assert.equal(await render().sendToMac(), 2);
  assert.equal(JSON.parse(hook.shared.at(-1)).takes[0].id, "receipt-older0000");
  hook.unmount();
});

test("a resend that finishes after the new pairing has shared does not replace the new pairing's position", async t => {
  t.mock.method(globalThis, "fetch", async () => { throw new TypeError("Network request failed"); });
  await paired();
  const start = Date.now(), other = "s".repeat(22);
  const take = (id: string, inRoom: string, created: number) => ({ id, room: inRoom, kind: "note", text: "Lamp.",
    paragraphId: "p", sourceText: "", scene: "Scene 1", created, outcome: "airdropped" });
  for (let i = 0; i < 150; i++) hook.takes.push(take(`receipt-${String(i).padStart(9, "0")}`, room, start + i));
  let close = () => {};
  hook.sheet.gate = new Promise<void>(ok => { close = ok; });
  const sending = render().sendToMac();
  await flush();
  hook.sheet.gate = undefined;
  for (let i = 0; i < 150; i++) hook.takes.push(take(`other-${String(i).padStart(9, "0")}`, other, start + i));
  await render().scan(remembered.replace(room, other));
  render(); await flush();
  assert.equal(await render().sendToMac(), 100);
  assert.equal(JSON.parse(hook.shared.at(-1)).takes[0].id, "other-000000000");
  close();
  assert.equal(await sending, 100);
  assert.equal(await render().sendToMac(), 50, "the new pairing moves on to its next batch");
  assert.equal(JSON.parse(hook.shared.at(-1)).takes[0].id, "other-000000100");
  hook.unmount();
});

test("a one-off Tailscale pairing the iPhone can't reach says why, instead of only Reconnecting", async t => {
  t.mock.method(globalThis, "fetch", async () => { throw new TypeError("Network request failed"); });
  hook.unmount(); hook.takes.length = 0; hook.ended.clear();
  hook.keychain.raw = JSON.stringify({ v: 1, url: `https://mac.tail123.ts.net:61020/#${"t".repeat(43)}`,
    invite: formatInvite({ relay: "wss://mac.tail123.ts.net:61020", key: "k".repeat(22), room, readOnly: true }),
    expiresAt: Date.now() + 3_600_000 });
  try {
    render(); await flush(); render();
    hook.relay.status("Reconnecting");
    const status = render().status;
    assert.match(status, /^Can’t reach the Mac\. This pairing uses Tailscale/);
    assert.match(status, /installed and turned on for both this iPhone/);
  } finally { hook.unmount(); }
});

test("the relay coming back doesn't show Live while the Mac's inbox still can't be reached", async t => {
  let offline = true;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (offline) throw new TypeError("Network request failed");
    return answer(200, url.endsWith("/api/device") ? { open: true } : {});
  });
  hook.unmount(); hook.takes.length = 0; hook.ended.clear(); hook.keychain.raw = remembered;
  try {
    render(); await flush(); render();
    await flush();
    assert.match(render().status, /^Can’t reach the Mac/);
    hook.relay.status("Live");
    await flush();
    assert.match(render().status, /^Can’t reach the Mac/, "the relay alone doesn't make notes deliverable");
    offline = false;
    assert.equal((await poll()).status, "Live", "a poll that gets through puts Live back");
  } finally { hook.unmount(); }
});

test("a full Review inbox says so on the item and in the status, and later items still go", async t => {
  const full = "Review the 100 saved phone items on the Mac before sending more.";
  let blocked = true;
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    if (!url.endsWith("/api/inbox")) return answer(200, url.endsWith("/api/device") ? { open: true } : {});
    const { id } = JSON.parse(options.body as string);
    return blocked && id === "receipt-first-123" ? answer(409, { error: full }) : answer(200, { id });
  });
  hook.folder.chosen = true;
  try {
    await paired();
    hook.relay.status("Live");
    for (const [i, id] of ["receipt-first-123", "receipt-later-123"].entries()) hook.takes.push({ id, room, kind: "note", text: "Lamp.",
      paragraphId: "p", sourceText: "", scene: "Scene 1", created: Date.now() + i, outcome: "pending" });
    const now = await poll();
    assert.equal(now.status, full);
    assert.deepEqual(hook.takes.map((t: any) => [t.outcome, t.error]), [["pending", full], ["delivered", undefined]]);
    blocked = false;
    assert.equal((await poll()).status, "Live");
    assert.equal(hook.takes[0].outcome, "delivered");
    assert.equal(hook.takes[0].error, undefined);
  } finally { hook.folder.chosen = false; hook.unmount(); }
});

test("the live link coming back sends what is waiting at once, not after the last retry's wait", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let offline = true;
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    if (offline) throw new TypeError("Network request failed");
    return answer(200, url.endsWith("/api/device") ? { open: true } : url.endsWith("/api/inbox") ? { id: JSON.parse(options.body as string).id } : {});
  });
  try {
    await paired();
    hook.takes.push({ id: "receipt-123456789", room, kind: "note", text: "Lamp.", paragraphId: "p", sourceText: "",
      scene: "Scene 1", created: Date.now(), outcome: "pending" });
    for (let i = 0; i < 5; i++) { t.mock.timers.tick(30000); await flush(); }
    assert.match(render().status, /^Can’t reach the Mac/);
    offline = false;
    hook.relay.status("Live");
    await flush();
    assert.equal(hook.takes[0].outcome, "delivered");
    assert.equal(render().status, "Live");
  } finally { hook.unmount(); }
});

test("iCloud folder read errors stay on folderError and never leak onto Pair after disconnect", async t => {
  t.mock.method(globalThis, "fetch", async () => { throw new TypeError("Network request failed"); });
  const originalRead = hook.folder.read;
  hook.folder.chosen = true;
  hook.folder.read = async () => { throw new Error("iCloud folder unreadable."); };
  try {
    await paired();
    assert.equal(render().error, "", "folder read error never sets pairing restore error");
    assert.equal(render().folderError, "iCloud folder unreadable.");
    await render().forget();
    render();
    assert.equal(render().error, "", "disconnect leaves Pair screen error empty");
    assert.equal(render().folderError, "");
  } finally {
    hook.folder.chosen = false;
    hook.folder.read = originalRead;
    hook.unmount();
  }
});

test("Wi-Fi unreachable status hints at iOS Local Network permission and macOS Firewall", async () => {
  const { reachStatus } = await import("../src/reach.ts");
  const status = reachStatus("unreachable", { tailnet: false, folder: false });
  assert.match(status, /Settings > Privacy & Security > Local Network/);
  assert.match(status, /macOS Firewall/);
});

test("submit tags typed Write scene destinations with format:'fountain' but leaves spoken dictation untagged", async t => {
  t.mock.method(globalThis, "fetch", async () => answer(200, { open: true }));
  try {
    await paired();
    const row = { id: "p1", scene: "Scene 1", text: "INT. ROOM - DAY" };
    render().submit("draft", row, "Mara enters.", "end");
    render().submit("dictation", row, "Mara enters.", "end");
    const saved = hook.takes;
    assert.equal(saved[0].kind, "scene-end");
    assert.equal(saved[0].format, "fountain");
    assert.equal(saved[1].kind, "scene-end");
    assert.equal(saved[1].format, undefined);
  } finally { hook.unmount(); }
});
