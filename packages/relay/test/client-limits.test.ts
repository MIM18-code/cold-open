// What a relay can make RelayClient hold: one frame, and the document across reconnects.
import assert from "node:assert/strict";
import test from "node:test";
import * as encoding from "lib0/encoding";
import * as Y from "yjs";
import { RelayClient } from "../src/client.ts";
import { FakeSocket } from "./fake-socket.ts";

/** A sync message carrying `length` new characters from a fresh writer: step 1 is sync step 2, step 2 an update. */
function syncFrame(step: 1 | 2, length: number): ArrayBuffer {
  const doc = new Y.Doc();
  doc.getText("body").insert(0, "x".repeat(length));
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, 0);
  encoding.writeVarUint(encoder, step);
  encoding.writeVarUint8Array(encoder, Y.encodeStateAsUpdate(doc));
  const bytes = encoding.toUint8Array(encoder);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function open(socket: FakeSocket): void {
  socket.readyState = 1;
  socket.onopen!();
}

test("a frame past maxFrameBytes is not applied and stops the client without retrying", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  FakeSocket.instances = [];
  const doc = new Y.Doc();
  const client = new RelayClient({ relay: "ws://localhost:4456", room: "room", key: "key", doc, maxFrameBytes: 1024,
    WebSocket: FakeSocket as unknown as typeof WebSocket });
  try {
    open(FakeSocket.instances[0]!);
    FakeSocket.instances[0]!.onmessage!({ data: syncFrame(1, 2000) });
    assert.equal(doc.getText("body").length, 0);
    assert.equal(client.status, "denied");
    assert.equal(client.synced, false);
    t.mock.timers.tick(120000);
    assert.equal(FakeSocket.instances.length, 1);
  } finally { client.destroy(); doc.destroy(); }
});

test("updates that take the document past maxDocBytes stop the client, across reconnects", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  FakeSocket.instances = [];
  const limit = 64 * 1024;
  const doc = new Y.Doc();
  const client = new RelayClient({ relay: "ws://localhost:4456", room: "room", key: "key", doc, maxDocBytes: limit,
    WebSocket: FakeSocket as unknown as typeof WebSocket });
  const denied = () => client.status === "denied";
  try {
    for (let round = 0; round < 20 && !denied(); round++) {
      const socket = FakeSocket.instances.at(-1)!;
      open(socket);
      socket.onmessage!({ data: syncFrame(1, 100) });
      for (let i = 0; i < 4 && !denied(); i++) socket.onmessage!({ data: syncFrame(2, 2000) });
      if (!denied()) {
        socket.close();
        t.mock.timers.tick(120000);
      }
    }
    assert.equal(client.status, "denied");
    assert.match(client.reason, /too large/);
    const size = Y.encodeStateAsUpdate(doc).length;
    assert.ok(size > limit && size < limit * 1.25, `${size} bytes against a limit of ${limit}`);
    const sockets = FakeSocket.instances.length;
    t.mock.timers.tick(120000);
    assert.equal(FakeSocket.instances.length, sockets, "no retry");
  } finally { client.destroy(); doc.destroy(); }
});

test("a document within the default limits syncs as before", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  FakeSocket.instances = [];
  const doc = new Y.Doc();
  const client = new RelayClient({ relay: "ws://localhost:4456", room: "room", key: "key", doc,
    WebSocket: FakeSocket as unknown as typeof WebSocket });
  try {
    open(FakeSocket.instances[0]!);
    FakeSocket.instances[0]!.onmessage!({ data: syncFrame(1, 200_000) });
    assert.equal(client.status, "connected");
    assert.equal(doc.getText("body").length, 200_000);
  } finally { client.destroy(); doc.destroy(); }
});
