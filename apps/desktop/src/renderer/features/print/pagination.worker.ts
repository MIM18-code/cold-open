// Keep expensive Final Draft pagination off the editor's typing thread.
// Each request is a self-contained, plain-data snapshot; this worker never reads the live Yjs document.
import { paginateForPrint, type PrintSettings } from "./options.ts";
import type { PageLock, Pagination, Script } from "@screenplay/engine";

interface Request { id: number; script: Script; settings: PrintSettings; locks: PageLock[] | null; }
export interface PaginationResponse { id: number; pagination?: Pagination; error?: string; }

self.onmessage = (event: MessageEvent<Request>) => {
  const { id, script, settings, locks } = event.data;
  try {
    const pagination = paginateForPrint(script, settings, locks);
    self.postMessage({ id, pagination } satisfies PaginationResponse);
  } catch (error) {
    self.postMessage({ id, error: error instanceof Error ? error.message : String(error) } satisfies PaginationResponse);
  }
};
