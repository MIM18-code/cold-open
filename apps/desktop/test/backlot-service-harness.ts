// Loads main/services/backlot.ts without Electron: the dialog and the Backlot client module come from the caller, so a
// test can pass fakes or the real client. Returns the registered IPC handlers by channel name.
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

export const testScript = { sessionId: "one", path: "/screenplays/Test.fdx", fileHash: "a".repeat(64), historyId: null };
export function projectGrant(project: string, projectId: string) {
  const key = createHash("sha256").update(testScript.path).digest("hex");
  return { ["grants.backlotScript." + key]: { project, projectId, title: "", historyId: null, fileHash: testScript.fileHash } };
}

let bundled: Promise<string> | undefined;
function bundle(): Promise<string> {
  bundled ??= build({ entryPoints: [fileURLToPath(new URL("../src/main/services/backlot.ts", import.meta.url))],
    bundle: true, write: false, platform: "node", format: "cjs", plugins: [{ name: "backlot-fixtures", setup(plugin) {
      plugin.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "fixture" }));
      plugin.onResolve({ filter: /backlot\/client\.ts$/ }, () => ({ path: "client", namespace: "fixture" }));
      plugin.onLoad({ filter: /^electron$/, namespace: "fixture" }, () => ({ contents: "export const dialog = globalThis.dialog;" }));
      plugin.onLoad({ filter: /^client$/, namespace: "fixture" }, () => ({ contents: "module.exports = globalThis.client;" }));
    } }],
  }).then(result => result.outputFiles[0]!.text);
  return bundled;
}

export async function backlotService(options: { client: Record<string, unknown>; dialog?: Record<string, unknown>; settings?: Record<string, unknown>; store?: Map<string, unknown> }) {
  const handlers = new Map<string, (...args: any[]) => any>();
  const module = { exports: {} as { register: (ctx: any) => void } };
  runInNewContext(await bundle(), { module, exports: module.exports, require: createRequire(import.meta.url), Date, TextDecoder, TextEncoder, Buffer, URL,
    dialog: options.dialog ?? {}, client: { singleProjectFolder: async () => undefined, runningProjects: async () => [], ...options.client } });
  const settings = options.store ?? new Map(Object.entries(options.settings ?? {}));
  module.exports.register({ paths: { userData: "/private-test-profile" }, handle: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn), settings, isAllowedPath: (path: string) => path.startsWith("/screenplays/"), windowOf: () => ({}) });
  return handlers;
}
