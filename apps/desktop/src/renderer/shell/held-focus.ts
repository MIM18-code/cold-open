// A pressed button is often removed or switched off by what it does, and the keyboard would then be nowhere. In a dialog
// or a panel that uses this, it goes to the next sensible control, and back to its own if that comes back.
import { useLayoutEffect, useRef, type DependencyList, type FocusEvent as ReactFocusEvent, type RefObject } from "react";

import { MODAL_FOCUSABLE } from "./FocusModalBody.tsx";

const CONTROLS = 'button,input:not([type="hidden"]),select,textarea,summary,a[href],[tabindex="0"]';
/** The dialog's own buttons, as styles.css finds them. */
const FOOTER = ".modal-body > .modal-actions:last-child, .modal-body > :only-child > .modal-actions:last-child";

const usable = (el: Element) => el.isConnected && !el.matches(":disabled") && !el.closest("[inert]") && el.checkVisibility();
const usableIn = (root: Element, selector: string) => [...root.querySelectorAll<HTMLElement>(selector)].filter(usable);

/**
 * The keyboard is only moved when it is nowhere, never out of the script or a field. A dialog always keeps it. A panel
 * keeps it for someone working there with the keys; a click leaves it alone. `screen` changes when a dialog's contents do.
 */
export function useHeldFocus(ref: RefObject<HTMLElement | null>, { open = true, dialog = false, screen }: { open?: boolean; dialog?: boolean; screen?: unknown } = {}) {
  useLayoutEffect(() => {
    const root = ref.current;
    if (!open || !root) return;
    let last: HTMLElement | null = null, around: Element[] = [];
    // Where this put the keyboard, until the writer presses a key there. The dialog itself while there is nowhere better.
    let placed: HTMLElement | null = null, placing = false, keys = dialog, frame = 0;

    const note = (el: Element | null) => {
      placed = null;
      last = el instanceof HTMLElement && el !== root && root.contains(el) ? el : null;
      around = [];
      for (let at = last?.parentElement; at && root.contains(at); at = at.parentElement) around.push(at);
    };
    const next = (): HTMLElement | undefined => {
      if (usable(last!)) return last!;
      // Most often it is only waiting for its own work. Beside it is usually Cancel, which a second press must not reach.
      if (dialog && last!.isConnected) return root;
      const footer = dialog ? root.querySelector(FOOTER) : null;
      const main = footer && (usableIn(footer, ".button.primary")[0] ?? usableIn(footer, ".button").at(-1));
      if (main) return main;
      for (const el of around) {
        const found = el.isConnected && el !== root && !el.matches(".modal-body") ? usableIn(el, ".button")[0] ?? usableIn(el, CONTROLS)[0] : undefined;
        if (found) return found;
      }
      const body = root.querySelector(".modal-body") ?? root;
      return usableIn(body, ".button")[0] ?? usableIn(body, CONTROLS)[0] ?? (dialog ? root : undefined);
    };
    const place = (to: HTMLElement) => {
      placed = to === last ? null : to;
      placing = true;
      to.focus();
      placing = false;
    };
    const settle = () => {
      frame = 0;
      const at = document.activeElement;
      if (at && at !== document.body && at !== placed && !(at === last && !usable(at))) return;
      if (!last) {
        if (dialog) place(usableIn(root.querySelector(".modal-body") ?? root, MODAL_FOCUSABLE)[0] ?? root);
        return;
      }
      const to = keys ? next() : undefined;
      if (!to || to === at) return;
      place(to);
    };
    const observer = new MutationObserver(() => { frame ||= requestAnimationFrame(settle); });
    observer.observe(root, { childList: true, subtree: true, attributeFilter: ["disabled", "hidden", "inert"] });

    const onFocus = (event: FocusEvent) => { if (!placing) note(event.target as Element); };
    const onPointer = () => { if (dialog) placed = null; else { note(null); keys = false; } };
    const onKey = (event: KeyboardEvent) => {
      keys = true;
      if (!placed) { if (document.activeElement !== last) note(document.activeElement); return; }
      // The key that pressed the old button may still be down.
      if (event.repeat && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); return; }
      if (placed !== root) { note(placed); return; }
      if (event.key !== "Tab" || !last?.isConnected) return;
      // Tab goes on from the control that is switched off.
      const after = usableIn(root, CONTROLS).filter((el) => last!.compareDocumentPosition(el) & (event.shiftKey ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING));
      const to = event.shiftKey ? after.at(-1) : after[0];
      if (to) { event.preventDefault(); to.focus(); }
    };
    note(document.activeElement);
    document.addEventListener("focusin", onFocus);
    window.addEventListener("pointerdown", onPointer, true);
    root.addEventListener("keydown", onKey, true);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      document.removeEventListener("focusin", onFocus);
      window.removeEventListener("pointerdown", onPointer, true);
      root.removeEventListener("keydown", onKey, true);
    };
  }, [ref, open, dialog, screen]);
}

/**
 * For buttons that take themselves away, as Resolve does with its note in a list. The one that had the keyboard gets it
 * back if it is still there. If not, `next` says where the keyboard goes: `row` is what is now in its place among `rows`,
 * or the last one left. `changed` is what can take a button away. Spread the result on `root`.
 */
export function useHeldRow(root: RefObject<HTMLElement | null>, rows: string,
  next: (row: HTMLElement | undefined, was: HTMLElement) => HTMLElement | null | undefined, changed: DependencyList) {
  const at = useRef<{ index: number; was: HTMLElement } | null>(null);
  const all = () => [...root.current?.querySelectorAll<HTMLElement>(rows) ?? []];
  useLayoutEffect(() => {
    if (!at.current) return;
    const { index, was } = at.current, active = document.activeElement;
    if (active !== document.body && !(active === was && was.matches(":disabled"))) return;
    if (usable(was)) return was.focus();
    const left = all();
    next(left[index] ?? left.at(-1), was)?.focus();
  }, changed);
  return {
    onFocus: ({ target }: ReactFocusEvent<HTMLElement>) => {
      const index = all().findIndex((row) => row.contains(target));
      at.current = index < 0 ? null : { index, was: target };
    },
    // A question's sheet blurs the window, not the button, and one that is switched off for a moment comes back.
    onBlur: ({ target }: ReactFocusEvent<HTMLElement>) => { if (document.activeElement !== target && !target.matches(":disabled")) at.current = null; },
  };
}
