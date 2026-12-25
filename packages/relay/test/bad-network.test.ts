// Co-writing over real sockets on a bad network: TCP that arrives late and in pieces, stops for a while and breaks off,
// also in the middle of a message. The random sessions of apps/desktop/test/collab have a simulated network instead.
import assert from "node:assert/strict";
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { test } from "node:test";

import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";

import { RelayClient } from "../src/client.ts";
import { createRelay } from "../src/relay.ts";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const chance = (share: number) => Math.random() < share;
async function until(check: () => boolean, what: () => string): Promise<void> {
  // Long, for a busy machine: it ends as soon as the check holds.
  for (const end = Date.now() + 60_000; !check(); await pause(20)) assert.ok(Date.now() < end, what());
}

/** One writer's way to the relay. */
class Line {
  isBad = true;
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();
  constructor(port: number) {
    this.server = createServer((near) => {
      const far = connect(port, "127.0.0.1");
      void this.pass(near, far);
      void this.pass(far, near);
    }).listen(0, "127.0.0.1");
  }
  get url(): string { return `ws://127.0.0.1:${(this.server.address() as AddressInfo).port}`; }
  private async pass(from: Socket, to: Socket): Promise<void> {
    this.sockets.add(from);
    from.setNoDelay(true).on("error", () => {});
    try {
      for await (const data of from as AsyncIterable<Buffer>) {
        for (let at = 0, size; at < data.length; at += size) {
          size = this.isBad ? 1 + Math.floor(Math.random() * 400) : data.length;
          if (this.isBad) await pause(chance(0.02) ? 150 : Math.random() * 4);
          to.write(data.subarray(at, at + size));
        }
      }
    } catch { /* cut */ }
    this.sockets.delete(from);
    to.destroy();
  }
  cut(): void { for (const socket of this.sockets) chance(0.5) ? socket.destroy() : socket.resetAndDestroy(); }
  close(): void { this.cut(); this.server.close(); }
}

test("writers on a bad network end with one text and everything they typed, and see each other", async () => {
  const relay = await createRelay({ host: "127.0.0.1", port: 0 }), { room, key, readKey } = relay.createRoom();
  const people = ["Ana", "Ben", "Cleo", "Reader"].map((name) => {
    const readOnly = name === "Reader", line = new Line(relay.port), doc = new Y.Doc(), awareness = new Awareness(doc);
    awareness.setLocalState({ user: { name } });
    return { name, readOnly, line, doc, awareness, text: doc.getText("body"), connect: () => new RelayClient({ relay: line.url, room, key: readOnly ? readKey : key, doc, awareness, readOnly, maxBackoff: 100 }) };
  });
  await pause(20);
  const clients = people.map(({ connect }) => connect()), writers = people.filter(({ readOnly }) => !readOnly), typed = new Set<string>();
  const sees = ({ awareness }: typeof people[0]) => [...awareness.getStates().values()].map((state) => state.user?.name).sort().join();
  try {
    await until(() => clients.every(({ synced }) => synced), () => "everyone joins");
    let isRestarted = false;
    for (let next = 0x4e00, end = Date.now() + 3000; Date.now() < end; await pause(2)) {
      for (const { text } of writers) if (chance(0.3)) {
        const letter = String.fromCharCode(next++);
        text.insert(Math.floor(Math.random() * (text.length + 1)), letter);
        typed.add(letter);
      }
      for (const { line } of people) if (chance(0.01)) line.cut();
      if (isRestarted || Date.now() < end - 1500) continue;
      // The relay's program restarts and has forgotten the script.
      relay.closeRoom(room, 1001);
      relay.createRoom(key);
      isRestarted = true;
    }
    for (const { line } of people) line.isBad = false;
    const isDone = () => people.every((person) => person.text.toString() === people[0]!.text.toString() && person.text.length >= typed.size && sees(person) === "Ana,Ben,Cleo,Reader");
    await until(isDone, () => `everyone agrees: ${typed.size} letters typed, ${people.map((person, i) => `${person.name} (${clients[i]!.status}) has ${person.text.length} and sees ${sees(person)}`).join("; ")}`);
    assert.deepEqual([...people[0]!.text.toString()].sort(), [...typed].sort());
  } finally {
    for (const client of clients) client.destroy();
    for (const { awareness, line } of people) { awareness.destroy(); line.close(); }
    await relay.close();
  }
});
