// The open script's most recent pagination, which live.ts keeps current. Apart from live.ts so a feature that only
// follows the pages does not bring in the worker that lays them out.
import type { Pagination, Script } from "@screenplay/engine";

export interface PaginatedScript {
  sessionId: string;
  version: number;
  script: Script;
  pagination: Pagination;
}

let current: PaginatedScript | null = null;
const listeners = new Set<() => void>();

export function publishPagination(next: PaginatedScript): void {
  current = next;
  for (const listener of listeners) listener();
}

export function latestPagination(): Pagination | null {
  return current?.pagination ?? null;
}

export function latestPaginatedScript(): PaginatedScript | null {
  return current;
}

/** Calls back after each new pagination of the open script. Returns a function that stops it. */
export function onPagination(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
