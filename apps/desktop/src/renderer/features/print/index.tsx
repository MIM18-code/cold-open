// PDF export, printing, the print preview, the Printing settings, page breaks in the editor and the page count
// in the status bar. Pagination comes from the engine (Final Draft's rules); see options.ts and pages.ts.
import { assertUniqueSceneNumbers, type Pagination, type Script } from "@screenplay/engine";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";

import { CHANNELS } from "../../../shared/api.ts";
import { PRINT_CHANNELS, type PrintRequest, type PrintResult } from "../../../shared/channels/print.ts";
import { app, type App, type Feature, type ModalProps } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useApp, useEditor, useScript, useSetting } from "../../core/hooks.ts";
import { desktop, isDesktop, messageBox } from "../../core/platform.ts";
import { assertOpened, chooseDestination } from "../../core/save-sheet.ts";
import { holdExportedVersion } from "../history/exported.ts";
import { CHECK_FORMAT, confirmFormat, printedParagraphs } from "../proofread/format-check.ts";
import { resolveSceneNumbersForDelivery } from "../revisions/settle.ts";
import { documentInfo as infoOf, pdfFontNeeds, printDrawings, systemPdfRequest } from "./export-core.ts";
import { currentPagination, startLivePagination, usePagination } from "./live.ts";
import { SETTINGS, readPrintSettings } from "./options.ts";
import { pageAt, pageSvg, printDocument, type PageDrawing } from "./pages.ts";
import { buildPdf, describeUnprintable, pdfCharacters, unprintable } from "./pdf.ts";
import { reportPrint } from "./result.ts";
import "./print.css";

/**
 * Everything needed to print the open script with the current settings, its locked pages and its revisions.
 * `revisedOnly` belongs to one preview or export, never to the saved settings, so it can't linger.
 */
function printable(target: App, script: Script, revisedOnly = false) {
  const pagination = currentPagination(target, script);
  const drawings = printDrawings(script, target.session.doc, pagination, readPrintSettings(target.settings), revisedOnly);
  const included = revisedOnly ? printedParagraphs(pagination, new Set(drawings.map(d => d.key))) : undefined;
  return { pagination, drawings, page: pagination.layout.page, included };
}

function documentInfo(target: App, script: Script) {
  return infoOf(script, target.session.name);
}

/**
 * The PDF's built-in Courier has only Western European characters (WinAnsi); anything else would come out as "?".
 * Say which characters and where, and let the writer choose. Resolves true to go ahead.
 */
async function confirmUnprintable(drawings: readonly PageDrawing[]): Promise<boolean> {
  const missing = unprintable(drawings, await pdfCharacters());
  if (!missing.length) return true;
  const choice = await messageBox({
    type: "warning",
    message: `The PDF can't show ${missing.length === 1 ? "1 character" : `${missing.length} characters`} in this script.`,
    detail: `${describeUnprintable(missing)} would print as "?". The PDF uses the built-in Courier font, which has no other alphabets yet. `
      + "To keep them, use Print… and choose Save as PDF.",
    buttons: ["Export Anyway", "Cancel"],
    defaultId: 1,
    cancelId: 1,
  });
  return choice === 0;
}

/** Resolves true once the file is written; false when the writer cancels a prompt. */
async function exportPdf(target: App, revisedOnly = false): Promise<boolean> {
  target.flushPending();
  const session = target.session;
  assertOpened(session);
  resolveSceneNumbersForDelivery(session);
  const script = session.script();
  assertUniqueSceneNumbers(script);
  const { drawings, page, included } = printable(target, script, revisedOnly);
  if (!drawings.length) throw new Error("No page has revisions to print.");
  if (!await confirmFormat(target, script, "export", included)) return false;
  const info = documentInfo(target, script), keep = holdExportedVersion(session);
  // pdf-lib draws left to right only, so right-to-left lines always go through system rendering.
  const { missing: missingGlyphs, rtl: rtlLines } = await pdfFontNeeds(drawings);
  const systemPdf = isDesktop && (missingGlyphs.length > 0 || rtlLines);
  if (systemPdf && missingGlyphs.length) {
    const choice = await messageBox({ type: "info", message: "Use your Mac's fonts for this PDF?", detail: `${describeUnprintable(missingGlyphs)} aren't in Courier. Cold Open can use your Mac's fonts instead. Page breaks stay the same, but check how those characters look in the saved PDF.`, buttons: ["Use Mac Fonts", "Cancel"], defaultId: 0, cancelId: 1 });
    if (choice !== 0) return false;
  } else if (!(await confirmUnprintable(drawings))) return false;
  const path = await chooseDestination(session, {
    title: "Export PDF", defaultPath: `${session.name}.pdf`, filters: [{ name: "PDF", extensions: ["pdf"] }],
  }, "export", target);
  if (!path) return false;
  const bytes = systemPdf
    ? await desktop.invoke<Uint8Array>("print:pdf", systemPdfRequest(drawings, page, info.title))
    : await buildPdf(drawings, page, info);
  await desktop.invoke(CHANNELS.writeFile, path, bytes);
  target.toast(`Exported ${path.split("/").pop()}${revisedOnly ? " (revised pages only)" : ""}`, "success");
  await keep?.(path);
  return true;
}

async function sendToPrinter(target: App, script: Script, { drawings, page, included }: ReturnType<typeof printable>): Promise<void> {
  if (!drawings.length) throw new Error("No page has revisions to print.");
  // The pages were laid out before this click; renumbering now would print numbers they do not carry.
  if (resolveSceneNumbersForDelivery(target.session)) throw new Error("Scene numbers changed. Check the preview, then print again.");
  assertUniqueSceneNumbers(target.session.script());
  if (!await confirmFormat(target, script, "print", included)) return;
  const title = documentInfo(target, script).title;
  const html = printDocument(drawings, page, title);
  if (!isDesktop) {
    // In a browser, print the same pages from a hidden frame.
    const frame = document.createElement("iframe");
    frame.style.cssText = "position: fixed; width: 0; height: 0; border: 0";
    frame.srcdoc = html;
    frame.onload = () => {
      frame.contentWindow?.print();
      setTimeout(() => frame.remove(), 1000);
    };
    document.body.append(frame);
    return;
  }
  const request: PrintRequest = { html, width: page.width, height: page.height, title };
  const result = await desktop.invoke<PrintResult>(PRINT_CHANNELS.print, request);
  if (result.testBytes !== undefined) target.toast(`Rendered ${drawings.length} pages for printing.`, "info");
  else reportPrint(result);
}

// ----- Print preview ---------------------------------------------------------------------------------------

function PreviewModal({ close }: ModalProps) {
  const script = useScript(0);
  const settings = useSettingsRecord();
  const session = useApp((a) => a.session);
  // Only for this preview and what it prints or saves; every new preview and File > Export PDF start with all pages.
  const [revisedOnly, setRevisedOnly] = useState(false);
  const preview = useMemo(() => printable(app, script, revisedOnly), [script, settings, session, revisedOnly]);
  const { drawings, page, pagination } = preview;
  const [busy, setBusy] = useState(false);
  const pages = revisedOnly ? drawings.length : pagination.pages.length;
  const run = async (task: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await task();
    } catch (error) {
      app.toast(errorMessage(error), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="print-preview">
      <div className="print-toolbar">
        <span className="print-count">
          {revisedOnly && !pages ? "No revised pages" : `${pages} ${revisedOnly ? "revised " : ""}${pages === 1 ? "page" : "pages"}`}
          {drawings[0]?.key === "title" ? " and a title page" : ""}
        </span>
        <span className="print-spacer" />
        <label className="check">
          <input type="checkbox" checked={revisedOnly} onChange={(event) => setRevisedOnly(event.target.checked)} />
          <span>Revised pages only</span>
        </label>
        <button className="button" disabled={busy || !drawings.length} onClick={() => void run(async () => { if (await exportPdf(app, revisedOnly)) close(); })}>Export PDF…</button>
        <button className="button primary" autoFocus disabled={busy || !drawings.length} onClick={() => void run(() => sendToPrinter(app, script, preview))}>Print…</button>
      </div>
      <div className="print-pages">
        {drawings.length ? drawings.map((drawing) => (
          <div key={drawing.key} className={`print-page ${drawing.key.startsWith("title") ? "print-title" : ""}`} data-page={drawing.key}
            style={{ aspectRatio: `${page.width} / ${page.height}` }} dangerouslySetInnerHTML={{ __html: pageSvg(drawing, page) }} />
        )) : <p className="empty-note">No pages have revision marks. Uncheck Revised pages only to print the full draft.</p>}
      </div>
    </div>
  );
}

/** The settings object, re-read when any setting changes. */
function useSettingsRecord(): Record<string, unknown> {
  return useSyncExternalStore((onChange) => app.subscribe(onChange), () => app.settings);
}

// ----- Settings --------------------------------------------------------------------------------------------

function TriState({ label, setting, hint }: { label: string; setting: string; hint: string }) {
  const [value, setValue] = useSetting<boolean | null>(setting, null);
  return (
    <label className="field">
      <span>{label}</span>
      <select value={value === null ? "file" : value ? "on" : "off"}
        onChange={(event) => setValue(event.target.value === "file" ? null : event.target.value === "on")}>
        <option value="file">{hint}</option>
        <option value="on">On</option>
        <option value="off">Off</option>
      </select>
    </label>
  );
}

function PrintingSettings() {
  const [sides, setSides] = useSetting(SETTINGS.sceneNumbers, "both");
  const [header, setHeader] = useSetting(SETTINGS.header, "");
  const [titlePage, setTitlePage] = useSetting(SETTINGS.titlePage, true);
  const [paper, setPaper] = useSetting(SETTINGS.paper, "letter");
  const [marks, setMarks] = useSetting(SETTINGS.revisionMarks, true);
  const [colors, setColors] = useSetting(SETTINGS.revisionColors, false);
  const [check, setCheck] = useSetting(CHECK_FORMAT, true);
  return (
    <div className="print-settings">
      <label className="field">
        <span>Scene numbers</span>
        <select value={sides} onChange={(event) => setSides(event.target.value)}>
          <option value="both">Left and right</option>
          <option value="left">Left only</option>
          <option value="right">Right only</option>
          <option value="none">Don't print</option>
        </select>
      </label>
      <TriState label="Automatic (CONT'D)" setting={SETTINGS.autoContinueds} hint="As the script is set (on for new scripts)" />
      <TriState label="(MORE) and (CONT'D) at page breaks" setting={SETTINGS.dialogueBreaks} hint="As the script is set (on for new scripts)" />
      <label className="field">
        <span>Header text</span>
        <input value={header} placeholder="Printed at the top of every numbered page" onChange={(event) => setHeader(event.target.value)} />
      </label>
      <label className="field">
        <span>Paper</span>
        <select value={paper} onChange={(event) => setPaper(event.target.value)}>
          <option value="letter">US Letter</option>
          <option value="a4">A4</option>
        </select>
      </label>
      <label className="check">
        <input type="checkbox" checked={check} onChange={(event) => setCheck(event.target.checked)} />
        <span>Check script format before printing or exporting</span>
      </label>
      <label className="check">
        <input type="checkbox" checked={titlePage} onChange={(event) => setTitlePage(event.target.checked)} />
        <span>Print the title page</span>
      </label>
      <label className="check">
        <input type="checkbox" checked={marks} onChange={(event) => setMarks(event.target.checked)} />
        <span>Print revision marks in the margin</span>
      </label>
      <label className="check">
        <input type="checkbox" checked={colors} onChange={(event) => setColors(event.target.checked)} />
        <span>Print revised pages in their revision color</span>
      </label>
      <p className="print-settings-note">To print only the revised pages, turn that on in Print Preview.</p>
    </div>
  );
}

// ----- Status bar ------------------------------------------------------------------------------------------

/** The page a reader has scrolled to, near the top of the view. Null while the caret's paragraph is in view. */
function pageOnScreen(pagination: Pagination, caret: string | null): number | null {
  const scroll = document.querySelector(".editor-scroll");
  if (!scroll) return null;
  const view = scroll.getBoundingClientRect(), line = view.top + view.height / 4;
  const own = caret && scroll.querySelector(`.editor-p[data-id="${CSS.escape(caret)}"]`)?.getBoundingClientRect();
  if (!own || (own.bottom > view.top && own.top < view.bottom)) return null;
  // Whole groups first: those off screen have no layout of their own to measure.
  const last = (found: Iterable<Element>) => {
    const elements = [...found];
    let low = 0, high = elements.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (elements[middle]!.getBoundingClientRect().top <= line) low = middle + 1; else high = middle;
    }
    return elements[Math.max(0, low - 1)];
  };
  const paragraph = last(last(scroll.querySelectorAll(".editor-group"))?.querySelectorAll(".editor-p[data-id]") ?? []);
  if (!paragraph) return null;
  const page = pageAt(pagination, paragraph.getAttribute("data-id")!);
  const passed = [...paragraph.querySelectorAll(".editor-pagebreak-inline")].filter((mark) => mark.getBoundingClientRect().bottom <= line).length;
  return page < 0 ? null : page + passed;
}

function PageStatus() {
  const pagination = usePagination();
  const editor = useEditor();
  // The caret's page, recomputed on selection changes but stored only when it differs: React skips the render on
  // most keystrokes, and a render while the editor has focus costs a scan of the whole editable text.
  const pageIndex = () => {
    if (!pagination || !editor) return -1;
    const caret = editor.getSelection()?.head;
    if (caret) return pageAt(pagination, caret.paragraphId, caret.offset);
    const current = editor.currentParagraphId();
    return current ? pageAt(pagination, current) : -1;
  };
  const [index, setIndex] = useState(pageIndex);
  useEffect(() => {
    setIndex(pageIndex());
    if (!pagination || !editor) return;
    // Someone reading has left the caret behind: then it is the page on screen. Measured once a frame, and only for
    // scrolling and new pages, since measuring at every keystroke would slow typing.
    let frame = 0;
    const look = () => { frame ||= requestAnimationFrame(() => { frame = 0; setIndex(pageOnScreen(pagination, editor.currentParagraphId()) ?? pageIndex()); }); };
    const scrolled = (event: Event) => { if (event.target instanceof Element && event.target.matches(".editor-scroll")) look(); };
    look();
    document.addEventListener("scroll", scrolled, { capture: true, passive: true });
    // The editor also reports a selection that has not moved, as when it loses focus. That leaves a reader's page alone.
    const place = () => { const caret = editor.getSelection()?.head; return caret ? `${caret.paragraphId}:${caret.offset}` : editor.currentParagraphId(); };
    let last = place();
    const off = editor.onSelectionChange(() => { const now = place(); if (now !== last) { last = now; setIndex(pageIndex()); } });
    return () => { cancelAnimationFrame(frame); document.removeEventListener("scroll", scrolled, { capture: true }); off(); };
  }, [editor, pagination]);
  if (!pagination) return null;
  const total = pagination.pages.length;
  const pages = `${total} ${total === 1 ? "page" : "pages"}`;
  if (index < 0 || !pagination.pages[index]) return <span className="print-status">{pages}</span>;
  return <button type="button" className="print-status" title="Go to a page" onClick={() => void app.runCommand("writing.goToPage")}>
    Page {pagination.pages[index]!.number} of {total}
  </button>;
}

const feature: Feature = {
  id: "print",
  commands: [
    { id: "print.exportPdf", label: "Export PDF…", menu: "File", group: "export-pdf", accelerator: "CmdOrCtrl+Shift+E", run: (a) => exportPdf(a) },
    { id: "print.print", label: "Print…", menu: "File", group: "print", accelerator: "CmdOrCtrl+P",
      run: (a) => (assertOpened(a.session), a.flushPending(), a.openModal("print.preview")) },
  ],
  modals: [{ id: "print.preview", title: "Print Preview", width: "wide", component: PreviewModal }],
  settings: [{ id: "printing", title: "Printing", order: 40, component: PrintingSettings }],
  status: [{ id: "print.pages", order: 90, component: PageStatus }],
  activate: (a) => startLivePagination(a),
};

export default feature;
