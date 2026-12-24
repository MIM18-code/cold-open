// Escape inside a dialog leaves the smallest open thing first: a menu, an open line, a search. The dialog closes only
// when none of them takes it.
type Step = (target: EventTarget | null) => boolean;
const steps: Step[] = [];

/** Offer Escape to `step` before the dialog around it closes. It returns true when it had something to leave. */
export function onEscape(step: Step): () => void {
  steps.push(step);
  return () => { const at = steps.lastIndexOf(step); if (at >= 0) steps.splice(at, 1); };
}

/** The newest step goes first. False when nothing took the key. */
export const takeEscape = (target: EventTarget | null): boolean => steps.slice().reverse().some((step) => step(target));
