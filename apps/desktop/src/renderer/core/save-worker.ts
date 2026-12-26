import type { CapturedDraft, packDraft } from "./native-state.ts";

// One private worker per save. No worker keeps a previous script or local recovery key.
export async function packInWorker(draft: CapturedDraft) {
  const worker = new Worker(new URL("./native.worker.ts", import.meta.url), { type: "module" });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<ReturnType<typeof packDraft>>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Save worker timed out")), 10_000);
      worker.onmessage = ({ data }) => resolve(data);
      worker.onerror = (event) => { event.preventDefault(); reject(event.error); };
      worker.onmessageerror = reject;
      // Keep the input buffers intact for a retry if the worker cannot finish.
      worker.postMessage(draft);
    });
  } finally {
    clearTimeout(timer);
    worker.terminate();
  }
}
