import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ScreenplayDoc, plainText } from "@screenplay/engine";
import { PhoneDevices } from "../src/main/phone/devices.ts";
import { PhoneHost } from "../src/main/phone/host.ts";
import { PhoneServer } from "../src/main/phone/server.ts";
import { PhoneInboxStore } from "../src/main/phone/inbox.ts";
import { publishToPhone } from "../src/renderer/features/phone/publisher.ts";
import { decodePairing } from "../../mobile/src/pairing.ts";
import { nodeLinkCrypto } from "@screenplay/relay/sealed-node";
import { connect } from "../../mobile/src/live.ts";
import { deliver, forgetOnMac, syncReceipts, type Take } from "../../mobile/src/outbox.ts";

async function until(ok: () => boolean) {
  for (let i = 0; i < 300 && !ok(); i++) await delay(10);
  assert.ok(ok());
}
const snapshot = { title: "Ferry", revision: "v1", cues: [] };
test("remembered rooms share a stable port, follow their script after restart and revoke immediately", async () => {
  const root = await mkdtemp(join(tmpdir(), "phone-remembered-"));
  let host = new PhoneHost();
  const devices = new PhoneDevices(join(root, "devices.json")); await devices.load();
  const inbox = new PhoneInboxStore(join(root, "inbox"));
  const first = await devices.create("a".repeat(64), "127.0.0.1");
  const second = await devices.create("b".repeat(64), "127.0.0.1");
  const doc = new ScreenplayDoc(); doc.insertParagraph(0, { type: "action", runs: [{ text: "Original script." }] });
  const reopenedDoc = new ScreenplayDoc();
  const otherDoc = new ScreenplayDoc(); otherDoc.insertParagraph(0, { type: "action", runs: [{ text: "Other window." }] });
  let activityFailure = false;
  let server: PhoneServer | undefined, other: PhoneServer | undefined;
  let publisher: ReturnType<typeof publishToPhone> | undefined, otherPublisher: typeof publisher;
  let leave: (() => void) | undefined;
  try {
    await host.start("127.0.0.1", "127.0.0.1", 0);
    const port = Number(new URL(host.origin).port);
    const attach = (entry: typeof first, token?: string) => {
      const server = new PhoneServer(snapshot, () => {}, async item => {
        await devices.receive(entry.device.id, entry.device.scriptId, item, inbox);
      });
      const info = server.attach(host, entry.device, token, async name => {
        if (activityFailure) throw new Error("Disk full");
        await devices.seen(entry.device.id, name);
      },
        () => devices.decisions(entry.device.id));
      return { server, info };
    };
    const initial = attach(first, first.token); server = initial.server;
    const pair = decodePairing(initial.info.pairing, nodeLinkCrypto);
    assert.equal(pair.expiresAt, Number.MAX_SAFE_INTEGER);
    publisher = publishToPhone(initial.info.publisher, doc, () => ({ title: "Ferry", name: "Jo", writers: [], cursor: null }));
    const otherInitial = attach(second, second.token); other = otherInitial.server;
    otherPublisher = publishToPhone(otherInitial.info.publisher, otherDoc, () => ({ title: "Other", name: "Jo", writers: [], cursor: null }));
    assert.equal(new URL(decodePairing(otherInitial.info.pairing, nodeLinkCrypto).origin).port, String(port));
    assert.equal(otherInitial.info.url, "", "a home Wi-Fi pairing has no Safari link");
    assert.notEqual(otherInitial.info.publisher.room, initial.info.publisher.room);
    let text = "", status = "";
    leave = connect(pair, rows => { text = rows.map(r => r.text).join(" "); }, () => {}, value => { status = value; });
    await until(() => text === "Original script.");
    assert.ok(!text.includes("Other window"));
    const take: Take = { id: "receipt-123456789", room: pair.invite.room, kind: "note", text: "From the road.",
      paragraphId: doc.paragraphs()[0]!.id, sourceText: "Original script.", scene: "", created: Date.now(), outcome: "pending" };
    activityFailure = true;
    await assert.rejects(deliver(pair, take, new AbortController().signal),
      (e: unknown) => e instanceof Error && "status" in e && e.status === 503);
    activityFailure = false;
    await deliver(pair, take, new AbortController().signal);
    assert.equal((await inbox.list(first.device.scriptId)).length, 1);
    assert.equal((await inbox.list(second.device.scriptId)).length, 0);
    publisher.stop(); await server.stop();
    await until(() => status.includes("not open") || status === "Reconnecting");
    await other.stop(); otherPublisher.stop(); await host.stop();
    host = new PhoneHost(); await host.start("127.0.0.1", "127.0.0.1", port);
    const restored = new PhoneDevices(devices.path); await restored.load();
    assert.equal(restored.device(first.device.id)?.writerKey, first.device.writerKey);
    const resumed = attach(first); server = resumed.server;
    assert.equal(resumed.info.publisher.room, pair.invite.room);
    assert.equal(resumed.info.pairing, "", "The server cannot reconstruct the hashed bearer token.");
    doc.insertText(doc.paragraphs()[0]!.id, 0, "Resumed. ");
    reopenedDoc.insertParagraph(0, { type: "action", runs: [{ text: "Resumed. Original script." }] });
    publisher = publishToPhone(resumed.info.publisher, reopenedDoc, () => ({ title: "Ferry", name: "Jo", writers: [], cursor: null }));
    await until(() => text === "Resumed. Original script.");
    await devices.decide(first.device.scriptId, take.id, "accepted", first.device.id);
    await inbox.remove(first.device.scriptId, take.id, first.device.id);
    await deliver(pair, take, new AbortController().signal);
    assert.equal((await inbox.list(first.device.scriptId)).length, 0);
    assert.equal((await syncReceipts(pair, new AbortController().signal, [take])).get(take.id), "accepted");
    assert.equal(plainText(doc.paragraphs()[0]!.runs), "Resumed. Original script.");
    await devices.revoke(first.device.id); await server.stop(true);
    await until(() => status === "The Mac refused this pairing");
    // Until the Mac parks the revoked iPhone, nothing answers it, and the iPhone does not take that as final.
    await assert.rejects(deliver(pair, take, new AbortController().signal),
      (e: unknown) => e instanceof Error && "status" in e && e.status === 502);
    host.park(devices.device(first.device.id)!, devices);
    await assert.rejects(deliver(pair, take, new AbortController().signal),
      (e: unknown) => e instanceof Error && "status" in e && e.status === 403 && /revoked/.test(e.message));
    // An iPhone that is still paired, with its script closed, hears that and gets its receipts.
    await other.stop(); host.park(devices.device(second.device.id)!, devices);
    const idle = decodePairing(otherInitial.info.pairing, nodeLinkCrypto);
    await assert.rejects(deliver(idle, { ...take, room: idle.invite.room }, new AbortController().signal), /not open on the Mac/);
    assert.deepEqual([...await syncReceipts(idle, new AbortController().signal, [])], []);
  } finally {
    leave?.(); publisher?.stop(); otherPublisher?.stop(); await server?.stop(); await other?.stop();
    await host.stop(); doc.ydoc.destroy(); reopenedDoc.ydoc.destroy(); otherDoc.ydoc.destroy(); await rm(root, { recursive: true, force: true });
  }
});

test("an iPhone whose script is closed on the Mac can still ask to be forgotten", async () => {
  const root = await mkdtemp(join(tmpdir(), "phone-forget-"));
  const host = new PhoneHost();
  const devices = new PhoneDevices(join(root, "devices.json")); await devices.load();
  const entry = await devices.create("c".repeat(64), "127.0.0.1");
  let server: PhoneServer | undefined;
  try {
    await host.start("127.0.0.1", "127.0.0.1", 0);
    server = new PhoneServer(snapshot);
    const info = server.attach(host, entry.device, entry.token, async () => {}, () => devices.decisions(entry.device.id));
    const pair = decodePairing(info.pairing, nodeLinkCrypto);
    await server.stop(true); server = undefined;
    let asked = 0;
    host.park(devices.device(entry.device.id)!, devices, undefined, async () => { asked++; await devices.revoke(entry.device.id); });
    assert.equal(await forgetOnMac(pair, new AbortController().signal), true);
    assert.equal(asked, 1);
    assert.equal(devices.device(entry.device.id)?.revoked, true);
    // Parked again as revoked, as the Mac does once it closes the iPhone's routes, it refuses the iPhone.
    host.park(devices.device(entry.device.id)!, devices);
    const take: Take = { id: "receipt-forget-1234", room: pair.invite.room, kind: "note", text: "Gone.",
      paragraphId: "", sourceText: "", scene: "", created: Date.now(), outcome: "pending" };
    await assert.rejects(deliver(pair, take, new AbortController().signal),
      (e: unknown) => e instanceof Error && "status" in e && e.status === 403);
  } finally {
    await server?.stop(); await host.stop(); await rm(root, { recursive: true, force: true });
  }
});

test("over Tailscale's HTTPS, a parked iPhone is forgotten only with its own device ID, once", async () => {
  const { execFileSync } = await import("node:child_process");
  const { readFile } = await import("node:fs/promises");
  const { request: httpsRequest } = await import("node:https");
  const { phoneTls } = await import("../src/main/phone/tls.ts");
  const root = await mkdtemp(join(tmpdir(), "phone-forget-tls-"));
  const host = new PhoneHost();
  try {
    const keyPath = join(root, "test.key"), certPath = join(root, "test.crt");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-keyout", keyPath, "-out", certPath,
      "-subj", "/CN=Cold Open automated test", "-addext", "subjectAltName=IP:127.0.0.1", "-addext", "basicConstraints=critical,CA:FALSE"], { stdio: "ignore" });
    const cert = await readFile(certPath, "utf8");
    const devices = new PhoneDevices(join(root, "devices.json")); await devices.load();
    const entry = await devices.create("d".repeat(64), "127.0.0.1", "mac.tail0000.ts.net");
    await host.start("127.0.0.1", "127.0.0.1", 0, phoneTls(cert, await readFile(keyPath, "utf8"), "127.0.0.1"));
    let asked = 0;
    // As the Mac does: act only when this call is the one that revoked it.
    const forget = async () => { if (await devices.revoke(entry.device.id)) asked++; };
    host.park(devices.device(entry.device.id)!, devices, undefined, forget);
    const post = (body: string) => new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = httpsRequest(host.origin + "/api/device", { method: "POST", ca: cert,
        headers: { authorization: `Bearer ${entry.token}`, "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, res => {
        let text = ""; res.on("data", chunk => { text += chunk; }); res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      });
      req.on("error", reject); req.end(body);
    });
    // The Safari link has the bearer but not the device ID, so it can't forget the iPhone.
    assert.doesNotMatch((await post(JSON.stringify({ forget: true }))).text, /forgotten/);
    assert.doesNotMatch((await post(JSON.stringify({ forget: true, deviceId: "someone-else" }))).text, /forgotten/);
    assert.equal(asked, 0);
    // Two at once: both are answered, but only one revokes.
    const both = await Promise.all([1, 2].map(() => post(JSON.stringify({ forget: true, deviceId: entry.device.id }))));
    assert.ok(both.every(reply => /forgotten/.test(reply.text)));
    assert.equal(asked, 1);
    assert.equal(devices.device(entry.device.id)?.revoked, true);
    // A second forget before the Mac closes the route changes nothing.
    await post(JSON.stringify({ forget: true, deviceId: entry.device.id }));
    assert.equal(asked, 1);
    host.routes.delete(entry.device.tokenHash);
    host.park(devices.device(entry.device.id)!, devices);
    assert.equal((await post(JSON.stringify({ forget: true, deviceId: entry.device.id }))).status, 403);
  } finally {
    await host.stop(); await rm(root, { recursive: true, force: true });
  }
});
