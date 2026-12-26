import { createConnection, createServer, type Socket } from "node:net";
import { dirname } from "node:path";
import { lstatSync, mkdirSync, unlinkSync } from "node:fs";
import type { Reply } from "../../shared/channels/ai-apps.ts";
import { parseRequest, type Request } from "./tools.ts";
import { MAX_BYTES, receive, socketPath } from "./wire.ts";

export interface Host {
  allow(): Promise<boolean>;
  call(request: Request): Promise<Reply>;
  connected(open: boolean): void;
}

/** Only a refused connection proves that a previous instance left its socket behind.
 * A successful probe exits before a request, so it never asks the writer for access. */
function abandoned(path: string): Promise<boolean> {
  return new Promise(resolve => {
    const probe = createConnection(path);
    const finish = (stale: boolean) => { probe.destroy(); resolve(stale); };
    probe.once("connect", () => finish(false));
    probe.once("error", error => finish((error as NodeJS.ErrnoException).code === "ECONNREFUSED"));
    probe.setTimeout(1500, () => finish(false));
  });
}

/** The desktop holds a single-instance lock on this profile. Listen only between Start and Stop in one window. */
export async function listen(profile: string, host: Host): Promise<() => Promise<void>> {
  const path = socketPath(profile), folder = dirname(path);
  if (Buffer.byteLength(path) >= 104) throw new Error("The settings folder path is too long for a local connection.");
  mkdirSync(folder, { mode: 0o700, recursive: true });
  const dir = lstatSync(folder);
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077) !== 0) {
    throw new Error("The AI Apps folder must be private to this Mac account.");
  }
  // A crash can leave the socket behind. Leave any ordinary file or link alone.
  const stale = lstatSync(path, { throwIfNoEntry: false });
  if (stale) {
    const busy = new Error("The local connection address is in use.");
    if (!stale.isSocket() || stale.uid !== dir.uid || !await abandoned(path)) throw busy;
    const current = lstatSync(path, { throwIfNoEntry: false });
    if (current && (!current.isSocket() || current.dev !== stale.dev || current.ino !== stale.ino)) throw busy;
    if (current) unlinkSync(path);
  }

  let peer: Socket | undefined;
  const server = createServer(socket => {
    socket.on("error", () => socket.destroy());
    if (peer) {
      socket.end(JSON.stringify({ error: "Another AI app is connected. Stop sharing in Cold Open before switching apps." }) + "\n", () => socket.destroy());
      return;
    }
    peer = socket;
    let approved = false, busy = false;
    socket.setTimeout(5000, () => socket.destroy());
    socket.on("close", () => {
      if (peer !== socket) return;
      peer = undefined;
      if (approved) host.connected(false);
    });
    async function respond(request: Request) {
      if (!approved) {
        const allowed = await host.allow();
        if (socket.destroyed) return;
        if (!allowed) { socket.destroy(); return; }
        approved = true;
        host.connected(true);
      }
      const reply = await host.call(request);
      if (socket.destroyed) return;
      const json = JSON.stringify(reply);
      socket.write((Buffer.byteLength(json) <= MAX_BYTES ? json :
        JSON.stringify({ error: "Too much text for one response. Ask for fewer lines." })) + "\n");
      busy = false;
    }
    receive(socket, value => {
      const request = parseRequest(value);
      if (!request || busy) { socket.destroy(); return; }
      socket.setTimeout(0);
      busy = true;
      void respond(request).catch(() => socket.destroy());
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => { server.off("error", reject); resolve(); });
  });
  return () => new Promise<void>(resolve => {
    peer?.destroy();
    peer = undefined;
    server.close(() => resolve());
  });
}
