import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScreenplayDoc, parseFountain } from "@screenplay/engine";
import { PhoneServer } from "../../desktop/src/main/phone/server.ts";
import { PhoneInboxStore } from "../../desktop/src/main/phone/inbox.ts";
import { publishToPhone } from "../../desktop/src/renderer/features/phone/publisher.ts";
import { decodePairing } from "../src/pairing.ts";
import { nodeLinkCrypto } from "@screenplay/relay/sealed-node";
import { connect, type Row, type Presence } from "../src/live.ts";
import { deliver, syncReceipts, type Take } from "../src/outbox.ts";

async function until(ok: () => boolean) {
  for (let i = 0; i < 200 && !ok(); i++) await sleep(10);
  assert.ok(ok());
}
test("the phone keeps the production summary while the Mac sends only its name", async () => {
  const server = new PhoneServer({ title: "Ferry", revision: "v1", cues: [] });
  const info = await server.start("127.0.0.1"), pair = decodePairing(info.pairing, nodeLinkCrypto);
  const doc = ScreenplayDoc.fromScript(parseFountain("INT. FERRY - DAY\n\nA rope.\n\nINT. DECK - NIGHT\n\nRain."));
  const [, first, , second] = doc.paragraphs().map(p => p.id);
  let point = { paragraphId: first!, offset: 0 };
  let production = { v: 2 as const, active: null, sets: [], scenes: [], marks: {}, lockedPages: [] } as any;
  const host = publishToPhone(info.publisher, doc, () => ({ title: "Ferry", name: "Writer", writers: [], cursor: { head: point, anchor: point }, production }));
  let presence: Presence | null = null, state = "";
  const leave = connect(pair, () => {}, v => { presence = v; }, v => { state = v; });
  try {
    await until(() => state === "Live" && !!presence?.production);
    // Once the phone holds it, a caret move arrives without the summary and the phone still shows it.
    point = { paragraphId: second!, offset: 0 };
    host.refresh();
    await until(() => presence?.cursor === second);
    assert.deepEqual(presence!.production, production);
    production = { ...production, lockedPages: ["1"] };
    host.refresh();
    await until(() => (presence?.production as any)?.lockedPages?.[0] === "1");
  } finally { leave(); host.stop(); doc.ydoc.destroy(); await server.stop(); }
});

test("a forged summary from a client that left is replaced by the Mac's", async () => {
  const { RelayClient } = await import("@screenplay/relay/client");
  const { parseInvite } = await import("@screenplay/relay/protocol");
  const { sealedWebSocket } = await import("@screenplay/relay/sealed");
  const server = new PhoneServer({ title: "Ferry", revision: "v1", cues: [] });
  const info = await server.start("127.0.0.1"), pair = decodePairing(info.pairing, nodeLinkCrypto);
  // Another client with the same pairing poses as the Mac with a forged summary under a made-up name.
  const forger = new RelayClient({ ...pair.invite, doc: new ScreenplayDoc().ydoc, readOnly: true, WebSocket: sealedWebSocket(pair.link!) });
  const forged = { v: 2 as const, active: null, sets: [], scenes: [], marks: {}, lockedPages: ["forged"] } as any;
  forger.awareness.setLocalState({ user: { name: "Writer" }, doc: { name: "Ferry" }, cursor: null, production: forged, productionId: "x-1", have: "x-1" });
  let presence: Presence | null = null, state = "";
  const leave = connect(pair, () => {}, v => { presence = v; }, v => { state = v; });
  const doc = ScreenplayDoc.fromScript(parseFountain("INT. FERRY - DAY\n\nA rope."));
  let host: ReturnType<typeof publishToPhone> | undefined;
  try {
    await until(() => state === "Live" && (presence?.production as any)?.lockedPages?.[0] === "forged");
    forger.destroy();
    const real = { v: 2 as const, active: null, sets: [], scenes: [], marks: {}, lockedPages: ["real"] } as any;
    host = publishToPhone(info.publisher, doc, () => ({ title: "Ferry", name: "Writer", writers: [], cursor: null, production: real }));
    await until(() => (presence?.production as any)?.lockedPages?.[0] === "real");
  } finally { leave(); forger.destroy(); host?.stop(); doc.ydoc.destroy(); await server.stop(); }
});

test("live edits and awareness reach the reader; retries survive desktop review without editing the script", async () => {
  const dir = await mkdtemp(join(tmpdir(), "inklot-mobile-"));
  const store = new PhoneInboxStore(dir), key = "test-document-key";
  const server = new PhoneServer({ title: "Ferry", revision: "v1", cues: [] },
    () => {}, item => store.append(key, item));
  const info = await server.start("127.0.0.1"), pair = decodePairing(info.pairing, nodeLinkCrypto);
  const doc = ScreenplayDoc.fromScript(parseFountain("INT. FERRY - DAY\n\nA rope."));
  const id = doc.paragraphs()[1]!.id, point = { paragraphId: id, offset: 1 };
  const host = publishToPhone(info.publisher, doc, () => ({
    title: "Ferry", name: "Writer", writers: [], cursor: { head: point, anchor: point },
  }));
  let rows: Row[] = [], state = "", presence: Presence | null = null;
  const leave = connect(pair, v => { rows = v; }, v => { presence = v; }, v => { state = v; });
  try {
    await until(() => state === "Live" && rows.length === 2 && presence?.cursor === id);
    doc.insertText(id, 0, "Wet. ");
    await until(() => rows[1]?.text === "Wet. A rope.");
    const signal = new AbortController().signal;
    for (const kind of ["draft", "dictation", "note"] as const) {
      const item: Take = { kind, text: "Keep the rope.", sourceText: rows[1]!.text,
        id: "receipt-1234-" + kind, room: pair.invite.room, paragraphId: id,
        outcome: "pending", scene: "Scene 1", created: Date.now() };
      await deliver(pair, item, signal);
      await deliver(pair, item, signal);
      const saved = await store.list(key);
      assert.equal(saved.length, 1);
      assert.equal(saved[0]!.paragraphId, id);
      // Receipts are per device, so removal names the device that sent the item.
      await store.remove(key, item.id, saved[0]!.deviceId);
      const decision = kind === "dictation" ? "accepted" : "ignored";
      server.acknowledge(item.id, decision);
      await deliver(pair, item, signal);
      assert.deepEqual(await store.list(key), []);
      assert.equal((await syncReceipts(pair, signal, [item])).get(item.id), decision);
      await assert.rejects(deliver(pair, { ...item, text: "Changed" }, signal), /different content/);
    }
    assert.equal(doc.paragraphs().length, 2);
    await server.stop();
    await until(() => state === "The Mac stopped sharing");
  } finally {
    leave(); host.stop(); doc.ydoc.destroy(); await server.stop(); await rm(dir, { recursive: true });
  }
});
