// Random folder sync between two or three Macs, each with its own copy of the script and its sync folder, through a cloud
// that is late, delivers half a file, and puts an old one back. The main process's service and the windows' side are the
// real ones, on virtual time; so are the files. In every third run the Macs were set up from one another and share a
// device ID. Whatever happens, every window ends with the same script, and a word is gone only if someone deleted it.
//
//   COLLAB_SEED=12 COLLAB_STEPS=60 node --test test/collab/folder.test.ts
import { advance, begin, chance } from "./world.ts";

import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { plainText, ScreenplayDoc } from "@screenplay/engine";

import type { Handler, ServiceContext } from "../../src/main/context.ts";
import { parseLog } from "../../src/main/sync/folder-log.ts";
import { registerFolderSync } from "../../src/main/sync/folder-service.ts";
import { FolderSync } from "../../src/main/sync/folder-sync.ts";
import { decodeNative, encodeNative } from "../../src/renderer/core/fileformat.ts";
import { DocumentSession } from "../../src/renderer/core/session.ts";

const { COLLAB_SEED, COLLAB_SEEDS = "15", COLLAB_STEPS = "60" } = process.env;
const temp = realpathSync(mkdtempSync(join(tmpdir(), "screenplay-folders-")));
after(() => rmSync(temp, { recursive: true, force: true }));

const inWindow = new AsyncLocalStorage<Win>();
(globalThis as any).window = { desktop: {
  invoke: (channel: string, ...args: unknown[]) => inWindow.getStore()!.invoke(channel, args),
  on: (channel: string, listener: Handler) => void inWindow.getStore()!.listeners.set(channel, listener),
  spelling: { isMisspelled: () => false, suggestions: () => [], addToDictionary: () => undefined },
  platform: "darwin",
} };
const { FolderSyncClient } = await import(new URL("../../src/renderer/features/collab/folder.ts", import.meta.url).href);

// Every sync compacts its log after a few words. The clock brings the rescan, so file events, which come in real time, are not needed.
const syncs = new Set<any>();
const start = FolderSync.prototype.start;
FolderSync.prototype.start = function (this: any, state) {
  Object.assign(this.options, { watch: false, compactBytes: 700 });
  syncs.add(this);
  return start.call(this, state);
};

const lines = (doc: ScreenplayDoc) => doc.paragraphs().map((p) => `${p.type}:${plainText(p.runs)}`);
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
let busy = 0;
/** Wait for every message on its way and every file being read or written. */
async function idle(): Promise<void> {
  const work = () => [...syncs].flatMap((sync) => [sync.queue, sync.scanning]);
  for (let quiet = 0; quiet < 3; quiet++) {
    const before = work();
    await Promise.all(before);
    await turn();
    if (busy || work().some((task, i) => task !== before[i])) quiet = -1;
  }
}

class Win {
  readonly listeners = new Map<string, Handler>();
  readonly session: DocumentSession;
  client: any;
  private readonly mac: Mac;
  private readonly onClose: (() => void)[] = [];
  private closed = false;
  private incoming = Promise.resolve();
  private outgoing = Promise.resolve();
  private readonly sender = {
    isDestroyed: () => this.closed,
    once: (_event: string, listener: () => void) => void this.onClose.push(listener),
    send: (channel: string, ...args: unknown[]) => {
      const copy = structuredClone(args);
      this.receive(() => this.listeners.get(channel)?.(...copy as [never]));
    },
  };

  constructor(mac: Mac, clientId: number) {
    this.mac = mac;
    const { doc } = decodeNative(new Uint8Array(readFileSync(mac.path)));
    doc.ydoc.clientID = clientId;
    this.session = new DocumentSession(doc, { path: mac.path, format: "screenplay", name: "Pilot" });
    inWindow.run(this, () => {
      this.client = new FolderSyncClient({ session: this.session, toast: () => undefined }, () => undefined);
      this.client.watch(this.session);
    });
  }

  /** Messages go one at a time, in order, each way. */
  private receive(run: () => void): void {
    busy++;
    this.incoming = this.incoming.then(turn).then(() => {
      busy--;
      if (!this.closed) inWindow.run(this, run);
    });
  }

  invoke(channel: string, args: unknown[]): Promise<unknown> {
    const copy = structuredClone(args);
    busy++;
    return new Promise((resolve, reject) => {
      this.outgoing = this.outgoing.then(turn).then(() => {
        const reply = (run: () => void) => (this.receive(run), void busy--);
        (async () => this.mac.handlers.get(channel)!({ sender: this.sender } as never, ...copy))()
          .then((value) => reply(() => resolve(structuredClone(value))), (error) => reply(() => reject(error)));
      });
    });
  }

  close(): void {
    this.closed = true;
    for (const listener of this.onClose) listener();
  }
}

class Mac {
  readonly path: string;
  readonly folder: string;
  handlers = new Map<string, Handler>();
  wins: Win[] = [];
  /** What the cloud last took from or put on this Mac's disk. */
  readonly synced = new Map<string, Buffer>();
  private readonly settings: Record<string, unknown>;

  constructor(dir: string, script: Uint8Array, deviceId: string) {
    this.path = join(dir, "Pilot.screenplay");
    this.folder = `${this.path}-sync`;
    this.settings = { "sync.deviceId": deviceId };
    mkdirSync(this.folder, { recursive: true });
    writeFileSync(this.path, script);
    this.launch();
  }

  launch(): void {
    this.handlers = new Map();
    registerFolderSync({
      handle: (channel: string, handler: Handler) => void this.handlers.set(channel, handler),
      settings: { get: (key: string) => this.settings[key], set: (key: string, value: unknown) => void (this.settings[key] = value) },
      isAllowedPath: () => true, onQuit: () => undefined,
    } as unknown as ServiceContext);
  }

  logs(): string[] { return readdirSync(this.folder).filter((name) => name.endsWith(".ylog") && !name.startsWith(".")); }
  read(name: string): Buffer { return readFileSync(join(this.folder, name)); }
}

async function play(seed: number, steps: number): Promise<void> {
  begin(seed);
  const next = chance(seed), int = (n: number) => Math.floor(next() * n), pick = <T>(list: readonly T[]) => list[int(list.length)]!;
  const cloned = seed % 3 === 0;
  const script = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: ["INT. LAB - DAY", "One. ", "Two. "].map((text, i) => ({ id: `p${i}`, type: i ? "action" : "sceneHeading", runs: [{ text }] })) });
  const macs = Array.from({ length: 2 + int(2) }, (_, i) => new Mac(join(temp, `${seed}`, `mac-${i}`), encodeNative(script), cloned ? "device-same" : `device-${i}`));
  const open = (mac: Mac) => void mac.wins.push(new Win(mac, 1 + int(2 ** 31)));
  const wins = () => macs.flatMap((mac) => mac.wins);

  /** Every word typed, and whether it is still there. */
  const words = new Map<string, boolean>();
  const edit = () => {
    const win = pick(wins()), { doc } = win.session, k = next();
    const change = (run: () => void) => inWindow.run(win, () => win.session.edit(run));
    const p = pick(doc.paragraphs()), text = plainText(p.runs);
    // Between words, so that a word stays in one piece.
    const at = pick([0, ...[...text.matchAll(/ /g)].map((space) => space.index + 1)]);
    const word = text.slice(at).match(/^w\d+ /)?.[0];
    if (k < 0.1) change(() => doc.splitParagraph(p.id, at, "action"));
    else if (k < 0.25 && word) (change(() => doc.deleteText(p.id, at, word.length)), words.set(word, false));
    else {
      const typed = `w${words.size} `;
      change(() => doc.insertText(p.id, at, typed));
      words.set(typed, true);
    }
  };

  const cloud = new Map<string, Buffer>();
  let stamp = 1;
  const put = (mac: Mac, name: string, bytes: Buffer) => {
    writeFileSync(join(mac.folder, name), bytes);
    utimesSync(join(mac.folder, name), ++stamp, stamp);
    mac.synced.set(name, bytes);
  };
  const upload = (mac: Mac) => {
    for (const name of mac.logs()) {
      const bytes = mac.read(name);
      if (!mac.synced.get(name)?.equals(bytes)) (mac.synced.set(name, bytes), cloud.set(name, bytes));
    }
  };
  const download = (mac: Mac, whole = true) => {
    for (const [name, bytes] of cloud) if (!mac.synced.get(name)?.equals(bytes)) put(mac, name, whole ? bytes : bytes.subarray(0, int(bytes.length)));
  };
  const pass = async (ms: number) => (advance(ms), await idle());

  for (const mac of macs) open(mac);
  await idle();
  for (let step = 0; step < steps; step++) {
    const mac = pick(macs), k = next();
    if (k < 0.5) edit();
    else if (k < 0.6) await pass(int(6000));
    else if (k < 0.7) upload(mac);
    else if (k < 0.82) download(mac, cloned || next() < 0.6);
    else if (k < 0.86) writeFileSync(mac.path, encodeNative(pick(mac.wins).session.doc));
    else if (k < 0.92 && mac.wins.length < 2) {
      // The others go on typing while it opens.
      open(mac);
      for (let i = int(12); i > 0; i--) (edit(), await turn());
    } else if (k < 0.95 && mac.wins.length > 1) {
      await idle();
      mac.wins.splice(int(2), 1)[0]!.close();
    } else if (k < 0.98) {
      // Quit and opened again, usually without saving: the log has the rest. (Not with a shared ID: there the cloud may
      // have put the other Mac's log over this one's just before.)
      await idle();
      if (cloned) writeFileSync(mac.path, encodeNative(mac.wins[0]!.session.doc));
      for (const win of mac.wins.splice(0)) win.close();
      await idle();
      mac.launch();
      open(mac);
    } else {
      const own = pick(mac.logs()), old = mac.read(own);
      await pass(300);
      put(mac, own, old);
      await pass(5000);
    }
  }
  for (let round = 0; round < 4; round++) {
    await pass(5000);
    for (const mac of macs) upload(mac);
    for (const mac of macs) download(mac);
  }
  await pass(5000);

  const [first, ...rest] = wins();
  const wanted = lines(first!.session.doc), text = wanted.join("\n");
  for (const win of rest) assert.deepEqual(lines(win.session.doc), wanted);
  for (const [word, there] of words) assert.equal(text.split(word).length - 1, there ? 1 : 0, `${word}${there ? "is there once" : "is gone"}`);
  for (const { client } of wins()) assert.deepEqual([client.state.active, client.state.error], [true, null]);
  for (const mac of macs) {
    const late = new ScreenplayDoc();
    for (const name of mac.logs()) for (const record of parseLog(new Uint8Array(mac.read(name))).records) late.applyUpdate(record, "log");
    assert.deepEqual(lines(late), wanted, "a Mac that reads only the logs");
  }
  for (const win of wins()) win.close();
  await idle();
  syncs.clear();
}

test("random folder sync ends in one script with nothing lost", async () => {
  const from = Number(COLLAB_SEED ?? 0), count = COLLAB_SEED ? 1 : Number(COLLAB_SEEDS);
  for (let seed = from; seed < from + count; seed++) {
    await play(seed, Number(COLLAB_STEPS)).catch((error) => { throw new Error(`seed ${seed}: ${error.message}`, { cause: error }); });
  }
});

test("folder sync passes on a change that has to wait, and says so when the rest does not come", async () => {
  begin(1);
  const script = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [{ id: "p1", type: "action", runs: [{ text: "One." }] }] });
  const updates: Uint8Array[] = [];
  const mac = new Mac(join(temp, "missing"), encodeNative(script), "device-0"), win = new Win(mac, 5);
  mac.wins.push(win);
  await idle();
  script.ydoc.on("update", (update: Uint8Array) => updates.push(update));
  script.insertText("p1", 4, " Two.");
  script.insertText("p1", 9, " Three.");
  const [first, second] = updates as [Uint8Array, Uint8Array], arrive = (update: Uint8Array) => inWindow.run(win, () => win.session.doc.applyUpdate(update, "co-writer"));
  const logged = () => {
    const late = new ScreenplayDoc();
    for (const name of mac.logs()) for (const record of parseLog(new Uint8Array(mac.read(name))).records) late.applyUpdate(record, "log");
    return late;
  };
  arrive(second);
  await idle();
  advance(30_000);
  await idle();
  assert.equal(win.client.state.error, null, "it can still be on its way");
  assert.equal(logged().isWaiting, true, "the log has what waits");
  advance(31_000);
  await idle();
  assert.match(win.client.state.error, /haven’t arrived, so this script is incomplete/);
  arrive(first);
  await idle();
  advance(1000);
  await idle();
  assert.equal(win.client.state.error, null);
  assert.deepEqual([lines(win.session.doc), lines(logged())], [["action:One. Two. Three."], ["action:One. Two. Three."]]);
  win.close();
  await idle();
  syncs.clear();
});
