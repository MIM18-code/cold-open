// Small editing widgets the three structure views share: text that writes to the script when you leave it,
// a synopsis box that grows with its text, and the scene color picker.
import { plainText, SCENE_COLORS, ScreenplayDoc } from "@screenplay/engine";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { app } from "../../core/app.ts";
import { plans, showBesideScript } from "../plan/choices.ts";
import { useApp, useScript, useSession, useSessionState } from "../../core/hooks.ts";
import type { DocumentSession } from "../../core/session.ts";
import { useMenu } from "../../shell/MenuButton.tsx";
import { listed, planningLoss } from "./planning-loss.ts";

import "./structure.css";

/** Called with the text in the script now, gives it back with the writer's own change made in it. */
type Change = (now: string) => string;

/** The text there now with what the writer changed, `from` one text `to` another, as if both writers had typed at once. */
function withChange(now: string, from: string, to: string): string {
  const [before, after] = [from.trim(), now.trim()];
  // Without the text there is nothing to change: the field's own comes back.
  if (after === before || !after || after === to.trim()) return to;
  const theirs = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [{ id: "text", type: "general", runs: [{ text: before }] }] });
  const mine = ScreenplayDoc.fromUpdate(theirs.encodeState());
  // Everyone who makes this change gets the same text.
  [theirs.ydoc.clientID, mine.ydoc.clientID] = [1, 2];
  theirs.rewriteText("text", after);
  mine.rewriteText("text", to);
  theirs.applyUpdate(mine.encodeState());
  return plainText(theirs.paragraph("text").runs);
}

/**
 * A draft of a value that lives in the script. Edits stay local while the field has focus and are written when
 * focus leaves (and after a pause, if `pause` is set), so typing never fights the live refresh of the views.
 * Save, Export, Close and opening another document write a pending draft first (app.flushPending).
 * `base` is the text that the writer's change starts from: the one the field took, or last wrote. A co-writer can have
 * changed it since, so only that change is written. `now` is the text the document is known to hold: the value last
 * shown, or what this field last wrote. The value prop trails a write by the views' refresh delay.
 */
function useDraft(value: string, commit: (change: Change) => void, pause = 0) {
  const session = useSession();
  const [draft, setDraft] = useState(value);
  const state = useRef({ focused: false, dirty: false, cancelled: false, draft: value, base: value, now: value, commit, session });
  state.current.commit = commit;
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const show = (text: string) => {
    state.current.draft = state.current.base = text;
    setDraft(text);
  };
  const flush = () => {
    clearTimeout(timer.current);
    const s = state.current, { base, draft } = s;
    // The field belongs to the document it was drawn for. A draft left over from another document is dropped.
    if (app.session !== s.session) s.dirty = false;
    if (s.dirty && !s.cancelled && draft !== base) {
      s.base = draft;
      s.commit((now) => s.now = withChange(now, base, draft));
    }
    s.dirty = false;
  };
  // Revert and Open keep scene and section IDs, so React reuses this field for the new document: start over from
  // what that document holds.
  if (state.current.session !== session) {
    clearTimeout(timer.current);
    Object.assign(state.current, { session, dirty: false, cancelled: false, draft: value, base: value, now: value });
    if (draft !== value) setDraft(value);
  }
  // Before the screen shows the new value: after that, the writer can be in the field again.
  useLayoutEffect(() => {
    state.current.now = value;
    if (!state.current.focused) show(value);
  }, [value]);
  useEffect(() => {
    const off = app.onFlush(flush);
    return () => {
      off();
      flush();
    };
  }, []);

  return {
    draft,
    onChange(next: string) {
      state.current.draft = next;
      state.current.dirty = true;
      setDraft(next);
      if (pause) {
        clearTimeout(timer.current);
        timer.current = setTimeout(flush, pause);
      }
    },
    onFocus() {
      state.current.focused = true;
      state.current.cancelled = false;
    },
    onBlur() {
      state.current.focused = false;
      flush();
      // What the document holds may have changed while the field had focus.
      show(state.current.now);
    },
    cancel() {
      state.current.cancelled = true;
      state.current.dirty = false;
    },
  };
}

/** Leave a field from the keyboard, which stays on the card or row the field is in. */
export function leaveField(field: HTMLElement): void {
  field.blur();
  field.closest<HTMLElement>("[tabindex]")?.focus({ preventScroll: true });
}

export function EditableText({ value, onCommit, label, placeholder, className, autoFocus }: {
  value: string;
  onCommit(change: Change): void;
  label: string;
  placeholder?: string;
  className?: string;
  autoFocus?: boolean;
}) {
  const field = useDraft(value, onCommit);
  const { readOnly } = useSessionState();
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (autoFocus) {
      input.current?.focus();
      input.current?.select();
    }
  }, [autoFocus]);
  return (
    <input ref={input} className={`structure-text ${className ?? ""}`} value={field.draft} placeholder={readOnly ? "" : placeholder}
      aria-label={label} disabled={readOnly} spellCheck={false}
      onChange={(event) => field.onChange(event.target.value)} onFocus={field.onFocus} onBlur={field.onBlur}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key !== "Enter" && event.key !== "Escape") return;
        if (event.key === "Escape") field.cancel();
        leaveField(event.currentTarget);
      }} />
  );
}

/**
 * A multi-line field that grows to fit its text. With `rest`, it takes one line until it has focus: the text, cut
 * with an ellipsis, or `rest` in grey while there is none.
 */
export function SynopsisField({ value, onCommit, label, className, placeholder = "Synopsis", rest, maxLength }: {
  value: string;
  onCommit(change: Change): void;
  label: string;
  className?: string;
  placeholder?: string;
  rest?: string;
  maxLength?: number;
}) {
  const field = useDraft(value, onCommit, 600);
  const { readOnly } = useSessionState();
  const area = useRef<HTMLTextAreaElement>(null);
  const oneLine = rest !== undefined;
  useLayoutEffect(() => {
    const el = area.current;
    if (!el || oneLine) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [field.draft, oneLine]);
  const input = (
    <textarea ref={area} className={`structure-synopsis ${className ?? ""}`} value={field.draft} rows={1} placeholder={placeholder}
      aria-label={label} disabled={readOnly} maxLength={maxLength}
      onChange={(event) => field.onChange(event.target.value)} onFocus={field.onFocus} onBlur={field.onBlur}
      onKeyDown={(event) => {
        event.stopPropagation();
        // The text saves itself while it is typed, so Escape leaves the field and keeps it.
        if (event.key === "Escape") leaveField(event.currentTarget);
      }} />
  );
  if (!oneLine) return input;
  return (
    <span className="structure-oneline">
      {input}
      {/* A resting textarea cannot cut its text with an ellipsis, so this draws it. The field under it takes the click. */}
      <span className={`structure-rest ${field.draft ? "" : "preview"}`} aria-hidden={!!field.draft}>{field.draft || rest}</span>
    </span>
  );
}

/** The scene color: a swatch that opens Final Draft's palette. */
export function ColorButton({ color, onChange, label }: { color: string | undefined; onChange(color: string | null): void; label: string }) {
  const { open, root, trigger, close, toggle, onKeyDown, onBlur } = useMenu();
  const { readOnly } = useSessionState();
  return (
    <div className="structure-color" ref={root} onKeyDown={onKeyDown} onBlur={onBlur}>
      <button ref={trigger} className={`structure-swatch ${color ? "set" : ""}`} style={color ? { background: color } : undefined} aria-label={label}
        aria-haspopup="menu" aria-expanded={open && !readOnly} title="Scene color" disabled={readOnly} onClick={toggle} />
      {open && !readOnly ? (
        <div className="structure-palette" role="menu" aria-label={label}>
          {SCENE_COLORS.map((c) => (
            <button key={c.value} role="menuitemradio" aria-checked={c.value === color} tabIndex={-1} data-label={c.name} className={`structure-swatch set ${c.value === color ? "on" : ""}`} style={{ background: c.value }}
              title={c.name} aria-label={c.name} onClick={() => (onChange(c.value), close())} />
          ))}
          <button role="menuitem" tabIndex={-1} data-label="None" className="structure-palette-none" onClick={() => (onChange(null), close())}>None</button>
        </div>
      ) : null}
    </div>
  );
}

/** The row across the top of every planning view: what is in it on the left, its controls on the right. */
export function PlanHeader({ count, children }: { count: ReactNode; children?: ReactNode }) {
  const view = useApp(a => a.ui.view);
  const dockable = plans.some(id => id === view);
  return (
    <div className="plan-header">
      {dockable && <button className="icon-button plan-dock" title="Show beside script" aria-label="Show beside script"
        type="button" onClick={() => showBesideScript(app, view)}>
        <svg width="15" height="14" viewBox="0 0 16 14" stroke="currentColor" strokeWidth="1.25" fill="none" aria-hidden="true">
          <rect x="1" y="1" width="14" height="12" rx="2" /><path d="M9 1v12M11 4h2m-2 3h2" />
        </svg>
        <span>Beside script</span>
      </button>}
      <span className="plan-count">{count}</span>
      <div className="plan-controls">{children}</div>
    </div>
  );
}

export function KeepPlanningNotice() {
  const { format, readOnly } = useSessionState();
  if (readOnly || format === "screenplay") return null;
  return <div className="structure-notice structure-loss">
    <span>Keep notes and shots in a Cold Open file.</span>
    <button type="button" className="button" onClick={() => void app.runCommand("file.saveAs")}>Save a Cold Open copy…</button>
  </div>;
}

/** Documents whose writer has closed the notice below. */
const dismissedLoss = new WeakSet<DocumentSession>();

/** Says what saving to the open Final Draft or Fountain file would leave out, only while the script holds some of it. */
export function PlanningNotice() {
  const session = useSession();
  const { format } = useSessionState();
  const script = useScript(200);
  const [, redraw] = useState(0);
  const lost = useMemo(() => planningLoss(session.doc, script.paragraphs, format), [session, script, format]);
  if (!lost.length || dismissedLoss.has(session)) return null;
  return (
    <div className="structure-notice structure-loss" role="status">
      <span>{format === "fdx" ? "Final Draft" : "Fountain"} files leave out {listed(lost)}.</span>
      <button type="button" className="button" title="Save as a Cold Open file to keep them" onClick={() => void app.runCommand("file.saveAs")}>Save as…</button>
      <button type="button" className="icon-button" aria-label="Dismiss" title="Dismiss" onClick={() => { dismissedLoss.add(session); redraw((n) => n + 1); }}>×</button>
    </div>
  );
}

/** Says why the cards and outline can't be changed while the script is read-only. */
export function ReadOnlyNotice() {
  const { readOnly } = useSessionState();
  if (!readOnly) return null;
  return <p className="structure-notice structure-readonly" role="status">Read-only. You can follow this script but not change it.</p>;
}
