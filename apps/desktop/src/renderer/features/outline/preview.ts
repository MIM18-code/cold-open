import { pageLocks, type Pagination, type Script } from "@screenplay/engine";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { app } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useApp, useSession, useSessionState } from "../../core/hooks.ts";
import { collab } from "../collab/index.tsx";
import { applySceneMove, moveBlock } from "./move.ts";
import { currentPagination, usePaginatedScript } from "../print/live.ts";
import { paginateForPrint, paginationKey, readPrintSettings } from "../print/options.ts";
import type { PaginationResponse } from "../print/pagination.worker.ts";
import PaginationWorker from "../print/pagination.worker.ts?worker";
import { actLengths, type SceneMove } from "./plan.ts";

export type Lengths = ReturnType<typeof actLengths>;
interface Preview {
  move: SceneMove;
  layout: string;
  after?: Lengths;
  error?: string;
}

/** A preview never publishes page breaks to the editor. Wait for a pause during rapid selection. */
export function useScenePlan(script: Script, move?: SceneMove) {
  const session = useSession();
  const { readOnly } = useSessionState();
  const olderWriter = () => collab.state.participants.some(person => person.olderWriter);
  const unsafe = useSyncExternalStore(change => collab.subscribe(change), olderWriter);
  const block = useMemo(() => moveBlock(session, unsafe), [session, readOnly, unsafe, script]);
  const actual = usePaginatedScript();
  const layout = useApp(a => paginationKey(readPrintSettings(a.settings)));
  const current = useMemo(() => actual?.sessionId === session.id && actual.script === script
    ? actLengths(script, currentPagination(app, script)) : undefined, [actual, session, script, layout]);
  const [preview, setPreview] = useState<Preview>();
  useEffect(() => {
    if (!move || move.script === script) return;
    let worker: Worker | undefined;
    const timer = setTimeout(() => {
      if (session !== app.session || session.script() !== script) return;
      const settings = readPrintSettings(app.settings), locks = pageLocks(session.doc);
      const ready = (pages: Pagination) => setPreview({ move, layout, after: actLengths(move.script, pages) });
      const fallback = () => {
        try { ready(paginateForPrint(move.script, settings, locks)); }
        catch (e) { setPreview({ move, layout, error: errorMessage(e) }); }
      };
      if (typeof Worker === "undefined" || location.protocol === "about:") return fallback();
      try {
        worker = new PaginationWorker();
        worker.onmessage = ({ data }: MessageEvent<PaginationResponse>) => {
          worker?.terminate();
          if (data.pagination) ready(data.pagination);
          else setPreview({ move, layout, error: data.error || "Couldn’t preview the page counts." });
        };
        worker.onerror = fallback;
        worker.postMessage({ id: 1, script: move.script, settings, locks });
      } catch { fallback(); }
    }, 120);
    return () => { clearTimeout(timer); worker?.terminate(); };
  }, [session, script, layout, move]);
  const result = preview?.move === move && preview?.layout === layout ? preview : undefined;
  // Both Outline and the AI Apps review must apply exactly the preview the writer approved.
  const apply = (proposedBy?: "ai-apps") => {
    if (!move || !current || !result?.after || session !== app.session || block) return false;
    try {
      if (!app.flushPending()) throw new Error("Finish the current edit before moving scenes.");
      if (session !== app.session || layout !== paginationKey(readPrintSettings(app.settings)))
        throw new Error("The layout changed. Check the page counts again.");
      if (!applySceneMove(session, move, olderWriter(), proposedBy)) return false;
      app.toast(`Moved ${move.sceneIds.length} ${move.sceneIds.length === 1 ? "scene" : "scenes"}.`);
      return true;
    } catch (e) {
      app.toast(errorMessage(e), "error");
      return false;
    }
  };
  return { block, current, after: result?.after, error: result?.error, apply };
}
