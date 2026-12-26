import { join } from "node:path";
import type { Socket } from "node:net";

/** The app and its command line agree even when the writer still uses an older settings folder. */
export function socketPath(profile: string) {
  return join(profile, "AI Apps", "live.sock");
}

export const MAX_BYTES = 192 * 1024;
/** Newline-delimited requests on a private local socket. Never collect an unbounded line. */
export function receive(socket: Socket, accept: (value: unknown) => void) {
  let held = "";
  socket.setEncoding("utf8");
  socket.on("data", (part: string) => {
    held += part;
    for (;;) {
      const end = held.indexOf("\n");
      if (end < 0) {
        if (Buffer.byteLength(held) > MAX_BYTES) socket.destroy();
        return;
      }
      const line = held.slice(0, end);
      held = held.slice(end + 1);
      if (Buffer.byteLength(line) > MAX_BYTES) { socket.destroy(); return; }
      try { accept(JSON.parse(line)); }
      catch { socket.destroy(); return; }
    }
  });
}
