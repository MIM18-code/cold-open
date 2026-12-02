// Serves the page from app://cold-open/ (see renderer-url.ts). The scheme is registered when this module loads,
// which has to happen before the app is ready; the handler is attached once it is.
import { net, protocol } from "electron";
import { realpath } from "node:fs/promises";
import { sep } from "node:path";
import { pathToFileURL } from "node:url";

import { rendererFile } from "./renderer-url.ts";

// standard and secure: relative URLs, workers, module scripts and a secure context work as they do on https.
protocol.registerSchemesAsPrivileged([{ scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true } }]);

/** Answer app:// requests with files from `root` (dist/renderer), and nothing outside it. */
export function serveRenderer(root: string): void {
  const realRoot = realpath(root).catch(() => root);
  protocol.handle("app", async (request) => {
    const file = rendererFile(root, request.url);
    if (!file) return new Response("Not found", { status: 404 });
    try {
      // The path check above is on the name; a symlink inside the folder could still point out of it.
      const [real, top] = await Promise.all([realpath(file), realRoot]);
      if (!real.startsWith(top + sep)) return new Response("Not found", { status: 404 });
      return await net.fetch(pathToFileURL(real).href);
    } catch {
      return new Response("Not found", { status: 404 });
    }
  });
}
