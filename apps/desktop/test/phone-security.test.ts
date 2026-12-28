import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { PhoneInboxStore } from "../src/main/phone/inbox.ts";
import { PhoneServer } from "../src/main/phone/server.ts";
import { phoneTls } from "../src/main/phone/tls.ts";
import { phoneLink } from "./phone-link.ts";

const snapshot = { title: "Synthetic draft", revision: "r1", cues: [{ id: "c", paragraphId: "p", speaker: "Mara", heading: "Kitchen", text: "Close the door." }] };
const message = { id: "message-00000001", kind: "note", text: "Check the prop.", cueId: "c", revision: "r1" };
const deferred = () => { let resolve!: () => void, reject!: (error: Error) => void; const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const post = (link: ReturnType<typeof phoneLink>, body: unknown) => link.post("/api/inbox", body);

test("concurrent phone retries wait for the same durable write and never acknowledge a failed save", async () => {
  for (const succeeds of [true, false]) {
    const write = deferred(); let calls = 0, done = 0;
    const server = new PhoneServer(snapshot, () => {}, async () => { calls++; await write.promise; });
    const u = phoneLink((await server.start("127.0.0.1")).pairing);
    try {
      const first = post(u, message).then((r) => { done++; return r; });
      const second = post(u, message).then((r) => { done++; return r; });
      for (let i = 0; i < 50 && calls === 0; i++) await delay(2);
      await delay(30);
      assert.equal(calls, 1); assert.equal(done, 0); assert.equal(server.items().length, 0);
      if (succeeds) write.resolve(); else write.reject(new Error("Disk full"));
      const results = await Promise.all([first, second]);
      assert.deepEqual(results.map((r) => r.status), [succeeds ? 200 : 503, succeeds ? 200 : 503]);
      assert.equal(server.items().length, succeeds ? 1 : 0);
    } finally { write.resolve(); await server.stop(); }
  }
});

test("a full saved inbox tells the phone what to do, and other write errors stay off it", async () => {
  const root = await mkdtemp(join(tmpdir(), "phone-full-")), store = new PhoneInboxStore(root), key = "project-000000000001";
  for (let n = 0; n < 100; n++) await store.append(key, { ...message, kind: "note", id: `message-${String(n).padStart(8, "0")}`, paragraphId: "p", created: "now" });
  let failure: Error | undefined;
  const server = new PhoneServer(snapshot, () => {}, async item => { if (failure) throw failure; await store.append(key, item); });
  const u = phoneLink((await server.start("127.0.0.1")).pairing);
  try {
    const extra = { ...message, id: "message-extra-0001" };
    const full = await post(u, extra);
    assert.equal(full.status, 409);
    assert.match(full.body.error, /^Review the 100 saved phone items on the Mac/);
    failure = new Error("ENOSPC: no space left on device, open '/Users/someone/inbox'");
    const failed = await post(u, extra);
    assert.equal(failed.status, 503);
    assert.doesNotMatch(failed.body.error, /ENOSPC/);
  } finally { await server.stop(); await rm(root, { recursive: true, force: true }); }
});

test("receipt identity cannot be reused for changed text or reinserted after desktop acknowledgement", async () => {
  let writes = 0;
  const server = new PhoneServer(snapshot, () => {}, () => { writes++; });
  const u = phoneLink((await server.start("127.0.0.1")).pairing);
  try {
    assert.equal((await post(u, message)).status, 200);
    server.acknowledge(message.id);
    assert.equal((await post(u, message)).status, 200);
    assert.equal(writes, 1); assert.equal(server.items().length, 0);
    assert.equal((await post(u, { ...message, text: "Different content" })).status, 409);
  } finally { await server.stop(); }
});

test("temporary pairing expires and revokes its listener", async () => {
  const server = new PhoneServer(snapshot); let closed = false;
  const info = await server.start("127.0.0.1", undefined, () => { closed = true; }, 40);
  await delay(80);
  assert.equal(closed, true);
  await assert.rejects(fetch(phoneLink(info.pairing).origin + "/"));
  await server.stop();
});

// The Tailscale path: an HTTPS listener with a certificate the phone trusts, a bearer inside TLS, a version 1 code.
test("HTTPS validates IP, expiry and matching private key and serves through a verified TLS connection", async () => {
  const root = await mkdtemp(join(tmpdir(), "inklot-tls-test-"));
  let server: PhoneServer | undefined;
  try {
    const keyPath = join(root, "test.key"), certPath = join(root, "test.crt");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-keyout", keyPath, "-out", certPath,
      "-subj", "/CN=Inklot automated test", "-addext", "subjectAltName=IP:127.0.0.1", "-addext", "basicConstraints=critical,CA:FALSE"], { stdio: "ignore" });
    const cert = await readFile(certPath, "utf8"), key = await readFile(keyPath, "utf8");
    const tls = phoneTls(cert, key, "127.0.0.1");
    assert.match(tls.info.fingerprint, /^[A-F0-9:]{95}$/);
    assert.throws(() => phoneTls(cert, key, "192.168.1.2"), /IP address/);
    assert.throws(() => phoneTls(cert, key, "127.0.0.1", Date.now() + 7 * 86400_000), /not currently valid/);
    const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    assert.throws(() => phoneTls(cert, other, "127.0.0.1"), /does not match/);
    server = new PhoneServer(snapshot);
    const info = await server.start("127.0.0.1", tls), u = new URL(info.url);
    const { parseInvite, roomUrl } = await import("@screenplay/relay/protocol");
    const { WebSocket } = await import("ws");
    assert.equal(JSON.parse(info.pairing).v, 1);
    const invite = parseInvite(JSON.parse(info.pairing).invite);
    assert.equal(invite.relay, u.origin.replace("https:", "wss:"));
    const reader = new WebSocket(roomUrl(invite.relay, invite.room, invite.key), { ca: cert });
    await new Promise<void>((resolve, reject) => { reader.once("message", () => resolve()); reader.once("error", reject); });
    reader.close();
    assert.equal(info.encrypted, true); assert.equal(u.protocol, "https:");
    const get = (origin: string) => new Promise<{ code: number; body: string }>((resolve, reject) => {
      const req = httpsRequest(u.origin + "/api/snapshot", { ca: cert, headers: { authorization: `Bearer ${u.hash.slice(1)}`, origin } }, (res) => {
        let body = ""; res.setEncoding("utf8"); res.on("data", (part) => { body += part; }); res.on("end", () => resolve({ code: res.statusCode!, body }));
      }); req.on("error", reject); req.end();
    });
    assert.equal((await get(u.origin)).code, 200);
    assert.equal((await get(u.origin.replace("https:", "http:"))).code, 403);
  } finally { await server?.stop(); await rm(root, { recursive: true, force: true }); }
});

test("pairing QR grants only a same-origin reader and revokes its room on Stop", async () => {
  const { parseInvite } = await import("@screenplay/relay/protocol");
  const { RelayClient } = await import("@screenplay/relay/client");
  const { ScreenplayDoc } = await import("@screenplay/engine");
  const { publishToPhone } = await import("../src/renderer/features/phone/publisher.ts");
  const { sealedWebSocket } = await import("@screenplay/relay/sealed");
  const server = new PhoneServer(snapshot);
  const info = await server.start("127.0.0.1");
  const link = phoneLink(info.pairing);
  const invite = parseInvite(link.invite);
  assert.equal(invite.relay, link.origin.replace("http", "ws"));
  assert.equal(invite.readOnly, true);
  assert.ok(!info.pairing.includes(info.publisher.key));
  assert.equal(info.url, "", "home Wi-Fi pairing makes no Safari link unless the writer asks");
  const host = new ScreenplayDoc(), reader = new ScreenplayDoc();
  host.insertParagraph(0, { type: "action", runs: [{ text: "Before." }] });
  const publisher = publishToPhone(info.publisher, host, () => ({
    title: "Synthetic", name: "Writer", cursor: null, writers: ["Co-writer"],
  }));
  const client = new RelayClient({ ...invite, doc: reader.ydoc, WebSocket: sealedWebSocket(link.keys) });
  try {
    await client.whenSynced();
    for (let i = 0; i < 80 && !reader.paragraphs().length; i++) await delay(5);
    assert.equal(reader.paragraphs()[0]?.runs[0]?.text, "Before.");
    const end = new Promise<void>(resolve => client.onStatus(s => { if (s === "ended") resolve(); }));
    await server.stop();
    await end;
  } finally { client.destroy(); publisher.stop(); host.ydoc.destroy(); reader.ydoc.destroy(); }
});

test("the phone is sent presence again only when something it reads has changed", async () => {
  const { parseInvite } = await import("@screenplay/relay/protocol");
  const { RelayClient } = await import("@screenplay/relay/client");
  const { ScreenplayDoc } = await import("@screenplay/engine");
  const { publishToPhone } = await import("../src/renderer/features/phone/publisher.ts");
  const { sealedWebSocket } = await import("@screenplay/relay/sealed");
  const server = new PhoneServer(snapshot);
  const info = await server.start("127.0.0.1");
  const link = phoneLink(info.pairing);
  const host = new ScreenplayDoc(), reader = new ScreenplayDoc();
  const at = (offset: number) => ({ paragraphId: "p", offset });
  let cursor = { anchor: at(0), head: at(3) }, writers = ["Co-writer"];
  const production = { scenes: Array.from({ length: 200 }, (_, i) => ({ id: `s${i}`, heading: `INT. ROOM ${i} - DAY` })) } as any;
  const publisher = publishToPhone(info.publisher, host, () => ({ title: "Synthetic", name: "Writer", cursor, writers, production }));
  const client = new RelayClient({ ...parseInvite(link.invite), doc: reader.ydoc, WebSocket: sealedWebSocket(link.keys) });
  let received = 0;
  client.awareness.on("update", ({ added, updated }: { added: number[]; updated: number[] }) => {
    if ([...added, ...updated].includes(host.ydoc.clientID)) received++;
  });
  try {
    await client.whenSynced();
    for (let i = 0; i < 80 && !client.awareness.getStates().has(host.ydoc.clientID); i++) await delay(5);
    // Let the initial connect-forced presence throttle window (200 ms) settle so it cannot fire mid-check under load.
    await delay(260);
    const before = received;
    // A co-writer's own cursor moving, or the selection's far end moving, changes nothing the phone reads.
    cursor = { anchor: at(1), head: at(3) };
    publisher.refresh(); publisher.refresh(); writers = ["Co-writer"]; publisher.refresh();
    await delay(100);
    assert.equal(received, before, "an unchanged presence is not sent again");
    cursor = { anchor: at(1), head: at(4) };
    publisher.refresh();
    for (let i = 0; i < 80 && received === before; i++) await delay(5);
    assert.equal(received, before + 1, "a moved caret still reaches the phone's follow mode");
    assert.deepEqual(client.awareness.getStates().get(host.ydoc.clientID)?.cursor, { head: at(4) });
    // A run of caret moves, as from typing or a held arrow key, reaches the phone as one send with the last place.
    const settled = received;
    for (const offset of [5, 6, 7, 8, 9]) { cursor = { anchor: at(1), head: at(offset) }; publisher.refresh(); }
    for (let i = 0; i < 120 && client.awareness.getStates().get(host.ydoc.clientID)?.cursor?.head?.offset !== 9; i++) await delay(5);
    await delay(100);
    assert.deepEqual(client.awareness.getStates().get(host.ydoc.clientID)?.cursor, { head: at(9) });
    assert.ok(received - settled <= 2, `five caret moves made ${received - settled} sends`);
  } finally { client.destroy(); publisher.stop(); await server.stop(); host.ydoc.destroy(); reader.ydoc.destroy(); }
});

test("a phone that names the production summary it holds is sent it only when it changes", async () => {
  const { parseInvite } = await import("@screenplay/relay/protocol");
  const { RelayClient } = await import("@screenplay/relay/client");
  const { ScreenplayDoc } = await import("@screenplay/engine");
  const { publishToPhone } = await import("../src/renderer/features/phone/publisher.ts");
  const { sealedWebSocket } = await import("@screenplay/relay/sealed");
  const server = new PhoneServer(snapshot);
  const info = await server.start("127.0.0.1");
  const link = phoneLink(info.pairing);
  const host = new ScreenplayDoc(), reader = new ScreenplayDoc();
  const at = (offset: number) => ({ paragraphId: "p", offset });
  let cursor = { anchor: at(0), head: at(0) };
  let production = { scenes: Array.from({ length: 200 }, (_, i) => ({ id: `s${i}`, heading: `INT. ROOM ${i} - DAY` })) } as any;
  const publisher = publishToPhone(info.publisher, host, () => ({ title: "Synthetic", name: "Writer", cursor, writers: [], production }));
  const client = new RelayClient({ ...parseInvite(link.invite), doc: reader.ydoc, WebSocket: sealedWebSocket(link.keys) });
  const sizes: number[] = [];
  const hostState = () => client.awareness.getStates().get(host.ydoc.clientID);
  client.awareness.on("update", ({ added, updated }: { added: number[]; updated: number[] }) => {
    if ([...added, ...updated].includes(host.ydoc.clientID)) sizes.push(JSON.stringify(hostState()).length);
  });
  const until = async (ok: () => boolean) => { for (let i = 0; i < 200 && !ok(); i++) await delay(5); assert.ok(ok()); };
  try {
    await client.whenSynced();
    // A phone that names nothing gets the summary, like a phone from before the name existed.
    await until(() => hostState()?.production !== undefined);
    const id = hostState()!.productionId;
    assert.match(id, /^[0-9a-f]{16}-1$/);
    client.awareness.setLocalStateField("have", id);
    await until(() => hostState()?.production === undefined);
    assert.equal(hostState()!.productionId, id);
    // Caret moves now go without the summary.
    const before = sizes.length;
    cursor = { anchor: at(4), head: at(4) };
    publisher.refresh();
    await until(() => hostState()?.cursor?.head?.offset === 4);
    assert.equal(hostState()!.production, undefined);
    assert.ok(sizes.slice(before).every(size => size < 500), `caret sends were ${sizes.slice(before)} bytes`);
    // A changed summary goes again, under its new name.
    production = { ...production, scenes: production.scenes.slice(1) };
    publisher.refresh();
    await until(() => hostState()?.production?.scenes?.length === 199);
    assert.notEqual(hostState()!.productionId, id);
  } finally { client.destroy(); publisher.stop(); await server.stop(); host.ydoc.destroy(); reader.ydoc.destroy(); }
});

test("live anchors and review outcomes require the pairing token and bounded content", async () => {
  const server = new PhoneServer(snapshot);
  const info = await server.start("127.0.0.1"), u = phoneLink(info.pairing);
  const item = { id: message.id, kind: "note", text: "Prop", paragraphId: "p", sourceText: "Door" };
  try {
    // Nothing answers in the clear, not even to the pairing secret offered as a bearer.
    for (const headers of [{}, { authorization: `Bearer ${u.secret}` }] as Record<string, string>[]) {
      assert.equal((await fetch(u.origin + "/api/receipts", { headers })).status, 404);
      assert.equal((await fetch(u.origin + "/", { headers })).status, 404);
    }
    assert.equal((await u.get("/api/receipts")).status, 200);
    assert.equal((await post(u, { ...item, kind: "draft", paragraphId: "" })).status, 400);
    assert.equal((await post(u, { ...item, kind: "draft", paragraphId: " " })).status, 400);
    // A note written without choosing a passage is accepted unattached.
    assert.equal((await post(u, { ...item, id: message.id + "-loose", paragraphId: "", sourceText: "" })).status, 200);
    assert.equal((await post(u, { ...item, sourceText: "s".repeat(1501) })).status, 400);
    assert.equal((await post(u, { ...item, kind: "bookmark" })).status, 400);
    assert.equal((await post(u, item)).status, 200);
    const ws = new WebSocket(u.origin.replace(/^http/, "ws") +
      "/" + info.publisher.room + "?key=" + info.publisher.key);
    const code = await new Promise<number>(resolve => { ws.onclose = event => resolve(event.code); });
    assert.equal(code, 4401, "The LAN socket must refuse even the publisher key.");
  } finally { await server.stop(); }
});

test("a flooding address stays throttled while other addresses churn the rate table", () => {
  const server = new PhoneServer(snapshot) as unknown as { limited(remote: string): boolean; rates: Map<string, unknown> };
  const realNow = Date.now; let now = realNow();
  Date.now = () => now;
  try {
    let blocked = 0;
    for (let i = 0; i < 25; i++) if (server.limited("attacker")) blocked++;
    assert.equal(blocked, 5);
    for (let i = 0; i < 64; i++) server.limited("other-" + i);
    assert.ok(server.rates.size <= 64);
    assert.equal(server.limited("attacker"), true, "New addresses must not reset a throttled one.");
    now += 1001;
    assert.equal(server.limited("attacker"), false, "A throttle lasts one second.");
    for (let i = 0; i < 64; i++) server.limited("later-" + i);
    assert.ok(server.rates.size <= 64);
  } finally { Date.now = realNow; }
});

test("a full table of flooding addresses never refuses a new address's first request", () => {
  const server = new PhoneServer(snapshot) as unknown as { limited(remote: string): boolean; rates: Map<string, unknown> };
  const realNow = Date.now; let now = realNow();
  Date.now = () => now;
  try {
    for (let i = 0; i < 64; i++) {
      for (let n = 0; n < 21; n++) server.limited("flood-" + i);
      now += 1;
    }
    assert.equal(server.rates.size, 64);
    assert.equal(server.limited("phone"), false, "An address that has sent nothing must get through.");
    assert.ok(server.rates.size <= 64);
    assert.equal(server.limited("flood-63"), true, "The flooder with the newest window stays throttled.");
  } finally { Date.now = realNow; }
});
