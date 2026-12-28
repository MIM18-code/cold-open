// The open script's pagination, kept current while people type: re-run 300 ms after the document stops changing
// (see whenStill), after an Open, when the printing settings change, and whenever an editor appears. Feeds the
// editor's page breaks and the status bar. currentPagination and useCurrentPagination give other views the
// same pages for whichever version of the script they show.
import { changedSpan, pageLocks, plainText, type PageLock, type Pagination, type Script } from "@screenplay/engine";
import type { PaginationResponse } from "./pagination.worker.ts";
import PaginationWorker from "./pagination.worker.ts?worker";
import { useMemo, useSyncExternalStore } from "react";

import { app as openApp, type App } from "../../core/app.ts";
import type { EditorBridge } from "../../core/editor-bridge.ts";
import { useApp } from "../../core/hooks.ts";
import type { DocumentSession } from "../../core/session.ts";
import { whenStill } from "../../core/when-still.ts";
import { SETTINGS, paginationKey, readPrintSettings, seedSharedPagination, sharedPagination, type PrintSettings } from "./options.ts";
import { latestPaginatedScript, latestPagination, onPagination, publishPagination, type PaginatedScript } from "./latest.ts";
import { pageBreaks, printMarks } from "./pages.ts";

export { latestPagination };

const DELAY = 300;

export function usePagination(): Pagination | null {
  return useSyncExternalStore(onPagination, latestPagination);
}

/** For views that place edits on a timeline, keep the pages paired with the script that produced them. */
export function usePaginatedScript() {
  return useSyncExternalStore(onPagination, latestPaginatedScript);
}

/** Everything the editor draws from the printed pages. A break inside a line follows what was typed there since they were laid out. */
function drawInEditor(editor: EditorBridge, pages: PaginatedScript, session: DocumentSession): void {
  if (pages.sessionId !== session.id) return;
  const { pagination } = pages;
  const { doc } = session;
  const paragraphs = doc.paragraphs();
  const breaks = pageBreaks(pagination);
  if (pages.version !== session.version && breaks.some(mark => mark.offset)) {
    // A late reply can contain many breaks within paragraphs. Look up each
    // side by ID without making a fresh export or searching both scripts per break.
    const before = new Map(pages.script.paragraphs.map(p => [p.id, p]));
    for (const mark of breaks) {
      if (!mark.offset) continue;
      const id = mark.paragraphId;
      const oldText = plainText(before.get(id)?.runs ?? []);
      const text = doc.has(id) ? plainText(paragraphs[doc.indexOf(id)]!.runs) : "";
      const { from } = changedSpan(oldText, text);
      if (mark.offset >= from) mark.offset = Math.max(from, mark.offset + text.length - oldText.length);
    }
  }
  editor.setPageBreaks(breaks);
  editor.setPrintMarks?.(printMarks(pagination, { paragraphs }));
}

function settingsKey(app: App): string {
  return JSON.stringify(Object.values(SETTINGS).map((key) => app.settings[key] ?? null));
}

/**
 * The open document's pagination with the printing settings and its locked pages, shared by every view.
 * `script` defaults to the document as it is now; a view showing a debounced script passes that one.
 */
export function currentPagination(app: App, script: Script = app.session.script()): Pagination {
  return sharedPagination(script, readPrintSettings(app.settings), pageLocks(app.session.doc));
}

/** currentPagination for a component: recomputed when the script or the printing settings change. */
export function useCurrentPagination(script: Script): Pagination {
  const key = useApp(settingsKey);
  return useMemo(() => currentPagination(openApp, script), [script, key]);
}

/** Start keeping the pagination current. Returns a function that stops it. */
export function startLivePagination(app: App): () => void {
  let editor: EditorBridge | null = app.editor;
  let settings = settingsKey(app);
  let worker: Worker | undefined;
  let workerFailed = false;
  let requestId = 0;
  let pending: { id: number; version: number; script: Script; settings: PrintSettings; locks: PageLock[] | null } | undefined;

  const apply = (pagination: Pagination, laidOut = app.session.script(), version = app.session.version) => {
    const pages = { sessionId: app.session.id, version, script: laidOut, pagination };
    publishPagination(pages);
    if (app.editor) drawInEditor(app.editor, pages, app.session);
  };
  const runSynchronous = () => {
    try { apply(currentPagination(app)); }
    catch (error) { console.error("Pagination failed", error); }
  };
  const receive = (reply: PaginationResponse) => {
    const request = pending;
    if (reply.id !== request?.id) return; // Another document is open by now.
    pending = undefined;
    if (reply.error || !reply.pagination) {
      console.error("Background pagination failed", reply.error);
      return runSynchronous();
    }
    const { pagination } = reply;
    if (paginationKey(request.settings) !== paginationKey(readPrintSettings(app.settings))) return;
    seedSharedPagination(request.script, request.settings, request.locks, pagination);
    // Shown even if the script has changed meanwhile: with several people typing, it always has.
    apply(pagination, request.script, request.version);
  };
  const runBackground = () => {
    // One at a time: a slow Mac would fall further behind with each.
    if (pending) return schedule();
    // The in-memory browser test uses about:blank: it cannot resolve a bundled worker URL.
    // Degrade safely in environments where Worker isn't available.
    if (workerFailed || typeof Worker === "undefined" || location.protocol === "about:") return runSynchronous();
    try {
      if (!worker) {
        worker = new PaginationWorker();
        // Decoding thousands of printed lines can take a frame. Give input a turn before drawing them.
        worker.onmessage = ({ data }: MessageEvent<PaginationResponse>) => setTimeout(() => receive(data), 0);
        worker.onerror = (event) => {
          console.error("Pagination worker stopped", event.message);
          pending = undefined;
          worker?.terminate(); worker = undefined; workerFailed = true;
          runSynchronous();
        };
      }
      pending = {
        id: ++requestId, version: app.session.version, script: app.session.script(),
        settings: readPrintSettings(app.settings), locks: pageLocks(app.session.doc),
      };
      worker.postMessage(pending);
    } catch (error) {
      console.error("Could not start background pagination", error);
      pending = undefined;
      worker?.terminate(); worker = undefined; workerFailed = true;
      runSynchronous();
    }
  };
  const schedule = whenStill(runBackground, DELAY);

  let offChange = app.session.onChange(schedule);
  const offSession = app.onSession((session) => {
    schedule.cancel();
    offChange();
    offChange = session.onChange(schedule);
    pending = undefined;
    runSynchronous(); // New documents need correct page numbers immediately.
  });
  const offApp = app.subscribe(() => {
    if (app.editor !== editor) {
      editor = app.editor;
      const pages = latestPaginatedScript();
      if (editor && pages) drawInEditor(editor, pages, app.session);
      // A planning view can use these pages now. No reason to wait for a typing pause after leaving the editor.
      if (!editor && !pending && schedule.cancel()) runBackground();
    }
    const next = settingsKey(app);
    if (next !== settings) { settings = next; schedule(); }
  });
  runSynchronous();
  return () => {
    schedule.cancel();
    pending = undefined;
    worker?.terminate();
    offChange(); offSession(); offApp();
  };
}
