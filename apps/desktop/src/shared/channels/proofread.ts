// Proofreading's requests to the main process: the grammar helper, and the menu a right-click on a mark opens.
import type { GrammarReading } from "@screenplay/engine";

export const PROOFREAD = { grammar: "proofread:grammar", menu: "proofread:menu", addWord: "spelling:add-word" } as const;

/** One reading for each text; "retry" when the helper failed this time; null when this copy of the app has none or it keeps failing. */
export type GrammarReply = GrammarReading[] | "retry" | null;
/** The most texts in one request, and characters in one text. The helper answers in order, so a long script goes in many short requests. */
export const GRAMMAR_BATCH = 24, GRAMMAR_CHARS = 10_000;

/** A line of the menu; null draws a separator. */
export type MarkMenuItem = { id: string; label: string; enabled?: boolean } | null;
