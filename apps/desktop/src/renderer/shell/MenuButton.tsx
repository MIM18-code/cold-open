// A button that opens a menu, with the keyboard behavior a Mac menu has. The panel picker, the view switcher in a
// narrow window and the navigator's scene menu all use it. A popup drawn its own way takes useMenu.
import { useEffect, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactNode } from "react";

import { onEscape } from "../core/escape.ts";

export interface MenuItem {
  id: string;
  label: string;
  /** One quiet line under the label, for a choice whose name doesn't say what it does. */
  hint?: string;
  shortcut?: string;
  /** Set for a choice among items (a check mark shows the current one). */
  checked?: boolean;
  disabled?: boolean;
  run(): void;
}
export interface MenuGroup {
  label?: string;
  items: MenuItem[];
}

const ITEMS = '[role="menuitem"]:not([aria-disabled="true"]), [role="menuitemradio"]:not([aria-disabled="true"])';

/** Open state, focus and keys for a button and its popup. The items are the menuitem buttons inside `root`. */
export function useMenu() {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const fromEnd = useRef(false);
  const items = () => Array.from(root.current?.querySelectorAll<HTMLButtonElement>(ITEMS) ?? []);

  useEffect(() => {
    if (!open) return;
    const all = items();
    (all.find((item) => item.getAttribute("aria-checked") === "true") ?? all[fromEnd.current ? all.length - 1 : 0])?.focus();
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", outside);
    // In a dialog, Escape reaches the dialog first.
    const offEscape = onEscape(() => { close(); return true; });
    return () => { document.removeEventListener("pointerdown", outside); offEscape(); };
  }, [open]);

  const close = () => { setOpen(false); trigger.current?.focus(); };
  const onKeyDown = (event: KeyboardEvent) => {
    // Option+arrow moves the scene a menu belongs to.
    if (event.altKey) return;
    if (!open) {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      fromEnd.current = event.key === "ArrowUp";
      setOpen(true);
      return;
    }
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); return; }
    // Tab leaves a menu: close it and let the key continue from the trigger to the next control.
    if (event.key === "Tab") { if (event.shiftKey) setOpen(false); else close(); return; }
    const all = items();
    if (!all.length) return;
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    let next: number | undefined;
    if (event.key === "Home") next = 0;
    else if (event.key === "End") next = all.length - 1;
    else if (event.key === "ArrowDown" || event.key === "ArrowRight") next = (at + 1) % all.length;
    else if (event.key === "ArrowUp" || event.key === "ArrowLeft") next = (at - 1 + all.length) % all.length;
    else if (/^\S$/.test(event.key) && !event.metaKey && !event.ctrlKey) {
      const after = [...all.slice(at + 1), ...all.slice(0, at + 1)];
      const match = after.find((item) => item.dataset.label?.toLowerCase().startsWith(event.key.toLowerCase()));
      if (!match) return;
      next = all.indexOf(match);
    } else return;
    event.preventDefault();
    all[next]?.focus();
  };
  const onBlur = (event: FocusEvent) => { if (open && !root.current?.contains(event.relatedTarget as Node | null)) setOpen(false); };
  return { open, root, trigger, close, toggle: () => { fromEnd.current = false; setOpen(!open); }, onKeyDown, onBlur };
}

export function MenuButton({ children, label, menuLabel, title, className, align = "left", groups, disabled }: {
  children: ReactNode;
  /** The button's accessible name, when its text isn't enough. */
  label?: string;
  menuLabel: string;
  title?: string;
  className?: string;
  align?: "left" | "right";
  groups: MenuGroup[];
  disabled?: boolean;
}) {
  const { open, root, trigger, close, toggle, onKeyDown, onBlur } = useMenu();
  const menu = useRef<HTMLDivElement>(null);
  const [side, setSide] = useState(align);
  // A menu that would run past the edge of the window hangs from the button's other side.
  useLayoutEffect(() => {
    if (!open) return setSide(align);
    const box = menu.current!.getBoundingClientRect();
    if (align === "left" && box.right > window.innerWidth) setSide("right");
    else if (align === "right" && box.left < 0) setSide("left");
  }, [open, align]);
  return <div className="menu-button" ref={root} onKeyDown={onKeyDown} onBlur={onBlur}>
    <button ref={trigger} type="button" className={className} aria-label={label} title={title} disabled={disabled}
      aria-haspopup="menu" aria-expanded={open} onClick={toggle}>{children}</button>
    {open && <div ref={menu} className={`menu menu-${side}`} role="menu" aria-label={menuLabel}>
      {groups.filter((group) => group.items.length).map((group, index) => <div key={group.label ?? index} role="group" aria-label={group.label} className="menu-group">
        {group.label ? <div className="menu-group-label" aria-hidden="true">{group.label}</div> : null}
        {group.items.map((item) => <button key={item.id} type="button" data-label={item.label} tabIndex={-1}
          role={item.checked === undefined ? "menuitem" : "menuitemradio"} aria-checked={item.checked}
          aria-disabled={item.disabled || undefined}
          onClick={() => { if (item.disabled) return; close(); item.run(); }}>
          {item.checked === undefined ? null : <svg className="menu-check" width="10" height="8" viewBox="0 0 10 8" aria-hidden="true">
            {item.checked ? <path d="M1 4l2.7 2.7L9 1.2" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /> : null}</svg>}
          <span className="menu-text"><span>{item.label}</span>{item.hint ? <small>{item.hint}</small> : null}</span>
          {item.shortcut ? <kbd aria-hidden="true">{item.shortcut}</kbd> : null}
        </button>)}
      </div>)}
    </div>}
  </div>;
}

export function Chevron() {
  return <svg className="menu-chevron" width="8" height="5" viewBox="0 0 10 6" aria-hidden="true">
    <path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>;
}
