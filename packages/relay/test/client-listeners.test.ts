// An app listener that throws is the app's bug: RelayClient reports it and keeps the session.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import * as encoding from "lib0/encoding";
import * as awarenessProtocol from "y-protocols/awareness";
import * as Y from "yjs";
import { RelayClient } from "../src/client.ts";
import { FakeSocket } from "./fake-socket.ts";

function start(t: TestContext): { client: RelayClient; doc: Y.Doc; socket: FakeSocket } {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  FakeSocket.instances = [];
  const doc = new Y.Doc();
  const client = new RelayClient({ relay: "ws://localhost:4456", room: "room", key: "key", doc,
    WebSocket: FakeSocket as unknown as typeof WebSocket });
  const socket = FakeSocket.instances[0]!;
  socket.readyState = 1;
  socket.onopen!();
  return { client, doc, socket };
}

function deliver(socket: FakeSocket, write: (encoder: encoding.Encoder) => void): void {
  const encoder = encoding.createEncoder();
  write(encoder);
  const bytes = encoding.toUint8Array(encoder);
  socket.onmessage!({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer });
}

function syncStep2(socket: FakeSocket): void {
  deliver(socket, (encoder) => {
    encoding.writeVarUint(encoder, 0);
    encoding.writeVarUint(encoder, 1);
    encoding.writeVarUint8Array(encoder, Y.encodeStateAsUpdate(new Y.Doc()));
  });
}

/** Run with console.error captured, and return what was logged. */
function quietly(run: () => void): unknown[][] {
  const logged: unknown[][] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => logged.push(args);
  try { run(); } finally { console.error = error; }
  return logged;
}

test("an awareness listener that throws does not drop the connection", t => {
  const { client, doc, socket } = start(t);
  const other = new awarenessProtocol.Awareness(new Y.Doc());
  const broken = () => { throw new Error("app bug"); };
  try {
    syncStep2(socket);
    client.awareness.on("change", broken);
    other.setLocalState({ name: "Ada" });
    const logged = quietly(() => deliver(socket, (encoder) => {
      encoding.writeVarUint(encoder, 1);
      encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(other, [other.clientID]));
    }));
    assert.equal(socket.readyState, 1);
    assert.equal(client.status, "connected");
    assert.equal(FakeSocket.instances.length, 1);
    assert.deepEqual(client.awareness.getStates().get(other.clientID), { name: "Ada" });
    assert.equal(logged.length, 1);
  } finally { client.awareness.off("change", broken); other.destroy(); client.destroy(); doc.destroy(); }
});

test("a status listener that throws does not stop the sync listeners or drop the connection", t => {
  const { client, doc, socket } = start(t);
  try {
    client.onStatus(() => { throw new Error("app bug"); });
    let synced = 0;
    client.onSynced(() => synced++);
    const logged = quietly(() => syncStep2(socket));
    assert.equal(synced, 1);
    assert.equal(client.synced, true);
    assert.equal(client.status, "connected");
    assert.equal(socket.readyState, 1);
    assert.equal(logged.length, 1);
  } finally { quietly(() => client.destroy()); doc.destroy(); }
});

test("a truncated awareness message still drops the connection", t => {
  const { client, doc, socket } = start(t);
  try {
    syncStep2(socket);
    deliver(socket, (encoder) => {
      encoding.writeVarUint(encoder, 1);
      encoding.writeVarUint8Array(encoder, new Uint8Array([1, 5]));
    });
    assert.equal(socket.readyState, 3);
    assert.equal(client.status, "reconnecting");
  } finally { client.destroy(); doc.destroy(); }
});
