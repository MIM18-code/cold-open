// Co-writing and folder sync. Hosting starts the embedded relay (src/main/sync/host.ts) only when a writer chooses
// Share for Co-writing; folder sync keeps per-device update logs next to a saved document (src/main/sync/).
import type { WebContents } from "electron";

import { SYNC } from "../../shared/channels/sync.ts";
import type { ServiceContext } from "../context.ts";
import { registerFolderSync } from "../sync/folder-service.ts";
import { Host, fullUserName } from "../sync/host.ts";

export function register(ctx: ServiceContext): void {
  // Tests bind to loopback so macOS never asks to allow incoming connections.
  const host = new Host(process.env.SCREENPLAY_E2E ? "127.0.0.1" : "0.0.0.0");
  let userName: Promise<string> | null = null;
  const watched = new WeakSet<WebContents>();

  const stop = async (id: number) => {
    await Promise.all([host.stop(id), host.stop(`backlot:${id}`)]);
  };
  ctx.handle(SYNC.hostStart, (event, purpose?: unknown) => {
    const contents = event.sender;
    if (purpose === "backlot") {
      if (!host.isHosting(contents.id)) throw new Error("Start sharing the script before copying a Backlot invite.");
      return host.start(`backlot:${contents.id}`);
    }
    // One listener per window, however many times it shares and stops.
    if (!watched.has(contents)) {
      watched.add(contents);
      const ended = () => void stop(contents.id);
      contents.once("destroyed", ended);
      // The window reloads with its script read afresh, or another one. In the old room it would merge with the one there.
      contents.on("render-process-gone", ended);
    }
    return host.start(contents.id);
  });
  ctx.handle(SYNC.hostStop, (event, purpose?: unknown) =>
    purpose === "backlot" ? host.stop(`backlot:${event.sender.id}`) : stop(event.sender.id));
  ctx.handle(SYNC.userName, () => (userName ??= fullUserName()));

  // No quit task for the relay: quitting can still be cancelled at a "Save changes?" prompt, and each window stops
  // its own room when it is destroyed, which closes the relay after the last one.
  registerFolderSync(ctx);
}
