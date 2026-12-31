import type { ProposedElement } from "../../../shared/channels/dictation.ts";

const WORDS = 5;

export interface CheckNote { message: string; /** The proposed line it is about. */ line?: ProposedElement }

/** Led by the line's first words, so the writer can find it. */
function withLine({ message, line }: CheckNote): string {
  const words = line?.text.trim().split(/\s+/).filter(Boolean) ?? [];
  if (!words.length) return message;
  return `“${words.slice(0, WORDS).join(" ")}${words.length > WORDS ? "…" : ""}”: ${message}`;
}

/** What to check before using a result, each thing once. The model and the app's own checks often say the same. */
export function checkNotes<T extends CheckNote>(notes: readonly T[]): (Omit<T, "line"> & { message: string })[] {
  const placed = new Set(notes.filter((note) => note.line).map((note) => note.message)), seen = new Set<string>();
  return notes.flatMap((note) => {
    if (!note.line && placed.has(note.message)) return [];
    const message = withLine(note);
    if (seen.has(message)) return [];
    seen.add(message);
    const { line: _line, ...rest } = note;
    return [{ ...rest, message }];
  });
}
