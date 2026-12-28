// RelayClient against a relay that sends frames it cannot decode.
import assert from "node:assert/strict";
import test from "node:test";
import * as encoding from "lib0/encoding";
import * as sync from "y-protocols/sync";
import * as Y from "yjs";
import { RelayClient } from "../src/client.ts";
import { randomId } from "../src/protocol.ts";
import { FakeSocket } from "./fake-socket.ts";

test("a frame the client cannot decode is dropped and the client reconnects instead of throwing", async () => {
  const { WebSocketServer } = await import("ws");
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  // Empty, a truncated awareness message, a truncated sync step 1: one per connection.
  const frames = [new Uint8Array([]), new Uint8Array([1, 5]), new Uint8Array([0, 0, 200])];
  let connections = 0;
  server.on("connection", (socket) => {
    const frame = frames[connections++ % frames.length]!;
    setTimeout(() => socket.send(frame), 20);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown) => uncaught.push(error);
  process.on("uncaughtException", onUncaught);
  const client = new RelayClient({ relay: `ws://127.0.0.1:${address.port}`, room: randomId(), key: randomId(),
    doc: new Y.Doc(), maxBackoff: 50 });
  try {
    const start = Date.now();
    while (connections < 4 && Date.now() - start < 5000) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(uncaught, []);
    assert.ok(connections >= 4, `${connections} connections`);
    assert.ok(client.status === "connecting" || client.status === "reconnecting", client.status);
  } finally {
    process.off("uncaughtException", onUncaught);
    client.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("a sync step 2 whose update Yjs cannot read does not mark the client synced", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  FakeSocket.instances = [];
  const doc = new Y.Doc();
  const client = new RelayClient({ relay: "ws://localhost:4456", room: "room", key: "key", doc,
    WebSocket: FakeSocket as unknown as typeof WebSocket });
  try {
    const synced = client.whenSynced().then(() => "synced", (error: Error) => error.message);
    const socket = FakeSocket.instances[0]!;
    socket.readyState = 1;
    socket.onopen!();
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, 0);
    encoding.writeVarUint(encoder, 1);
    encoding.writeVarUint8Array(encoder, new Uint8Array([200, 1, 2, 3, 99, 99]));
    const bytes = encoding.toUint8Array(encoder);
    const error = console.error;
    console.error = () => undefined;
    try {
      socket.onmessage!({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer });
    } finally { console.error = error; }
    assert.equal(client.synced, false);
    assert.equal(client.status, "denied");
    assert.match(await synced, /could not read/);
    t.mock.timers.tick(120000);
    assert.equal(FakeSocket.instances.length, 1, "no retry");
  } finally { client.destroy(); doc.destroy(); }
});

test("a readable sync step 2 still syncs", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  FakeSocket.instances = [];
  const doc = new Y.Doc();
  const client = new RelayClient({ relay: "ws://localhost:4456", room: "room", key: "key", doc,
    WebSocket: FakeSocket as unknown as typeof WebSocket });
  try {
    const socket = FakeSocket.instances[0]!;
    socket.readyState = 1;
    socket.onopen!();
    const source = new Y.Doc();
    source.getText("body").insert(0, "FADE IN:");
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, 0);
    encoding.writeVarUint(encoder, 1);
    encoding.writeVarUint8Array(encoder, Y.encodeStateAsUpdate(source));
    const bytes = encoding.toUint8Array(encoder);
    socket.onmessage!({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer });
    assert.equal(client.synced, true);
    assert.equal(client.status, "connected");
    assert.equal(doc.getText("body").toString(), "FADE IN:");
  } finally { client.destroy(); doc.destroy(); }
});

test("a document observer that throws while the first sync is applied does not deny the session", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  FakeSocket.instances = [];
  const doc = new Y.Doc();
  doc.getText("body").observe(() => { throw new Error("app bug"); });
  const client = new RelayClient({ relay: "ws://localhost:4456", room: "room", key: "key", doc,
    WebSocket: FakeSocket as unknown as typeof WebSocket });
  try {
    const socket = FakeSocket.instances[0]!;
    socket.readyState = 1;
    socket.onopen!();
    const source = new Y.Doc();
    source.getText("body").insert(0, "FADE IN:");
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, 0);
    encoding.writeVarUint(encoder, 1);
    encoding.writeVarUint8Array(encoder, Y.encodeStateAsUpdate(source));
    const bytes = encoding.toUint8Array(encoder);
    const error = console.error;
    console.error = () => undefined;
    try {
      socket.onmessage!({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer });
    } finally { console.error = error; }
    assert.equal(doc.getText("body").toString(), "FADE IN:");
    assert.equal(client.status, "connected");
    assert.equal(client.synced, true);
    assert.equal(socket.readyState, 1);
  } finally { client.destroy(); doc.destroy(); }
});

test("the app receives both sync and live updates with the relay origin, including observer failures", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  FakeSocket.instances = [];
  const doc = new Y.Doc(), source = new Y.Doc();
  const origins: unknown[] = [];
  const client = new RelayClient({
    relay: "ws://localhost:4456", room: "room", key: "key", doc, WebSocket: FakeSocket as unknown as typeof WebSocket,
    applyUpdate(bytes, origin) {
      origins.push(origin);
      Y.applyUpdate(doc, bytes, origin);
    },
  });
  try {
    const socket = FakeSocket.instances[0]!;
    socket.readyState = 1;
    socket.onopen!();
    const send = (write: (encoder: encoding.Encoder) => void) => {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, 0);
      write(encoder);
      socket.onmessage!({ data: encoding.toUint8Array(encoder).slice().buffer });
    };
    send(encoder => sync.writeSyncStep1(encoder, source));
    assert.equal(origins.length, 0);
    source.getText("body").insert(0, "FADE IN:");
    send(encoder => sync.writeSyncStep2(encoder, source));
    assert.equal(client.synced, true);
    assert.equal(doc.getText("body").toString(), "FADE IN:");
    const clock = Y.encodeStateVector(doc);
    source.getText("body").insert(8, " INT.");
    doc.getText("body").observe(() => { throw new Error("app bug"); });
    t.mock.method(console, "error", () => undefined);
    send(encoder => sync.writeUpdate(encoder, Y.encodeStateAsUpdate(source, clock)));
    assert.equal(doc.getText("body").toString(), "FADE IN: INT.");
    assert.equal(client.status, "connected");
    assert.equal(origins.length, 2);
    assert.ok(origins.every(origin => origin === client));
    send(encoder => sync.writeUpdate(encoder, Uint8Array.of(200, 1, 2, 3, 99, 99)));
    assert.equal(client.synced, false);
  } finally { client.destroy(); doc.destroy(); source.destroy(); }
});
