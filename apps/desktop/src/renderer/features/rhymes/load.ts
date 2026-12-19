// The page's side of the rhyming dictionary. The dictionary is one gzipped file that ships with the app
// (scripts/rhyme-data.mjs builds it), read from the app's own pages, never from the network, by a worker
// (rhymes.worker.ts) that keeps the index and answers lookups off the typing thread.
import type { RhymeResult } from "./rhymes.ts";

/** Where vite.config.ts puts the file, relative to the page. Matches RHYME_DATA_PATH in scripts/rhyme-data.mjs. */
export const RHYME_DATA_URL = "rhymes/rhymes.bin";

export type WorkerRequest =
  | { type: "load"; id: number; url: string }
  | { type: "find"; id: number; query: string; includeRare: boolean };
export type WorkerReply =
  | { type: "loaded"; id: number }
  | { type: "result"; id: number; result: RhymeResult }
  | { type: "error"; id: number; message: string };

/** What the store needs from the dictionary; the tests give it a stand-in. */
export interface RhymeService {
  /** Start the worker if it isn't running and load the dictionary into it. */
  load(): Promise<void>;
  lookUp(query: string, includeRare: boolean): Promise<RhymeResult>;
  /** Called when the worker dies, even with no lookup waiting on it. */
  onFailure(listener: (error: Error) => void): void;
}

let worker: Worker | null = null;
let loading: Promise<void> | null = null;
let nextId = 0;
const pending = new Map<number, { resolve: (reply: WorkerReply) => void; reject: (error: Error) => void }>();
const failureListeners = new Set<(error: Error) => void>();

function ask(request: WorkerRequest): Promise<WorkerReply> {
  return new Promise<WorkerReply>((resolve, reject) => {
    if (!worker) { reject(new Error("The rhyming dictionary isn't loaded.")); return; }
    pending.set(request.id, { resolve, reject });
    worker.postMessage(request);
  }).then((reply) => {
    if (reply.type === "error") throw new Error(reply.message);
    return reply;
  });
}

/** Start the worker and load the dictionary into it, once. A failed load is tried again on the next call. */
export function loadRhymes(): Promise<void> {
  loading ??= (async () => {
    if (!worker) {
      const { RhymeWorker } = await import("./worker-loader.ts");
      worker = new RhymeWorker();
      worker.onmessage = (event: MessageEvent<WorkerReply>) => {
        const waiting = pending.get(event.data.id);
        pending.delete(event.data.id);
        waiting?.resolve(event.data);
      };
      // A worker that fails is dropped; the next load starts a new one.
      const fail = (message: string) => {
        const error = new Error(message);
        for (const waiting of pending.values()) waiting.reject(error);
        pending.clear();
        worker?.terminate();
        worker = null;
        loading = null;
        for (const listener of failureListeners) listener(error);
      };
      worker.onerror = (event) => {
        event.preventDefault();
        fail(event.message ? event.message.replace(/^Uncaught (Error: )?/, "") : "The rhyming dictionary stopped working.");
      };
      worker.onmessageerror = () => fail("The rhyming dictionary sent an answer the page couldn't read.");
    }
    await ask({ type: "load", id: ++nextId, url: new URL(RHYME_DATA_URL, document.baseURI).href });
  })();
  loading.catch(() => { loading = null; });
  return loading;
}

/** Rhymes for a word or phrase. Call after loadRhymes() has finished. */
export async function lookUpRhymes(query: string, includeRare: boolean): Promise<RhymeResult> {
  const reply = await ask({ type: "find", id: ++nextId, query, includeRare });
  if (reply.type !== "result") throw new Error("The rhyming dictionary gave no answer.");
  return reply.result;
}

export const rhymeService: RhymeService = {
  load: loadRhymes,
  lookUp: lookUpRhymes,
  onFailure: (listener) => { failureListeners.add(listener); },
};
