// Backlot as it follows a live script: its own copy of our engine and relay client, used as its live-script.ts does.
import "./world.ts";

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type * as Engine from "@screenplay/engine";

import { relay, type Room } from "./room.ts";
import { Wire } from "./wire.ts";

/** Where a built Backlot checkout is, if there is one. */
export const root = process.env.BACKLOT;
const load = (path: string) => root ? import(pathToFileURL(join(root, path)).href) : {} as any;
export const engine: typeof Engine = await load("packages/screenplay/dist/engine/index.js");
const { RelayClient } = await load("packages/screenplay/dist/relay/client.js"), Y = await load("node_modules/yjs/dist/yjs.mjs");
const { Awareness } = await load("node_modules/y-protocols/awareness.js");

export class Backlot {
  readonly doc: Engine.ScreenplayDoc;
  readonly wire: Wire;
  private readonly client;

  constructor({ keys: { room, readKey } }: Room) {
    const ydoc = new Y.Doc();
    this.doc = new engine.ScreenplayDoc(ydoc, { repair: false });
    const awareness = new Awareness(ydoc);
    awareness.setLocalState({ user: { name: "Backlot", readOnly: true, app: "backlot" }, cursor: null });
    this.wire = new Wire(() => relay, room, readKey);
    this.client = new RelayClient({
      relay: "ws://relay.test", room, key: readKey, doc: ydoc, awareness, readOnly: true, WebSocket: this.wire.WebSocket,
      applyUpdate: (update: Uint8Array, origin: unknown) => this.doc.applyUpdate(update, origin),
    });
  }

  /** Whether it has the whole script. It hasn't while it reconnects, which it does after 30 seconds of silence. */
  get caughtUp(): boolean {
    return this.client.status === "connected" && this.client.synced;
  }

  leave(): void {
    this.client.destroy();
    this.doc.ydoc.destroy();
  }
}
