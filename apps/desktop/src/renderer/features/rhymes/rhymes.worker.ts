// The rhyming dictionary lives in this worker: unpacking and indexing it takes long enough (60 to 90 ms) to stall
// typing if it ran on the page, and the index is too big to send back cheaply. The page asks it for rhymes instead.
import { buildRhymeIndex, findRhymes, type RhymeIndex } from "./rhymes.ts";
import type { WorkerReply, WorkerRequest } from "./load.ts";

let index: RhymeIndex | null = null;

async function load(url: string): Promise<RhymeIndex> {
  const response = await fetch(url);
  if (!response.ok || !response.body) throw new Error(`The rhyming dictionary is missing (${response.status}).`);
  const text = await new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).text();
  return buildRhymeIndex(text);
}

const reply = (message: WorkerReply) => self.postMessage(message);

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const request = event.data;
  try {
    if (request.type === "load") {
      index ??= await load(request.url);
      reply({ type: "loaded", id: request.id });
    } else {
      if (!index) throw new Error("The rhyming dictionary isn't loaded.");
      reply({ type: "result", id: request.id, result: findRhymes(index, request.query, { includeRare: request.includeRare }) });
    }
  } catch (error) {
    reply({ type: "error", id: request.id, message: error instanceof Error ? error.message : String(error) });
  }
};
