// A place in the script to open the Write view on. The editor is mounted by the switch to Write and starts by putting
// the caret and the scroll position back where they were, so a jump made from another view waits here and the editor
// takes it instead of the old place as it mounts.
import type { DocumentSession } from "./session.ts";

export interface RevealTarget {
  paragraphId: string;
  offset?: number;
}

let pending: { session: DocumentSession; target: RevealTarget } | null = null;

/** Ask the next editor for this document to open on a paragraph. */
export function requestReveal(session: DocumentSession, target: RevealTarget): void {
  pending = { session, target };
}

/** The place asked for, once. A request made for another document, or for a paragraph that is gone, is dropped. */
export function takeReveal(session: DocumentSession): RevealTarget | null {
  const request = pending;
  pending = null;
  return request?.session === session && session.doc.has(request.target.paragraphId) ? request.target : null;
}
