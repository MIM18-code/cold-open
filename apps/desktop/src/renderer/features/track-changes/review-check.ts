import { reviewSnapshot } from "../../core/draft-snapshot.ts";
import type { DocumentSession } from "../../core/session.ts";
import { runWorker } from "../../core/worker-task.ts";
import { checkRejection, type Rejection } from "./model.ts";

/** Only the dry run leaves this window. An unavailable worker still requires the full check. */
export async function checkInWorker(session: DocumentSession, check: Rejection): Promise<void> {
  const { doc, version } = session;
  let result: unknown;
  try {
    const request = { ...reviewSnapshot(doc), check };
    const worker = new Worker(new URL("./review.worker.ts", import.meta.url), { type: "module" });
    result = await runWorker(worker, request);
  } catch {
    // Re-check locally only while the rejected passages are still current.
  }
  if (typeof result === "string") throw new Error(result);
  if (result !== true && session.version === version) checkRejection(doc.encodeState(), check);
}
