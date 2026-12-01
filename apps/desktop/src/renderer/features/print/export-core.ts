// What File > Export PDF and `cold-open export --pdf` share: the drawn pages for a script and its settings, the PDF's
// title and author, and which renderer the pages need. No DOM and no app state, so the main process can run it.
import { revisionState, type PageLayout, type Pagination, type ScreenplayDoc, type Script } from "@screenplay/engine";

import type { PrintRequest } from "../../../shared/channels/print.ts";
import { titleFields, titlePageLines, valuesOf } from "../title-page/titlepage.ts";
import type { PrintSettings } from "./options.ts";
import { drawPages, printDocument, type PageDrawing } from "./pages.ts";
import { pdfCharacters, unprintable, type PdfInfo, type Unprintable } from "./pdf.ts";

/**
 * The pages to print for a script with these settings, its locked pages (in `pagination`) and its revisions.
 * `revisedOnly` keeps only the revised pages and drops the title page.
 */
export function printDrawings(script: Script, doc: ScreenplayDoc, pagination: Pagination, settings: PrintSettings, revisedOnly = false): PageDrawing[] {
  const titlePage = settings.titlePage ? titlePageLines(script, pagination.layout.page) : null;
  return drawPages(script, pagination, {
    sceneNumbers: settings.sceneNumbers, header: settings.header, titlePage,
    revisions: { state: revisionState(doc), marks: settings.revisionMarks, colors: settings.revisionColors, revisedOnly },
  });
}

/** The PDF's title (the title page's first line, else the document name) and author. */
export function documentInfo(script: Script, name: string): PdfInfo {
  const values = valuesOf(titleFields(script));
  const title = values.Title?.split("\n")[0] || name;
  return { title, ...(values.Author ? { author: values.Author.replace(/\n/g, ", ") } : {}) };
}

export interface PdfFontNeeds {
  /** Characters the built-in Courier can't print. */
  missing: Unprintable[];
  /** Right-to-left lines, which pdf-lib can't lay out. */
  rtl: boolean;
}

/** Whether the pages can go through pdf-lib's Courier, or need the system-font renderer (print:pdf in the main process). */
export async function pdfFontNeeds(drawings: readonly PageDrawing[]): Promise<PdfFontNeeds> {
  return {
    missing: unprintable(drawings, await pdfCharacters()),
    rtl: drawings.some((drawing) => drawing.items.some((item) => item.rtl)),
  };
}

/** The pages as one HTML document for the system-font renderer, which prints it to PDF in a hidden window. */
export function systemPdfRequest(drawings: readonly PageDrawing[], page: PageLayout, title: string): PrintRequest {
  return { title, width: page.width, height: page.height, html: printDocument(drawings, page, title) };
}
