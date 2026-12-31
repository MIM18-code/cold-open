// A co-writing session in one process: DocumentSessions as the app makes them, each with a real RelayClient, on a real
// relay, over wires the test controls. Writers have Track Changes and revision marks attached, as every window does.
import { advance } from "./world.ts";

import assert from "node:assert/strict";
import { plainText, REPAIR_ORIGIN, ScreenplayDoc, type Paragraph, type Script } from "@screenplay/engine";
import { createRelay, readKeyFor, RelayClient, type Relay, type RoomKeys } from "@screenplay/relay";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";

import { DocumentSession, SCENE_NUMBERS_ORIGIN } from "../../src/renderer/core/session.ts";
import { trackSession } from "../../src/renderer/features/revisions/tracking.ts";
import { followUndo } from "../../src/renderer/features/rewrite/records.ts";
import { followCues, writeCast } from "../../src/renderer/features/table-read/cast-store.ts";
import { changes, fragmentText, watchChanges } from "../../src/renderer/features/track-changes/model.ts";
import { Wire } from "./wire.ts";

/** One relay serves every room of a test file; closing it ends the file's process cleanly. */
export const relay: Relay = await createRelay();

const NAMES = ["Ana", "Ben", "Cleo", "Dev", "Eli", "Fay", "Gus", "Hana"];

export interface Presence { user: { name: string }; cursor: unknown }

export class Peer {
  readonly name: string;
  readonly session: DocumentSession;
  readonly awareness: Awareness;
  readonly client: RelayClient;
  readonly wire: Wire;
  readonly isReader: boolean;
  private readonly offs: (() => void)[] = [];

  constructor(room: Room, index: number, session: DocumentSession, isReader: boolean) {
    this.name = isReader ? `Reader ${index}` : NAMES[index % NAMES.length]!;
    this.isReader = isReader;
    this.session = session;
    // Who wins when two write in one place depends on client IDs, so they are part of the seed.
    session.doc.ydoc.clientID = room.clientId();
    this.awareness = new Awareness(session.doc.ydoc);
    this.awareness.setLocalState({ user: { name: this.name }, cursor: null } satisfies Presence);
    if (isReader) session.setReadOnly(true);
    this.offs.push(trackSession(session), watchChanges(session, () => this.name), followUndo(session), followCues(session));
    const key = isReader ? room.keys.readKey : room.keys.key;
    this.wire = new Wire(() => relay, room.keys.room, key);
    this.client = new RelayClient({
      relay: "ws://relay.test", room: room.keys.room, key, doc: session.doc.ydoc, awareness: this.awareness, readOnly: isReader, WebSocket: this.wire.WebSocket,
      applyUpdate: (update, origin) => session.doc.applyUpdate(update, origin),
    });
  }

  get doc(): ScreenplayDoc { return this.session.doc; }
  get text(): string { return this.doc.body.toString(); }
  /** The other people this peer sees, by name. */
  get sees(): string[] {
    return [...this.awareness.getStates()].filter(([id]) => id !== this.awareness.clientID).map(([, state]) => (state as Presence).user.name).sort();
  }

  leave(): void {
    for (const off of this.offs.splice(0)) off();
    this.client.destroy();
    this.awareness.destroy();
    this.session.destroy();
    this.doc.ydoc.destroy();
  }
}

export class Room {
  readonly peers: Peer[] = [];
  /** What each has written, one update each, which a sync folder can bring to anyone at any time. */
  readonly written: { by: Peer; update: Uint8Array }[] = [];
  /** Repairs that did not wait for the rest of the script. */
  readonly early: string[] = [];
  keys: RoomKeys;
  private readonly ids: () => number;

  constructor(script: Script, options: { writers: number; readers?: number; pick?: () => number }) {
    const pick = options.pick ?? Math.random;
    this.ids = () => 1 + Math.floor(pick() * 0xfffffff);
    this.keys = relay.createRoom();
    const ydoc = new Y.Doc();
    ydoc.clientID = this.clientId();
    const host = new DocumentSession(ScreenplayDoc.fromScript(script, ydoc));
    // Each character with a line has a voice, which follows their cues.
    writeCast(host, { characters: script.paragraphs.filter((p) => p.type === "character").map(({ id, runs }) =>
      ({ id, name: plainText(runs), aliases: [], cueIds: [id], locked: true, voices: {} })) });
    host.undo.clear();
    this.add(host, false);
    this.settle();
    for (let i = 1; i < options.writers; i++) this.join();
    for (let i = 0; i < (options.readers ?? 0); i++) this.join(true);
    this.settle();
  }

  get writers(): Peer[] { return this.peers.filter((peer) => !peer.isReader); }

  clientId(): number {
    for (;;) {
      const id = this.ids();
      if (this.peers.every((peer) => peer.doc.ydoc.clientID !== id)) return id;
    }
  }

  /** Someone joins with an empty script, as from an invite. */
  join(isReader = false): Peer { return this.add(new DocumentSession(new ScreenplayDoc()), isReader); }

  private add(session: DocumentSession, isReader: boolean): Peer {
    const peer = new Peer(this, this.peers.length, session, isReader);
    this.peers.push(peer);
    peer.doc.ydoc.on("update", (update: Uint8Array, origin: unknown, _doc: Y.Doc, { local }: Y.Transaction) => {
      if (local) this.written.push({ by: peer, update });
      if ((origin === REPAIR_ORIGIN || origin === SCENE_NUMBERS_ORIGIN || String(origin) === "Symbol(follow-move)") && peer.doc.isWaiting) this.early.push(`${peer.name} repaired a script that part of is missing`);
    });
    return peer;
  }

  /** The relay's program restarts: it forgets the script, and its writers bring it back. */
  restartRelay(): void {
    relay.closeRoom(this.keys.room, 1001);
    this.keys = relay.createRoom(this.keys.key);
    assert.equal(this.keys.readKey, readKeyFor(this.keys.key));
  }

  /** Everyone is back online and everything sent has arrived. Fails if the peers never stop answering each other. */
  settle(): void {
    for (const { wire } of this.peers) wire.restore();
    let quiet = 0;
    for (let round = 0; quiet < 2; round++) {
      assert.ok(round < 400, "the peers never stop answering each other");
      let moved = 0;
      for (const { wire } of this.peers) moved += wire.carry("up") + wire.carry("down");
      advance(0);
      if (moved) { quiet = 0; continue; }
      if (this.peers.some(({ client, wire, doc }) => wire.waiting || client.status !== "connected" || doc.isWaiting)) {
        const lost = this.peers.find(({ client }) => !["connected", "connecting", "reconnecting"].includes(client.status));
        assert.ok(!lost, `${lost?.name} is ${lost?.client.status}: ${lost?.client.reason}`);
        // Backoff between attempts goes up to 30 seconds and a quarter more.
        advance(1000);
        quiet = 0;
        continue;
      }
      quiet++;
    }
  }

  close(): void {
    for (const peer of this.peers.splice(0)) peer.leave();
    relay.closeRoom(this.keys.room);
    advance(0);
  }
}

export const lines = (doc: ScreenplayDoc): string[] => doc.paragraphs().map((p) => `${p.type}:${plainText(p.runs)}`);

/** The tracked changes as a writer sees them in the list and in the script. */
const review = (doc: ScreenplayDoc) => changes(doc).map(({ id, author, added, removed, range, paragraphId }) =>
  ({ id, author, added, removed: fragmentText(removed), range, paragraphId }));

/** What holds in every copy after every change, whatever is still on its way. */
export function checkCopy({ name, doc, isReader }: Peer): void {
  // A reader leaves repairs to the writers, so for a moment it can hold what one of them is about to repair.
  if (!isReader) assert.deepEqual(doc.validate(), [], `${name}'s script is well formed`);
  const cached = doc.paragraphs();
  type Entries = { paragraph: Paragraph; start: number; end: number }[];
  const cache = doc as unknown as { entries(): Entries; readEntries(): { entries: Entries } }, read = cache.readEntries().entries;
  assert.deepEqual(cached, read.map(({ paragraph }) => paragraph), `${name}'s list of paragraphs is what the document says`);
  assert.deepEqual(cache.entries(), read, `${name} knows where each paragraph is`);
}

/** Everyone who is connected sees everyone else, at once and not at the next move of a caret. */
export function checkPresence(room: Room): void {
  for (const peer of room.peers) {
    const others = room.peers.filter((other) => other !== peer).map(({ name }) => name).sort(), sees = peer.sees;
    assert.deepEqual(sees.filter((name) => others.includes(name)), others, `${peer.name} sees who is there at once`);
  }
}

/**
 * Everyone has the same script, and so does the file each would save and a guest who joins now. With two copies of a
 * scene, which one a tracked change is listed in depends on the copy that came first, so that is not compared.
 */
export function checkAgreement(room: Room, isOneCopy = true): void {
  const [host, ...others] = room.peers as [Peer, ...Peer[]];
  assert.deepEqual(room.early, []);
  const script = host.doc.toScript(), state = Y.encodeStateVector(host.doc.ydoc), tracked = review(host.doc);
  for (const peer of room.peers) {
    checkCopy(peer);
    assert.deepEqual(peer.doc.validate(), [], `${peer.name}'s script is well formed in the end`);
  }
  for (const peer of others) {
    assert.deepEqual(lines(peer.doc), lines(host.doc), `${peer.name} and ${host.name} read the same lines`);
    assert.deepEqual(peer.doc.toScript(), script, `${peer.name} and ${host.name} have the same script`);
    assert.deepEqual(Y.encodeStateVector(peer.doc.ydoc), state, `${peer.name} and ${host.name} have the same history`);
    if (isOneCopy) assert.deepEqual(review(peer.doc), tracked, `${peer.name} and ${host.name} see the same tracked changes`);
  }
  assert.deepEqual(ScreenplayDoc.fromUpdate(host.doc.encodeState()).toScript(), script, "the saved script opens the same");
  const guest = room.join(true);
  room.settle();
  assert.deepEqual(guest.doc.toScript(), script, "someone who joins now gets the same script");
}
