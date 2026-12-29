import { readPdfPages } from "./features/file/pdf-reader.ts";

declare const pdfImport: {
  read(): Promise<Uint8Array>;
  finish(result: unknown): void;
};

try {
  const data = await pdfImport.read();
  const pages = await readPdfPages(data, new AbortController().signal, () => {});
  pdfImport.finish({ pages });
} catch (error) {
  pdfImport.finish({ error: error instanceof Error ? error.message : "The PDF reader failed." });
}
