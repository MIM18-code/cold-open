import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PhoneServer } from "../../desktop/src/main/phone/server.ts";
import { PhoneDevices } from "../../desktop/src/main/phone/devices.ts";
import { validateFolderItem, PhoneFolder } from "../../desktop/src/main/phone/folder.ts";
import { PhoneInboxStore } from "../../desktop/src/main/phone/inbox.ts";
import { decodePairing } from "../src/pairing.ts";
import { nodeLinkCrypto } from "@screenplay/relay/sealed-node";
import { deliver, folderItem, inboxBody, syncReceipts, type Take } from "../src/outbox.ts";
import { folderProduction } from "../src/production.ts";
import { signTake, contentHash } from "../src/signing.ts";
import { phoneLink } from "../../desktop/test/phone-link.ts";

const snapshot = { title: "Script", revision: "r1", cues: [] };
const production = { v: 2 as const, active: null, sets: [], scenes: [], marks: {}, lockedPages: [] };
const take = (room: string): Take => ({ id: "scene-message-00001", room, kind: "scene-after", text: "INT. BOAT - NIGHT",
  paragraphId: "scene-heading-1", sourceText: "INT. ROOM - DAY", scene: "1", created: 1, outcome: "pending" });

test("live scene suggestions require HMAC, bind destination and preserve receipt decisions", async t => {
  const server = new PhoneServer(snapshot);
  try {
    let info;
    try { info = await server.start("127.0.0.1"); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "EPERM") { t.skip("Sandbox forbids listening on localhost"); return; } throw e; }
    const pair = decodePairing(info.pairing, nodeLinkCrypto);
    const item = take(pair.invite.room), signal = new AbortController().signal;
    assert.equal((await phoneLink(info.pairing).post("/api/inbox", inboxBody(item))).status, 403);
    await deliver(pair, item, signal);
    assert.equal(server.items()[0].kind, "scene-after");
    server.acknowledge(item.id, "accepted");
    assert.equal((await syncReceipts(pair, signal, [item])).get(item.id), "accepted");
    assert.equal((await syncReceipts(pair, signal, [{ ...item, kind: "scene-end" }])).get(item.id), "conflict");
    assert.notEqual(await contentHash(item), await contentHash({ ...item, kind: "scene-end" }));
    await deliver(pair, item, signal);
    assert.equal(server.items().length, 0);
  } finally { await server.stop(); }
});

test("offline scene suggestions preserve signatures and production snapshots are scoped to their script", async () => {
  const path = await mkdtemp(join(tmpdir(), "phone-production-"));
  try {
    const devices = new PhoneDevices(join(path, "devices.json"));
    await devices.load();
    const scriptId = "a".repeat(64);
    const { device, token } = await devices.create(scriptId, "127.0.0.1");
    const pair = { ...decodePairing(JSON.stringify({ v: 1, url: "https://mac.tail123.ts.net:4455/#" + "t".repeat(43), expiresAt: Date.now() + 3600000,
      invite: "screenplay://join?relay=wss%3A%2F%2Fmac.tail123.ts.net%3A4455&room=" + "r".repeat(22) + "&key=" + "k".repeat(22) + "&access=read" }), nodeLinkCrypto), remembered: true, deviceId: device.id, scriptId, token };
    const item = take(pair.invite.room), raw = await folderItem(pair, item);
    const signed = JSON.parse(raw);
    assert.equal(validateFolderItem(signed, device.id, scriptId, devices.verifyTake.bind(devices)).kind, "scene-after");
    assert.throws(() => validateFolderItem({ ...signed, kind: "scene-end" }, device.id, scriptId, devices.verifyTake.bind(devices)), /signature/);
    assert.throws(() => validateFolderItem({ ...signed, paragraphId: "different-scene" }, device.id, scriptId, devices.verifyTake.bind(devices)), /signature/);
    const store = new PhoneInboxStore(join(path, "inbox"));
    const folder = new PhoneFolder(path, devices, store, () => {}, () => {});
    await folder.publish(scriptId, { ...snapshot, production, paragraphs: [] });
    const published = await readFile(join(path, "Inklot Phone Inbox", device.id, "production.json"), "utf8");
    assert.deepEqual(folderProduction(published, scriptId).production, production);
    assert.throws(() => folderProduction(published, "b".repeat(64)), /couldn’t be read/);
    assert.throws(() => folderProduction(JSON.stringify({ v: 1 }), scriptId), /couldn’t be read/);
    await folder.stop();
  } finally { await rm(path, { recursive: true, force: true }); }
});

test("HTTP scene envelopes use v2 and sign both destinations with the existing HMAC fields", async t => {
  const pair = decodePairing(JSON.stringify({ v: 1, url: "https://mac.tail123.ts.net:4455/#" + "t".repeat(43), expiresAt: Date.now() + 3600000,
    invite: "screenplay://join?relay=wss%3A%2F%2Fmac.tail123.ts.net%3A4455&room=" + "r".repeat(22) + "&key=" + "k".repeat(22) + "&access=read" }), nodeLinkCrypto);
  let body: Record<string, unknown> = {};
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    body = JSON.parse(String(options.body));
    return new Response(JSON.stringify({ id: body.id }), { status: 200 });
  });
  for (const kind of ["scene-after", "scene-end"] as const) {
    const item = { ...take(pair.invite.room), kind };
    await deliver(pair, item, new AbortController().signal);
    assert.equal(body.v, 2);
    assert.equal(body.kind, kind);
    assert.equal(body.sig, await signTake(pair.token, "", "", item));
  }
  assert.throws(() => folderProduction(JSON.stringify({ v: 2, scriptId: "x", title: "X", paragraphs: [],
    production: { ...production, scenes: [{ id: "p", changes: null }] } }), "x"), /couldn’t be read/);
  assert.throws(() => folderProduction(JSON.stringify({ v: 2, scriptId: "x", title: "X",
    paragraphs: [{ id: "p", type: "action", runs: [null] }], production }), "x"), /couldn’t be read/);
  assert.throws(() => folderProduction("{", "x"), /script copy in the iCloud Drive folder couldn’t be read/);
});

test("typed Fountain scene takes carry format:'fountain' without changing v2 HMAC or content hash", async t => {
  const server = new PhoneServer(snapshot);
  try {
    let info;
    try { info = await server.start("127.0.0.1"); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "EPERM") { t.skip("Sandbox forbids listening on localhost"); return; } throw e; }
    const pair = decodePairing(info.pairing, nodeLinkCrypto);
    const item: Take = { ...take(pair.invite.room), format: "fountain", text: "Mara opens the door." };
    await deliver(pair, item, new AbortController().signal);
    assert.equal(server.items()[0]?.kind, "scene-after");
    assert.equal(server.items()[0]?.format, "fountain");
    assert.equal(await contentHash(item), await contentHash({ ...item, format: undefined }));
    const bad = await phoneLink(info.pairing).post("/api/inbox", {
      ...inboxBody(item), format: "html", v: 2, sig: await signTake(pair.token, "", "", item),
    });
    assert.equal(bad.status, 400);
  } finally { await server.stop(); }
});

test("folder publication bounds the final UTF-8 envelope and keeps the last readable snapshot", async () => {
  const path = await mkdtemp(join(tmpdir(), "phone-production-size-"));
  const scriptId = "a".repeat(64);
  const devices = new PhoneDevices(join(path, "devices.json"));
  await devices.load();
  const { device } = await devices.create(scriptId, "127.0.0.1");
  const folder = new PhoneFolder(path, devices, new PhoneInboxStore(join(path, "inbox")), () => {}, () => {});
  try {
    const initial = { ...snapshot, production, paragraphs: [] };
    await folder.publish(scriptId, initial);
    const file = join(path, "Inklot Phone Inbox", device.id, "production.json");
    const before = await readFile(file, "utf8");
    const large = { ...initial, paragraphs: [{ id: "p", type: "action" as const, runs: [{ text: "字".repeat(700000) }] }] };
    await assert.rejects(folder.publish(scriptId, large), /exceeds 2 MB/);
    assert.equal(await readFile(file, "utf8"), before);
    assert.throws(() => folderProduction(JSON.stringify({ v: 2, scriptId, ...large }), scriptId), /too large/);
    // ASCII can fit as a snapshot but exceed the cap once the folder envelope is included.
    const overhead = Buffer.byteLength(JSON.stringify({ v: 2, scriptId, ...large, paragraphs: [{ id: "p", type: "action", runs: [{ text: "" }] }] }));
    const boundary = { ...large, paragraphs: [{ id: "p", type: "action" as const, runs: [{ text: "x".repeat(2000000 - overhead) }] }] };
    await folder.publish(scriptId, boundary);
    const exact = await readFile(file, "utf8");
    assert.equal(Buffer.byteLength(exact), 2000000);
    assert.equal(folderProduction(exact, scriptId).paragraphs.length, 1);
    boundary.paragraphs[0]!.runs[0]!.text += "x";
    await assert.rejects(folder.publish(scriptId, boundary), /exceeds 2 MB/);
    assert.equal(await readFile(file, "utf8"), exact);
  } finally { await folder.stop(); await rm(path, { recursive: true, force: true }); }
});
