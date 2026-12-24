// The open script's pagination, kept current while the writer types: re-run 300 ms after the document stops
// changing, after an Open, when the printing settings change, and whenever an editor appears. Feeds the
// editor's page breaks and the status bar. currentPagination and useCurrentPagination give other views the
// same pages for whichever version of the script they show.
import { pageLocks, type Pagination, type Script } from "@screenplay/engine";
import PaginationWorker from "./pagination.worker.ts?worker";
import { useMemo, useSyncExternalStore } from "react";

import { app as openApp, type App } from "../../core/app.ts";
import type { EditorBridge } from "../../core/editor-bridge.ts";
import { useApp } from "../../core/hooks.ts";
import { SETTINGS, paginationKey, readPrintSettings, seedSharedPagination, sharedPagination } from "./options.ts";
import { latestPagination, onPagination, publishPagination } from "./latest.ts";
import { pageBreaks, printMarks } from "./pages.ts";

export { latestPagination };

const DELAY = 300;

export function usePagination(): Pagination | null {
  return useSyncExternalStore(onPagination, latestPagination);
}

/** Everything the editor draws from the printed pages. */
function drawInEditor(editor: EditorBridge, pagination: Pagination, script: Script): void {
  editor.setPageBreaks(pageBreaks(pagination));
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
  let timer: ReturnType<typeof setTimeout> | undefined;
  let editor: EditorBridge | null = app.editor;
  let settings = settingsKey(app);
  let worker: Worker | undefined;
  let workerFailed = false;
  let requestId = 0;
  let pending: { id: number; script: Script; key: string } | undefined;

  const apply = (pagination: Pagination) => {
    publishPagination(pagination);
    if (app.editor) drawInEditor(app.editor, pagination, app.session.script());
  };
  const runSynchronous = () => {
    try { apply(currentPagination(app)); }
    catch (error) { console.error("Pagination failed", error); }
  };
  const runBackground = () => {
    // The in-memory browser test uses about:blank: it cannot resolve a bundled worker URL.
    // Degrade safely in environments where Worker isn't available.
    if (workerFailed || typeof Worker === "undefined" || location.protocol === "about:") return runSynchronous();
    try {
      if (!worker) {
        worker = new PaginationWorker();
        worker.onmessage = (event: MessageEvent<{ id: number; pagination?: Omit<Pagination, "positions"> & { positions: [string, { page: number; line: number }][] }; error?: string }>) => {
          if (event.data.id !== requestId) return; // Discard obsolete document/settings results.
          const request = pending;
          pending = undefined;
          if (event.data.error || !event.data.pagination) {
            console.error("Background pagination failed", event.data.error);
            return runSynchronous();
          }
          const pagination: Pagination = { ...event.data.pagination, positions: new Map(event.data.pagination.positions) };
          const currentSettings = readPrintSettings(app.settings);
          const currentLocks = pageLocks(app.session.doc);
          if (
            !request ||
            request.id !== event.data.id ||
            request.script !== app.session.script() ||
            request.key !== paginationKey(currentSettings, currentLocks)
          ) return;
          seedSharedPagination(request.script, currentSettings, currentLocks, pagination);
          apply(pagination);
        };
        worker.onerror = (event) => {
          console.error("Pagination worker stopped", event.message);
          pending = undefined;
          worker?.terminate(); worker = undefined; workerFailed = true;
          runSynchronous();
        };
      }
      const id = ++requestId;
      const script = app.session.script();
      const printSettings = readPrintSettings(app.settings);
      const locks = pageLocks(app.session.doc);
      pending = { id, script, key: paginationKey(printSettings, locks) };
      worker.postMessage({ id, script, settings: printSettings, locks });
    } catch (error) {
      console.error("Could not start background pagination", error);
      pending = undefined;
      worker?.terminate(); worker = undefined; workerFailed = true;
      runSynchronous();
    }
  };
  const schedule = () => {
    clearTimeout(timer);
    ++requestId; // Invalidate any result made while another keystroke arrived.
    pending = undefined;
    timer = setTimeout(runBackground, DELAY);
  };

  let offChange = app.session.onChange(schedule);
  const offSession = app.onSession((session) => {
    clearTimeout(timer);
    offChange();
    offChange = session.onChange(schedule);
    ++requestId;
    pending = undefined;
    runSynchronous(); // New documents need correct page numbers immediately.
  });
  const offApp = app.subscribe(() => {
    if (app.editor !== editor) {
      editor = app.editor;
      const pagination = latestPagination();
      if (editor && pagination) drawInEditor(editor, pagination, app.session.script());
    }
    const next = settingsKey(app);
    if (next !== settings) { settings = next; schedule(); }
  });
  runSynchronous();
  return () => {
    clearTimeout(timer);
    ++requestId;
    pending = undefined;
    worker?.terminate();
    offChange(); offSession(); offApp();
  };
}
