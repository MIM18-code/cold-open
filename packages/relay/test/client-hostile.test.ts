// What RelayClient does with a relay that stalls, sends text, or keeps talking after it has been refused.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import * as encoding from "lib0/encoding";
import * as Y from "yjs";
import { RelayClient } from "../src/client.ts";
import { FakeSocket } from "./fake-socket.ts";

function start(t: TestContext, options: { maxFrameBytes?: number; maxDocBytes?: number } = {}): { client: RelayClient; doc: Y.Doc } {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  FakeSocket.instances = [];
  const doc = new Y.Doc();
  const client = new RelayClient({ relay: "ws://localhost:4456", room: "room", key: "key", doc, connectTimeout: 1000, syncTimeout: 4000,
    WebSocket: FakeSocket as unknown as typeof WebSocket, ...options });
  return { client, doc };
}

function open(socket: FakeSocket): void {
  socket.readyState = 1;
  socket.onopen!();
}

function frame(write: (encoder: encoding.Encoder) => void): ArrayBuffer {
  const encoder = encoding.createEncoder();
  write(encoder);
  const bytes = encoding.toUint8Array(encoder);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

const step1 = () => frame((e) => { encoding.writeVarUint(e, 0); encoding.writeVarUint(e, 0); encoding.writeVarUint8Array(e, Y.encodeStateVector(new Y.Doc())); });
const step2 = () => frame((e) => { encoding.writeVarUint(e, 0); encoding.writeVarUint(e, 1); encoding.writeVarUint8Array(e, Y.encodeStateAsUpdate(new Y.Doc())); });
const update = (bytes: Uint8Array) => frame((e) => { encoding.writeVarUint(e, 0); encoding.writeVarUint(e, 2); encoding.writeVarUint8Array(e, bytes); });

test("a relay that sends its first message and then goes silent is dropped at the sync timeout and retried", t => {
  const { client, doc } = start(t);
  try {
    const socket = FakeSocket.instances[0]!;
    open(socket);
    socket.onmessage!({ data: step1() });
    t.mock.timers.tick(3999);
    assert.equal(socket.readyState, 1);
    t.mock.timers.tick(1);
    assert.equal(socket.readyState, 3);
    assert.equal(client.status, "reconnecting");
  } finally { client.destroy(); doc.destroy(); }
});

test("more messages before the script arrives do not extend the sync timeout", t => {
  const { client, doc } = start(t);
  try {
    const socket = FakeSocket.instances[0]!;
    open(socket);
    for (let i = 0; i < 8; i++) {
      socket.onmessage?.({ data: step1() });
      t.mock.timers.tick(500);
    }
    assert.equal(socket.readyState, 3);
  } finally { client.destroy(); doc.destroy(); }
});

test("a text frame is dropped without being read as a length", t => {
  const { client, doc } = start(t);
  try {
    const socket = FakeSocket.instances[0]!;
    open(socket);
    socket.onmessage!({ data: step2() });
    assert.equal(client.status, "connected");
    // As bytes this would be a request for 200 MB; as a count of ten it would parse as a sync message.
    for (const text of ["200000000", "10", "99999999999999999999"]) {
      const current = FakeSocket.instances.at(-1)!;
      if (current.readyState !== 1) open(current);
      assert.doesNotThrow(() => current.onmessage!({ data: text as unknown as ArrayBuffer }));
      assert.equal(current.readyState, 3, `"${text}" closes the socket`);
      t.mock.timers.tick(60000);
    }
    assert.notEqual(client.status, "denied");
  } finally { client.destroy(); doc.destroy(); }
});

test("a refusal by this client takes effect at once, whatever the relay sends or closes with afterwards", t => {
  const { client, doc } = start(t, { maxFrameBytes: 64 });
  try {
    const socket = FakeSocket.instances[0]!;
    open(socket);
    // A real socket closes later, and the relay picks the close code. Keep it open to stand in for that.
    socket.close = () => undefined;
    socket.onmessage!({ data: new ArrayBuffer(65) });
    assert.equal(client.status, "denied");
    assert.match(client.reason, /too large/);
    // Nothing more is read from it, and a "not open yet" close does not turn the refusal into a reconnect.
    assert.equal(socket.onmessage, null);
    assert.equal(socket.onclose, null);
    t.mock.timers.tick(120000);
    assert.equal(client.status, "denied");
    assert.equal(FakeSocket.instances.length, 1);
  } finally { client.destroy(); doc.destroy(); }
});

test("a change the client cannot read after the first sync reconnects instead of being skipped", t => {
  const { client, doc } = start(t);
  try {
    const socket = FakeSocket.instances[0]!;
    open(socket);
    socket.onmessage!({ data: step2() });
    assert.equal(client.status, "connected");
    socket.onmessage!({ data: update(new Uint8Array(40).fill(0xff)) });
    assert.equal(socket.readyState, 3);
    assert.equal(client.status, "reconnecting");
  } finally { client.destroy(); doc.destroy(); }
});

test("updates Yjs keeps in part before failing count toward the document limit across reconnections", t => {
  const { client, doc } = start(t, { maxDocBytes: 16 * 1024 });
  try {
    // Without its last byte, the delete set, Yjs keeps the text and then throws. Each is under a sixteenth of the limit.
    const part = () => {
      const source = new Y.Doc();
      source.getText("body").insert(0, "x".repeat(900));
      const whole = Y.encodeStateAsUpdate(source);
      return update(whole.subarray(0, whole.length - 1));
    };
    let rounds = 0;
    while (client.status !== "denied" && rounds < 60) {
      const socket = FakeSocket.instances.at(-1)!;
      open(socket);
      socket.onmessage!({ data: step2() });
      socket.onmessage?.({ data: part() });
      rounds++;
      for (let waited = 0; client.status === "reconnecting" && FakeSocket.instances.at(-1) === socket && waited < 120000; waited += 100) t.mock.timers.tick(100);
    }
    assert.equal(client.status, "denied", `still accepting after ${rounds} partly kept updates`);
    assert.match(client.reason, /too large/);
    assert.ok(rounds <= 24, `stopped after ${rounds} updates of 900 bytes into 16 KiB`);
  } finally { client.destroy(); doc.destroy(); }
});

test("a listener that throws while presence is cleared does not hide the refusal", t => {
  const { client, doc } = start(t, { maxFrameBytes: 64 });
  t.mock.method(console, "error", () => undefined);
  try {
    const socket = FakeSocket.instances[0]!;
    open(socket);
    socket.onmessage!({ data: step2() });
    // Someone else is present, and the app's listener fails when they leave.
    const other = new Y.Doc();
    const presence = frame((e) => {
      encoding.writeVarUint(e, 1);
      const inner = encoding.createEncoder();
      encoding.writeVarUint(inner, 1);
      encoding.writeVarUint(inner, other.clientID);
      encoding.writeVarUint(inner, 1);
      encoding.writeVarString(inner, JSON.stringify({ user: { name: "Maya" } }));
      encoding.writeVarUint8Array(e, encoding.toUint8Array(inner));
    });
    socket.onmessage!({ data: presence });
    const failing = (change: { removed: number[] }) => { if (change.removed.length) throw new Error("listener failed"); };
    client.awareness.on("change", failing);
    assert.doesNotThrow(() => socket.onmessage!({ data: new ArrayBuffer(65) }));
    client.awareness.off("change", failing);
    assert.equal(client.status, "denied");
  } finally { client.destroy(); doc.destroy(); }
});
