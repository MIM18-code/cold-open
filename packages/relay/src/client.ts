// A client for the relay: keeps a Y.Doc and an awareness instance in step with a room over a WebSocket. Remote
// changes are applied with the client itself as the transaction origin, so an UndoManager that tracks only local
// origins never undoes another writer's typing. Runs in the browser, Electron's renderer and Node 22 (global WebSocket).
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as authProtocol from "y-protocols/auth";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";

import {
  CLOSE_BAD_MESSAGE, CLOSE_DENIED, CLOSE_FULL, CLOSE_NOT_OPEN, CLOSE_NO_ROOM, CLOSE_TOO_LARGE, MESSAGE_AUTH, MESSAGE_AWARENESS, MESSAGE_QUERY_AWARENESS, MESSAGE_SYNC, roomUrl,
} from "./protocol.ts";

/**
 * connecting: opening the socket. connected: open and in sync. reconnecting: lost, retrying with backoff.
 * denied: the relay refused the key or the script is too large for it. ended: the room is gone (the host stopped sharing). stopped: we left.
 */
export type ConnectionStatus = "connecting" | "connected" | "reconnecting" | "denied" | "ended" | "stopped";

export interface RelayClientOptions {
  relay: string;
  room: string;
  key: string;
  doc: Y.Doc;
  awareness?: awarenessProtocol.Awareness;
  /** Do not send document changes (a read-only key; the relay would drop them anyway). */
  readOnly?: boolean;
  /** A WebSocket constructor, for runtimes without a global one. */
  WebSocket?: typeof WebSocket;
  /** Longest wait between reconnection attempts, in milliseconds. */
  maxBackoff?: number;
  /** Give up on a connection attempt that has not opened and heard from the relay after this long, in milliseconds. */
  connectTimeout?: number;
  /**
   * Give up on a connection whose relay has spoken but not delivered the script after this long, in milliseconds.
   * The script arrives as one message, so this has to cover a large script on a slow link. Default 5 minutes.
   */
  syncTimeout?: number;
  /** Stop rather than take a single message from the relay larger than this, in bytes. Default 64 MiB. */
  maxFrameBytes?: number;
  /**
   * Stop once what the relay sends takes the document past this many bytes, encoded. Default 256 MiB. The document is
   * measured after the fact, once per sixteenth of the limit received, so it can end up past the limit by that much
   * plus one message before the client stops; what the relay already sent stays in the document.
   */
  maxDocBytes?: number;
}

interface AwarenessChange {
  added: number[];
  updated: number[];
  removed: number[];
}

/**
 * Whether the update in a sync message, read from just after its message type, is one Yjs can decode. Only called
 * after a failure, so the normal path does not decode the script twice.
 */
function readableUpdate(decoder: decoding.Decoder): boolean {
  try {
    decoding.readVarUint(decoder);
    Y.decodeUpdate(decoding.readVarUint8Array(decoder));
    return true;
  } catch {
    return false;
  }
}

/** An unreadable frame within this long of a sync means the sync did not really succeed, in milliseconds. */
const UNREADABLE_GRACE = 30_000;

/** A frame from the relay that this client cannot decode, as opposed to an error thrown by an app's listener. */
class UnreadableFrame extends Error {}

/** Run a step that only decodes, and mark anything it throws as an unreadable frame. */
function decode<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    throw new UnreadableFrame("unreadable frame", { cause: error });
  }
}

/** Decode an awareness update without applying it, so an error from applying it can only come from a listener. */
function checkAwarenessUpdate(update: Uint8Array): void {
  const decoder = decoding.createDecoder(update);
  const count = decoding.readVarUint(decoder);
  for (let i = 0; i < count; i++) {
    decoding.readVarUint(decoder);
    decoding.readVarUint(decoder);
    JSON.parse(decoding.readVarString(decoder));
  }
}

/** An app listener threw. Report it and carry on: rethrowing would end a Node host, and closing would only repeat it. */
function reportListenerError(error: unknown): void {
  console.error("RelayClient: a listener threw", error);
}

export class RelayClient {
  readonly doc: Y.Doc;
  readonly awareness: awarenessProtocol.Awareness;
  readonly readOnly: boolean;
  status: ConnectionStatus = "connecting";
  /** The relay's copy of the document has reached us at least once since the last connect. */
  synced = false;
  /** Why the relay refused or ended the session, when it said. */
  reason = "";
  private readonly url: string;
  private readonly Socket: typeof WebSocket;
  private readonly maxBackoff: number;
  private readonly connectTimeout: number;
  private readonly syncTimeout: number;
  private readonly maxFrameBytes: number;
  private readonly maxDocBytes: number;
  /** Bytes of document changes taken from the relay since the document was last measured. */
  private received = 0;
  private readonly ownsAwareness: boolean;
  private socket: WebSocket | null = null;
  private attempts = 0;
  /** When the current connection synced, and how many failed attempts preceded it. */
  private syncedAt = 0;
  private attemptsBeforeSync = 0;
  private destroyed = false;
  /** The relay sent a permission-denied message; the close that follows must not reconnect. */
  private refused = false;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private openTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly statusListeners = new Set<(status: ConnectionStatus) => void>();
  private readonly syncListeners = new Set<() => void>();

  constructor(options: RelayClientOptions) {
    this.doc = options.doc;
    this.ownsAwareness = !options.awareness;
    this.awareness = options.awareness ?? new awarenessProtocol.Awareness(options.doc);
    this.readOnly = !!options.readOnly;
    this.url = roomUrl(options.relay, options.room, options.key);
    const Socket = options.WebSocket ?? globalThis.WebSocket;
    if (!Socket) throw new Error("This runtime has no WebSocket.");
    this.Socket = Socket;
    this.maxBackoff = options.maxBackoff ?? 30_000;
    this.connectTimeout = options.connectTimeout ?? 10_000;
    this.syncTimeout = options.syncTimeout ?? 300_000;
    // Above the relay's own 32 MiB message limit, so a script any relay accepts still loads.
    this.maxFrameBytes = options.maxFrameBytes ?? 64 * 1024 * 1024;
    this.maxDocBytes = options.maxDocBytes ?? 256 * 1024 * 1024;
    this.doc.on("update", this.onDocUpdate);
    this.awareness.on("update", this.onAwarenessUpdate);
    this.connect();
  }

  onStatus(listener: (status: ConnectionStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  onSynced(listener: () => void): () => void {
    this.syncListeners.add(listener);
    return () => this.syncListeners.delete(listener);
  }

  /** Resolves once the relay's state has arrived, or rejects if the relay refuses us. */
  whenSynced(): Promise<void> {
    if (this.synced) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const offSync = this.onSynced(() => (offSync(), offStatus(), resolve()));
      const offStatus = this.onStatus((status) => {
        if (status === "denied" || status === "ended" || status === "stopped") {
          offSync();
          offStatus();
          reject(new Error(this.reason || `Connection ${status}.`));
        }
      });
    });
  }

  /** Leave: tell the others we are gone, close the socket and stop reconnecting. */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    clearTimeout(this.retryTimer);
    clearTimeout(this.openTimer);
    // Sends our removal while the socket is still open, so other cursors vanish at once.
    awarenessProtocol.removeAwarenessStates(this.awareness, [this.doc.clientID], "local");
    this.doc.off("update", this.onDocUpdate);
    this.awareness.off("update", this.onAwarenessUpdate);
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      socket.close(1000, "left");
    }
    if (this.ownsAwareness) this.awareness.destroy();
    this.setStatus("stopped");
  }

  private connect(): void {
    if (this.destroyed) return;
    const socket = new this.Socket(this.url);
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    this.synced = false;
    this.openTimer = setTimeout(() => socket.close(), this.connectTimeout);
    let heard = false;
    socket.onopen = () => {
      if (this.destroyed || this.socket !== socket) return;
      // The relay must speak within the same allowance: a relay that upgrades and then says nothing is retried. It sends
      // its sync step 1 as soon as we join. From that first message the longer sync allowance runs instead, because
      // step 2 is the whole script in one frame and shows no progress while it arrives.
      clearTimeout(this.openTimer);
      this.openTimer = setTimeout(() => socket.close(), this.connectTimeout);
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, MESSAGE_SYNC);
      syncProtocol.writeSyncStep1(encoder, this.doc);
      this.send(encoding.toUint8Array(encoder));
      if (this.awareness.getLocalState() !== null) this.sendAwareness([this.doc.clientID]);
    };
    socket.onmessage = (event) => {
      if (this.destroyed || this.socket !== socket) return;
      if (!heard) {
        heard = true;
        clearTimeout(this.openTimer);
        this.openTimer = setTimeout(() => socket.close(), this.syncTimeout);
      }
      const data: unknown = event.data;
      // A text frame arrives as a string whatever binaryType says, and a string of digits handed to Uint8Array would
      // allocate that many bytes. The relay only ever sends binary.
      if (typeof data === "string" || typeof (data as ArrayBuffer | null)?.byteLength !== "number") {
        this.dropUnreadable(socket);
        return;
      }
      if ((data as ArrayBuffer).byteLength > this.maxFrameBytes) {
        this.stop("the relay sent a message too large for this app");
        return;
      }
      try {
        this.onMessage(new Uint8Array(data as ArrayBuffer));
      } catch (error) {
        // A frame we cannot decode means the relay is out of step with us. Throwing here would end a Node host, so
        // drop the connection instead; the reconnect syncs afresh. Anything else came from an app's listener.
        if (error instanceof UnreadableFrame) this.dropUnreadable(socket);
        else reportListenerError(error);
      }
    };
    socket.onerror = () => undefined;
    socket.onclose = (event) => {
      if (!this.destroyed && this.socket === socket) this.onClose(event.code, event.reason);
    };
    this.setStatus(this.attempts ? "reconnecting" : "connecting");
  }

  private onClose(code: number, reason: string): void {
    clearTimeout(this.openTimer);
    this.socket = null;
    this.synced = false;
    // Everyone else's presence is stale once we lose the relay.
    const others = [...this.awareness.getStates().keys()].filter((id) => id !== this.doc.clientID);
    if (others.length) awarenessProtocol.removeAwarenessStates(this.awareness, others, this);
    if (this.destroyed) return;
    if (code === CLOSE_NO_ROOM) {
      this.reason = reason || "The session has ended.";
      this.setStatus("ended");
      return;
    }
    if (code === CLOSE_NOT_OPEN) {
      // A reader of a self-hosted room that no writer has opened since the relay started: wait for one.
      this.refused = false;
      this.reason = reason || "Waiting for a writer to open the session.";
    } else if (code === CLOSE_FULL) {
      // Space opens when another room or writer leaves.
      this.refused = false;
      this.reason = reason || "the relay is full";
    } else if (code === CLOSE_TOO_LARGE || code === 1009) {
      // Reconnecting would resend the same oversized script. 1009 is the WebSocket code for a message past the
      // relay's message limit, which the relay's socket library sends before the document limit is checked.
      this.reason = reason || "the script is too large for this relay";
      this.setStatus("denied");
      return;
    } else if (this.refused || code === CLOSE_DENIED || code === CLOSE_BAD_MESSAGE) {
      // The relay's refusal message, when it sent one for this connection, says why. A reason left by an earlier
      // close must not stand in for this one.
      this.reason = (this.refused ? this.reason : "") || reason || "The relay refused the key.";
      this.setStatus("denied");
      return;
    }
    this.attempts++;
    // A reader waiting for a writer keeps checking every few seconds, so it joins soon after the writer opens.
    const ceiling = code === CLOSE_NOT_OPEN ? Math.min(this.maxBackoff, 5000) : this.maxBackoff;
    const delay = Math.min(ceiling, 500 * 2 ** Math.min(this.attempts - 1, 10)) * (0.75 + Math.random() * 0.5);
    this.setStatus("reconnecting");
    if (!this.destroyed) this.retryTimer = setTimeout(() => this.connect(), delay);
  }

  private onMessage(data: Uint8Array): void {
    const decoder = decoding.createDecoder(data);
    const type = decode(() => decoding.readVarUint(decoder));
    if (type === MESSAGE_SYNC) {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, MESSAGE_SYNC);
      // The sync reader catches a failed update itself, so it reports the failure here rather than throwing. It reports
      // an app's doc observer that throws during the update the same way, after the update has been applied.
      const payload = decoding.clone(decoder);
      let failed = false;
      // Doc observers run inside the reader's own catch, so whatever escapes it is a decoding error.
      const step = decode(() => syncProtocol.readSyncMessage(decoder, encoder, this.doc, this, () => (failed = true)));
      if (failed && !readableUpdate(payload)) {
        if (step === syncProtocol.messageYjsSyncStep2) {
          // Marking this synced would present an empty or partial script as the relay's copy.
          this.stop("the relay sent a document this app could not read");
          return;
        }
        // Yjs can keep part of an update before failing on it, so it counts toward the limit like any other.
        if (this.overLimit(data.length)) return;
        // A change we could not read is a change we are now missing; reconnecting syncs it afresh.
        throw new UnreadableFrame("unreadable update");
      }
      if (this.overLimit(data.length)) return;
      // Our reply to the relay's step 1 carries our state; a read-only client keeps it to itself.
      if (encoding.length(encoder) > 1 && !this.readOnly) this.send(encoding.toUint8Array(encoder));
      if (step === syncProtocol.messageYjsSyncStep2 && !this.synced) {
        // Only a synced connection counts as a success; one the relay closes straight after opening keeps backing off.
        clearTimeout(this.openTimer);
        this.attemptsBeforeSync = this.attempts;
        this.attempts = 0;
        this.syncedAt = Date.now();
        this.synced = true;
        this.setStatus("connected");
        for (const listener of [...this.syncListeners]) {
          try {
            listener();
          } catch (error) {
            reportListenerError(error);
          }
        }
      }
    } else if (type === MESSAGE_AWARENESS) {
      const update = decode(() => {
        const update = decoding.readVarUint8Array(decoder);
        checkAwarenessUpdate(update);
        return update;
      });
      // Applying runs the app's awareness listeners; an error from one reaches onmessage as a listener error.
      awarenessProtocol.applyAwarenessUpdate(this.awareness, update, this);
    } else if (type === MESSAGE_AUTH) {
      decode(() => authProtocol.readAuthMessage(decoder, this.doc, (_doc, reason) => {
        this.reason = reason;
        this.refused = true;
      }));
    } else if (type === MESSAGE_QUERY_AWARENESS) {
      this.sendAwareness([...this.awareness.getStates().keys()]);
    }
  }

  /**
   * Count bytes of document changes taken from the relay, and stop if the document is now past its limit. Measuring is
   * O(document), so it runs once per sixteenth of the limit received, as the relay does. The count carries across
   * reconnections.
   */
  private overLimit(bytes: number): boolean {
    this.received += bytes;
    if (this.received < this.maxDocBytes / 16) return false;
    this.received = 0;
    if (Y.encodeStateAsUpdate(this.doc).length <= this.maxDocBytes) return false;
    this.stop("the script is too large for this app");
    return true;
  }

  /**
   * Drop a connection whose relay sent a frame we cannot decode. When that comes soon after the sync, the sync does
   * not count as a success, so a relay that sends the same bad frame every time backs off instead of being retried
   * every half second with a full download each time.
   */
  private dropUnreadable(socket: WebSocket): void {
    if (this.synced && Date.now() - this.syncedAt < UNREADABLE_GRACE) this.attempts = this.attemptsBeforeSync;
    // A real socket closes asynchronously; nothing more from this one is read while it does.
    socket.onmessage = null;
    socket.close();
  }

  /**
   * Stop for good, at once. A real socket closes asynchronously and the relay chooses the close code, so waiting for
   * the close would let it send more in the meantime, or turn the refusal into a reconnect with a 4425 or 4429.
   */
  private stop(reason: string): void {
    this.reason = reason;
    this.refused = true;
    clearTimeout(this.openTimer);
    const socket = this.socket;
    this.socket = null;
    this.synced = false;
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.close();
    }
    const others = [...this.awareness.getStates().keys()].filter((id) => id !== this.doc.clientID);
    try {
      if (others.length) awarenessProtocol.removeAwarenessStates(this.awareness, others, this);
    } catch (error) {
      // An app's awareness listener threw; the refusal still has to be published.
      reportListenerError(error);
    }
    this.setStatus("denied");
  }

  private readonly onDocUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin === this || this.readOnly) return;
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_SYNC);
    syncProtocol.writeUpdate(encoder, update);
    this.send(encoding.toUint8Array(encoder));
  };

  // Only our own presence goes out; the relay already has everyone else's.
  private readonly onAwarenessUpdate = ({ added, updated, removed }: AwarenessChange, origin: unknown) => {
    if (origin !== "local") return;
    const changed = [...added, ...updated, ...removed].filter((id) => id === this.doc.clientID);
    if (changed.length) this.sendAwareness(changed);
  };

  private sendAwareness(clients: number[]): void {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
    encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(this.awareness, clients));
    this.send(encoding.toUint8Array(encoder));
  }

  private send(message: Uint8Array): void {
    if (this.socket?.readyState === this.Socket.OPEN) this.socket.send(message);
  }

  private setStatus(status: ConnectionStatus): void {
    if (this.status === status) return;
    this.status = status;
    for (const listener of [...this.statusListeners]) {
      try {
        listener(status);
      } catch (error) {
        reportListenerError(error);
      }
    }
  }
}
