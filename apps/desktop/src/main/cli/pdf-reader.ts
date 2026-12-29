// Run the existing PDF.js worker in a throwaway renderer, with no desktop API or network access.
import type { PdfPage } from "@screenplay/engine";
import { app, BrowserWindow, session } from "electron";
import { join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod/v4";

const textItem = z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number(), text: z.string() });
const pages = z.array(z.object({
  width: z.number().positive(), height: z.number().positive(), items: z.array(textItem),
})).min(1).max(1000);

export async function readPages(data: Uint8Array): Promise<PdfPage[]> {
  await app.whenReady();
  const root = join(import.meta.dirname, "../renderer");
  const page = join(root, "import-pdf.html");
  const isolated = session.fromPartition("import-pdf", { cache: false });
  isolated.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  isolated.setPermissionCheckHandler(() => false);
  isolated.webRequest.onBeforeRequest(({ url }, answer) => {
    let allow = false;
    try {
      const path = fileURLToPath(url);
      allow = path === page || path.startsWith(join(root, "assets") + sep);
    } catch { /* Not a local asset. */ }
    answer({ cancel: !allow });
  });
  const window = new BrowserWindow({
    show: false,
    webPreferences: {
      session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false,
      preload: join(import.meta.dirname, "../preload/import-pdf.cjs"),
    },
  });
  const contents = window.webContents;
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", e => e.preventDefault());
  const trusted = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) =>
    event.senderFrame === contents.mainFrame && event.senderFrame.url === pathToFileURL(page).href;
  let timeout: NodeJS.Timeout | undefined;
  try {
    const result = await new Promise<unknown>((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error("The PDF reader timed out. Try fewer pages.")), 120_000);
      contents.ipc.handleOnce("pdf:input", event => {
        if (!trusted(event)) throw new Error("Unexpected PDF reader.");
        return data;
      });
      contents.ipc.once("pdf:result", (event, value: unknown) => {
        if (trusted(event)) resolve(value);
        else reject(new Error("Unexpected PDF reader."));
      });
      contents.once("render-process-gone", () => reject(new Error("The PDF reader stopped unexpectedly.")));
      contents.once("preload-error", () => reject(new Error("The PDF reader failed to start.")));
      void window.loadFile(page).catch(reject);
    });
    const parsed = z.union([z.object({ error: z.string() }), z.object({ pages })]).safeParse(result);
    if (!parsed.success) throw new Error("The PDF reader returned invalid page data.");
    if ("error" in parsed.data) throw new Error(parsed.data.error);
    return parsed.data.pages;
  } finally {
    clearTimeout(timeout);
    if (!window.isDestroyed()) window.destroy();
  }
}
