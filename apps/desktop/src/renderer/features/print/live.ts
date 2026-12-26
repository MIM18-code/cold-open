// The open script's pagination, kept current while people type: re-run 300 ms after the document stops changing
// (see whenStill), after an Open, when the printing settings change, and whenever an editor appears. Feeds the
// editor's page breaks and the status bar. currentPagination and useCurrentPagination give other views the
// same pages for whichever version of the script they show.
import { changedSpan, pageLocks, plainText, type PageLock, type Pagination, type Script } from "@screenplay/engine";
import PaginationWorker from "./pagination.worker.ts?worker";
import { useMemo, useSyncExternalStore } from "react";

import { app as openApp, type App } from "../../core/app.ts";
import type { EditorBridge } from "../../core/editor-bridge.ts";
import { useApp } from "../../core/hooks.ts";
import { whenStill } from "../../core/when-still.ts";
import { SETTINGS, paginationKey, readPrintSettings, seedSharedPagination, sharedPagination, type PrintSettings } from "./options.ts";
import { latestPaginatedScript, latestPagination, onPagination, publishPagination } from "./latest.ts";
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
function drawInEditor(editor: EditorBridge, pagination: Pagination, script: Script, laidOut = script): void {
  const textOf = ({ paragraphs }: Script, id: string) => plainText(paragraphs.find((paragraph) => paragraph.id === id)?.runs ?? []);
  editor.setPageBreaks(pageBreaks(pagination).map((mark) => {
    if (laidOut === script || !mark.offset) return mark;
    const before = textOf(laidOut, mark.paragraphId), now = textOf(script, mark.paragraphId), { from } = changedSpan(before, now);
    return mark.offset < from ? mark : { ...mark, offset: Math.max(from, mark.offset + now.length - before.length) };
  }));
  editor.setPrintMarks?.(printMarks(pagination, script));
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
    publishPagination({ sessionId: app.session.id, version, script: laidOut, pagination });
    if (app.editor) drawInEditor(app.editor, pagination, app.session.script(), laidOut);
  };
  const runSynchronous = () => {
    try { apply(currentPagination(app)); }
    catch (error) { console.error("Pagination failed", error); }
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
        worker.onmessage = (event: MessageEvent<{ id: number; pagination?: Omit<Pagination, "positions"> & { positions: [string, { page: number; line: number }][] }; error?: string }>) => {
          const request = pending;
          if (event.data.id !== request?.id) return; // Another document is open by now.
          pending = undefined;
          if (event.data.error || !event.data.pagination) {
            console.error("Background pagination failed", event.data.error);
            return runSynchronous();
          }
          const pagination: Pagination = { ...event.data.pagination, positions: new Map(event.data.pagination.positions) };
          if (paginationKey(request.settings) !== paginationKey(readPrintSettings(app.settings))) return;
          seedSharedPagination(request.script, request.settings, request.locks, pagination);
          // Shown even if the script has changed meanwhile: with several people typing, it always has.
          apply(pagination, request.script, request.version);
        };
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
      const pagination = latestPagination();
      if (editor && pagination) drawInEditor(editor, pagination, app.session.script());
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
