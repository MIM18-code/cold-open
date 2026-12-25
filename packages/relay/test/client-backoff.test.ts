// How long RelayClient waits for a relay, and how quickly it tries again.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import * as encoding from "lib0/encoding";
import * as Y from "yjs";
import { RelayClient } from "../src/client.ts";
import { CLOSE_NOT_OPEN } from "../src/protocol.ts";
import { FakeSocket } from "./fake-socket.ts";

function start(t: TestContext): { client: RelayClient; doc: Y.Doc } {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  FakeSocket.instances = [];
  const doc = new Y.Doc();
  const client = new RelayClient({ relay: "ws://localhost:4456", room: "room", key: "key", doc, connectTimeout: 1000,
    WebSocket: FakeSocket as unknown as typeof WebSocket });
  return { client, doc };
}

function open(socket: FakeSocket): void {
  socket.readyState = 1;
  socket.onopen!();
}

function syncStep2(socket: FakeSocket): void {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, 0);
  encoding.writeVarUint(encoder, 1);
  encoding.writeVarUint8Array(encoder, Y.encodeStateAsUpdate(new Y.Doc()));
  const bytes = encoding.toUint8Array(encoder);
  socket.onmessage!({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer });
}

/** Advance the clock until the client opens another socket, and return how long that took. */
function untilNextSocket(t: TestContext): number {
  const count = FakeSocket.instances.length;
  let waited = 0;
  while (FakeSocket.instances.length === count && waited < 120000) {
    t.mock.timers.tick(10);
    waited += 10;
  }
  return waited;
}

test("a relay that opens the socket and never syncs is dropped at the timeout and retried", t => {
  const { client, doc } = start(t);
  try {
    const socket = FakeSocket.instances[0]!;
    open(socket);
    t.mock.timers.tick(999);
    assert.equal(socket.readyState, 1);
    t.mock.timers.tick(1);
    assert.equal(socket.readyState, 3);
    assert.equal(client.status, "reconnecting");
    untilNextSocket(t);
    assert.equal(FakeSocket.instances.length, 2);
  } finally { client.destroy(); doc.destroy(); }
});

test("a relay that answers at once is given as long as it needs to send the document", t => {
  const { client, doc } = start(t);
  try {
    const socket = FakeSocket.instances[0]!;
    open(socket);
    // The relay's sync step 1 arrives at once; step 2, the whole script, takes longer than the timeout to arrive.
    const step1 = encoding.createEncoder();
    encoding.writeVarUint(step1, 0);
    encoding.writeVarUint(step1, 0);
    encoding.writeVarUint8Array(step1, Y.encodeStateVector(new Y.Doc()));
    const bytes = encoding.toUint8Array(step1);
    socket.onmessage!({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer });
    t.mock.timers.tick(5000);
    assert.equal(socket.readyState, 1);
    syncStep2(socket);
    assert.equal(client.status, "connected");
    assert.equal(FakeSocket.instances.length, 1);
  } finally { client.destroy(); doc.destroy(); }
});

test("a relay that opens and then closes every socket is retried with growing gaps", t => {
  const { client, doc } = start(t);
  try {
    const gaps: number[] = [];
    for (let i = 0; i < 8; i++) {
      const socket = FakeSocket.instances.at(-1)!;
      open(socket);
      socket.close(CLOSE_NOT_OPEN, "");
      gaps.push(untilNextSocket(t));
    }
    assert.ok(gaps[2]! >= 2 * gaps[0]!, `gaps ${gaps.join(", ")}`);
    // A reader waiting for a writer still checks every few seconds, not every 30.
    assert.ok(Math.max(...gaps) <= 6250, `gaps ${gaps.join(", ")}`);
    assert.equal(client.status, "reconnecting");
  } finally { client.destroy(); doc.destroy(); }
});

test("a relay that sends an unreadable frame after every sync is retried with growing gaps", t => {
  const { client, doc } = start(t);
  try {
    const gaps: number[] = [];
    for (let i = 0; i < 6; i++) {
      const socket = FakeSocket.instances.at(-1)!;
      open(socket);
      syncStep2(socket);
      assert.equal(client.status, "connected");
      // A truncated awareness message.
      socket.onmessage!({ data: new Uint8Array([1, 5]).buffer as ArrayBuffer });
      assert.equal(socket.readyState, 3);
      gaps.push(untilNextSocket(t));
    }
    assert.ok(gaps[4]! >= 4 * gaps[0]!, `gaps ${gaps.join(", ")}`);
  } finally { client.destroy(); doc.destroy(); }
});

test("a connection that syncs starts the backoff over", t => {
  const { client, doc } = start(t);
  try {
    for (let i = 0; i < 4; i++) {
      FakeSocket.instances.at(-1)!.close();
      untilNextSocket(t);
    }
    const socket = FakeSocket.instances.at(-1)!;
    open(socket);
    syncStep2(socket);
    assert.equal(client.status, "connected");
    // Synced connections are not timed out.
    t.mock.timers.tick(5000);
    assert.equal(socket.readyState, 1);
    const count = FakeSocket.instances.length;
    socket.close();
    // Check the deadline directly. Sampling every 10 ms rounds a valid 624 ms retry up to 630.
    t.mock.timers.tick(625);
    assert.equal(FakeSocket.instances.length, count + 1);
  } finally { client.destroy(); doc.destroy(); }
});

test("a connection that ends in an error without a close is retried, as Node 22's own WebSocket reports a refused one", t => {
  const { client, doc } = start(t);
  try {
    FakeSocket.instances[0]!.onerror!();
    assert.equal(client.status, "reconnecting");
    untilNextSocket(t);
    assert.equal(FakeSocket.instances.length, 2);
    // Browsers send both. The close that follows must not count as another failure.
    const socket = FakeSocket.instances[1]!;
    socket.onerror!();
    socket.close();
    untilNextSocket(t);
    t.mock.timers.tick(900);
    assert.equal(FakeSocket.instances.length, 3);
  } finally { client.destroy(); doc.destroy(); }
});

test("a script still going up is not silence; one that has stopped is", t => {
  const { client, doc } = start(t);
  try {
    const socket = Object.assign(FakeSocket.instances[0]!, { bufferedAmount: 3000 });
    open(socket);
    syncStep2(socket);
    for (const left of [2000, 1000]) {
      socket.bufferedAmount = left;
      t.mock.timers.tick(30_000);
      assert.equal(client.status, "connected");
    }
    t.mock.timers.tick(30_000);
    assert.equal(client.status, "reconnecting");
    assert.equal(socket.readyState, 3);
  } finally { client.destroy(); doc.destroy(); }
});
