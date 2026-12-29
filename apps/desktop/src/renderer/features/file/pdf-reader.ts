// Only load PDF.js when a writer asks to import a PDF. Give each import its own local worker so cancel
// can stop even a busy parser. Nothing in the PDF is rendered, evaluated or fetched over the network.
import { inspectPdf, type PdfPage } from "@screenplay/engine";
import { getDocument, PDFWorker } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

import { MAX_READ_ONLY_OPEN_BYTES } from "../../../shared/api.ts";

export async function readPdf(data: Uint8Array, signal: AbortSignal, progress: (status: string) => void) {
  return inspectPdf(await readPdfPages(data, signal, progress));
}

/** Share the same text and position extraction with the sandboxed command-line importer. */
export async function readPdfPages(data: Uint8Array, signal: AbortSignal, progress: (status: string) => void) {
  signal.throwIfAborted();
  if (data.byteLength > MAX_READ_ONLY_OPEN_BYTES) throw new Error("Choose a PDF under 50 MB.");
  const port = new Worker(workerUrl, { type: "module" });
  const worker = PDFWorker.create({ port });
  const task = getDocument({ data: data.slice(), worker, useWorkerFetch: false, useSystemFonts: true, disableFontFace: true });
  let onAbort: (() => void) | undefined;
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    port.onerror = () => reject(new Error("The PDF reader failed to start. Try opening the PDF again."));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const doc = await Promise.race([task.promise, stopped]);
    if (doc.numPages > 1000) throw new Error("Split this PDF into sections of 1,000 pages or fewer.");
    const pages: PdfPage[] = [];
    let characters = 0;
    for (let n = 1; n <= doc.numPages; n++) {
      progress("Reading page " + n + " of " + doc.numPages + "…");
      const page = await Promise.race([doc.getPage(n), stopped]);
      const viewport = page.getViewport({ scale: 1 });
      const content = await Promise.race([page.getTextContent(), stopped]);
      const items: PdfPage["items"] = [];
      for (const item of content.items) {
        if (!("str" in item) || !item.str.trim()) continue;
        characters += item.str.length;
        if (characters > 2_000_000) throw new Error("This PDF has too much text to import at once. Split it into shorter sections.");
        const [x, y] = viewport.convertToViewportPoint(item.transform[4], item.transform[5]);
        items.push({ x: x!, y: y!, width: item.width, height: item.height, text: item.str });
      }
      pages.push({ width: viewport.width, height: viewport.height, items });
      page.cleanup();
    }
    return pages;
  } catch (error) {
    if (error instanceof Error) {
      if (error.name === "PasswordException") throw new Error("This PDF needs a password. Open an unlocked copy to import it.");
      if (error.name === "InvalidPDFException") throw new Error("This PDF is empty or damaged. Try exporting a new copy.");
    }
    throw error;
  } finally {
    if (!signal.aborted) await Promise.race([task.destroy(), stopped]).catch(() => {});
    if (onAbort) signal.removeEventListener("abort", onAbort);
    port.onerror = null;
    worker.destroy();
    port.terminate();
  }
}
