// The network between one writer and the relay, inside this process: the real RelayClient on one end, the real relay on
// the other, and between them two queues that move only when a test says so. Frames on one connection stay in order, as
// they do over TCP; what a dropped connection loses, and when each end hears of it, is up to the test.
import { EventEmitter } from "node:events";
import type { Relay } from "@screenplay/relay";

type Down = { open: true } | { data: Uint8Array } | { close: number; reason: string };
type Up = { connect: true } | { data: Uint8Array } | { close: number; reason: string };

/** The relay's end, with what the relay uses of a `ws` socket. */
class RelayEnd extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  readonly bufferedAmount = 0;
  private readonly link: Link;
  constructor(link: Link) { super(); this.link = link; }
  send(data: Uint8Array, done?: (error?: Error) => void): void {
    if (this.readyState === 1 && !this.link.broken) this.link.down.push({ data: data.slice() });
    done?.();
  }
  close(code = 1005, reason = ""): void {
    if (this.readyState !== 1) return;
    this.readyState = 2;
    this.link.down.push({ close: code, reason });
  }
  ping(): void { if (!this.link.broken) this.emit("pong"); }
  terminate(): void { this.link.break(); this.gone(); }
  gone(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close");
  }
}

/** One connection attempt, from `new WebSocket()` to its close event. */
class Link {
  readonly up: Up[] = [{ connect: true }];
  readonly down: Down[] = [];
  broken = false;
  relayEnd: RelayEnd | null = null;
  readonly client: ClientEnd;
  constructor(client: ClientEnd) { this.client = client; }
  /** The route is gone: nothing more arrives at either end, and neither end has heard of it yet. */
  break(): void { this.broken = true; this.up.length = 0; this.down.length = 0; }
}

/** The writer's end, with what RelayClient uses of a browser WebSocket. */
class ClientEnd {
  static readonly OPEN = 1;
  binaryType = "";
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  readonly link: Link = new Link(this);
  send(data: Uint8Array): void {
    if (this.readyState === 1 && !this.link.broken) this.link.up.push({ data: data.slice() });
  }
  close(code = 1005, reason = ""): void {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    // Without a route the closing handshake never comes back; the browser gives up on it in a moment.
    if (this.link.broken || !this.link.relayEnd) setTimeout(() => this.closed(1006, ""), 100);
    else this.link.up.push({ close: code, reason });
  }
  closed(code: number, reason: string): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

export type Direction = "up" | "down";

export class Wire {
  private readonly links: Link[] = [];
  private online = true;
  /** Ends of dropped connections that have not heard of it yet. */
  private unheard = 0;
  private readonly relay: () => Relay;
  private readonly room: string;
  private readonly key: string;
  /** Hand this to RelayClient. */
  readonly WebSocket: typeof WebSocket;

  constructor(relay: () => Relay, room: string, key: string) {
    this.relay = relay;
    this.room = room;
    this.key = key;
    const wire = this;
    this.WebSocket = class extends ClientEnd {
      constructor(_url: string) {
        super();
        wire.links.push(this.link);
        if (!wire.online) this.link.break();
      }
    } as unknown as typeof WebSocket;
  }

  get isOnline(): boolean { return this.online; }
  /** Frames on their way, and ends that still believe in a connection that is gone. */
  get waiting(): number { return this.unheard + this.onTheWay; }
  private get onTheWay(): number { return this.links.reduce((sum, { up, down }) => sum + up.length + down.length, 0); }

  /** Carry up to `count` frames of the oldest connection that has any. Returns how many arrived. */
  carry(direction: Direction, count = Infinity): number {
    let carried = 0;
    while (carried < count) {
      const link = this.links.find((link) => link[direction].length);
      if (!link) break;
      carried++;
      if (direction === "up") this.arriveAtRelay(link, link.up.shift()!);
      else this.arriveAtWriter(link, link.down.shift()!);
    }
    return carried;
  }

  private arriveAtRelay(link: Link, frame: Up): void {
    if ("connect" in frame) {
      if (link.client.readyState !== 0) return;
      link.relayEnd = new RelayEnd(link);
      link.down.push({ open: true });
      this.relay().accept(link.relayEnd as never, this.room, this.key);
    } else if ("data" in frame) link.relayEnd?.emit("message", frame.data);
    else {
      link.relayEnd?.gone();
      link.down.push({ close: frame.close, reason: frame.reason });
    }
  }

  private arriveAtWriter(link: Link, frame: Down): void {
    const { client } = link;
    if ("open" in frame) {
      if (client.readyState !== 0) return;
      client.readyState = 1;
      client.onopen?.();
    } else if ("data" in frame) {
      if (client.readyState === 1) client.onmessage?.({ data: frame.data.slice().buffer as ArrayBuffer });
    } else {
      client.closed(frame.close, frame.reason);
      link.relayEnd?.gone();
      this.links.splice(this.links.indexOf(link), 1);
    }
  }

  /**
   * The connection drops. `sent` frames of what the writer sent last still reach the relay; the rest is lost, with
   * everything on its way back. The writer's end hears of it after `writerHears` ms and the relay's after `relayHears`.
   */
  cut({ sent = 0, writerHears = 0, relayHears = 0 } = {}): void {
    this.online = false;
    for (const link of this.links.splice(0)) {
      for (const frame of link.up.splice(0, sent)) this.arriveAtRelay(link, frame);
      link.break();
      this.unheard += 2;
      setTimeout(() => { this.unheard--; link.client.closed(1006, ""); }, writerHears);
      setTimeout(() => { this.unheard--; link.relayEnd?.gone(); }, relayHears);
    }
  }

  restore(): void { this.online = true; }
}
