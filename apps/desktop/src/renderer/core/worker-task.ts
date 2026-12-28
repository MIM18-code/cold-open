// Each save or review owns its worker. A finished operation retains no script or recovery key.
export async function runWorker<T>(worker: Worker, request: unknown): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Worker timed out")), 10_000);
      worker.onmessage = ({ data }) => resolve(data);
      worker.onerror = (event) => { event.preventDefault(); reject(event.error); };
      worker.onmessageerror = reject;
      // Keep the input buffers intact for a retry if the worker cannot finish.
      worker.postMessage(request);
    });
  } finally {
    clearTimeout(timer);
    worker.terminate();
  }
}
