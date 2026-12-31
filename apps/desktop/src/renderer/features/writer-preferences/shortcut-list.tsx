// Every command and its shortcut, grouped by menu. Click the keys, or press Return on them, and press the new ones.
// Settings and Help > Keyboard Shortcuts… both show this list.
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from "react";

import { formatAccelerator } from "../../../shared/accelerator.ts";
import { CHANNELS, MENUS, type OpenedFile } from "../../../shared/api.ts";
import { orderMenuSections } from "../../../shared/menu-order.ts";
import { app, type Command } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useApp, useSetting } from "../../core/hooks.ts";
import { desktop, messageBox } from "../../core/platform.ts";
import {
  bindShortcut, elementPreset, heldModifiers, keepOwnDualKey, recordedAccelerator, sameShortcut, validateBindings, withElementPreset,
  type BindingMap, type ElementPreset,
} from "../../core/shortcuts.ts";
import { beginRecording, captureEscape, endRecording } from "./recorder.ts";

const BINDINGS = "keyboard.bindings";
const mac = desktop.platform === "darwin" || (desktop.platform === "browser" && typeof navigator !== "undefined" && navigator.platform.startsWith("Mac"));
const keysOf = (accelerator: string | undefined) => accelerator ? formatAccelerator(accelerator, mac) : "";
const defaults = () => app.features.flatMap((feature) => feature.commands ?? []);

async function save(next: BindingMap): Promise<void> {
  // A map can name a command this build does not have (another platform's); it is kept, and only the rest is checked.
  const commands = defaults(), known = new Set(commands.map((command) => command.id));
  validateBindings(commands, Object.fromEntries(Object.entries(next).filter(([id]) => known.has(id))));
  await app.setSetting(BINDINGS, next);
  app.refreshMenu();
}

/** The commands as the menus list them; the ones without a menu come last. */
function grouped(commands: Command[]): { title: string; commands: Command[] }[] {
  const settings = (command: Command) => mac && command.id === "workspace.settings";
  return [
    { title: "Cold Open", commands: commands.filter(settings) },
    ...MENUS.map((menu) => ({ title: menu as string, commands: orderMenuSections(menu, commands.filter((command) => command.menu === menu && !settings(command))).flat() })),
    { title: "Other", commands: commands.filter((command) => !command.menu) },
  ].filter((group) => group.commands.length);
}

const onControl = (event: ReactMouseEvent) => !!(event.target as HTMLElement).closest("button, .shortcut-note");

type Note = { id: string; text: string; conflict?: { value: string | undefined } };

export function ShortcutList({ autoFocus = false }: { autoFocus?: boolean }) {
  const [saved] = useSetting<unknown>(BINDINGS, null);
  const bindings = (saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {}) as BindingMap;
  const all = useApp((a) => a.commands);
  const original = new Map(defaults().map((command) => [command.id, command.accelerator]));
  const [query, setQuery] = useState("");
  const [current, setCurrent] = useState("");
  const [recording, setRecording] = useState<{ id: string; held: string } | null>(null);
  const [note, setNote] = useState<Note | null>(null);
  const [error, setError] = useState("");
  const list = useRef<HTMLDivElement>(null);

  const words = query.trim().toLowerCase().split(/\s+/);
  const groups = grouped(all.filter((command) => {
    // A command kept out of the palette is listed only for its keys (the palette's own).
    if (command.hidden && !command.accelerator && !original.get(command.id)) return false;
    const text = `${command.menu ?? ""} ${command.label} ${keysOf(command.accelerator)} ${command.accelerator ?? ""}`.toLowerCase();
    return words.every((word) => text.includes(word));
  }));
  const shown = groups.flatMap((group) => group.commands);
  const active = shown.some((command) => command.id === current) ? current : shown[0]?.id;

  const button = (id: string) => [...(list.current?.querySelectorAll<HTMLButtonElement>(".shortcut-keys") ?? [])].find((element) => element.dataset.command === id);
  const fail = (reason: unknown) => setError(errorMessage(reason));
  const attempt = (work: () => Promise<unknown>) => { setError(""); setNote(null); void work().catch(fail); };

  const closeNote = (id: string) => { setNote(null); button(id)?.focus(); };
  const conflictOpen = !!note?.conflict;
  useEffect(() => {
    if (!conflictOpen) return;
    captureEscape(() => closeNote(note!.id));
    return () => captureEscape(null);
  }, [conflictOpen, note]);
  // Closing the dialog, or an error in it, must give the keys back.
  useEffect(() => () => endRecording(true), []);

  /** Set a shortcut: null clears it, undefined restores the default. */
  const bind = async (id: string, value: string | null | undefined, replace = false) => {
    const result = bindShortcut(defaults(), bindings, id, value, mac, replace);
    if ("conflict" in result) {
      const keys = keysOf(value === undefined ? original.get(id) : value ?? undefined);
      setNote({ id, text: `${keys} is used by ${result.conflict.label.replace(/…$/, "")}.`, conflict: { value: value ?? undefined } });
      return;
    }
    await save(result.bindings);
    closeNote(id);
  };

  const cancel = (now = true) => { endRecording(now); setRecording(null); setNote(null); };
  const record = (command: Command) => {
    if (recording?.id === command.id) return cancel();
    setCurrent(command.id); setNote(null); setError("");
    setRecording({ id: command.id, held: "" });
    beginRecording({
      cancelled: () => { setRecording(null); setNote(null); },
      key: (event) => {
        const press = { key: event.key, code: event.code, meta: event.metaKey, control: event.ctrlKey, alt: event.altKey, shift: event.shiftKey, composing: event.isComposing };
        const plain = !press.meta && !press.control && !press.alt && !press.shift;
        if (event.type === "keyup") return setRecording({ id: command.id, held: keysOf([...heldModifiers(press, mac), ""].join("+")) });
        if (plain && event.key === "Escape") return cancel(false);
        const clear = plain && (event.key === "Backspace" || event.key === "Delete");
        let value: string | null = null;
        if (!clear) {
          try { value = recordedAccelerator(press, mac, original.get(command.id)); }
          catch (reason) { setNote({ id: command.id, text: errorMessage(reason) }); return; }
          setNote(null);
          if (!value) return setRecording({ id: command.id, held: keysOf([...heldModifiers(press, mac), ""].join("+")) });
        }
        endRecording();
        setRecording(null);
        void bind(command.id, value).catch(fail);
      },
    });
  };

  const move = (event: ReactKeyboardEvent) => {
    const step = { ArrowDown: 1, ArrowUp: -1, Home: -Infinity, End: Infinity }[event.key];
    if (!step || recording || event.metaKey || event.ctrlKey || event.altKey || !(event.target as HTMLElement).dataset.command) return;
    event.preventDefault();
    const at = shown.findIndex((command) => command.id === (event.target as HTMLElement).dataset.command);
    const next = shown[Math.max(0, Math.min(shown.length - 1, at + step))];
    if (next) { setCurrent(next.id); button(next.id)?.focus(); }
  };

  const exportMap = async () => {
    const path = await desktop.invoke<string | null>(CHANNELS.saveDialog, { title: "Export Keyboard Shortcuts", defaultPath: "screenplay-shortcuts.json", filters: [{ name: "JSON", extensions: ["json"] }] });
    if (path) await desktop.invoke(CHANNELS.writeFile, path, JSON.stringify({ version: 1, bindings }, null, 2));
  };
  const importMap = async () => {
    const [file] = await desktop.invoke<OpenedFile[]>(CHANNELS.openDialog, { title: "Import Keyboard Shortcuts", filters: [{ name: "JSON", extensions: ["json"] }] });
    if (!file) return;
    const invalid = () => new Error("That isn’t a Cold Open shortcuts file (.json).");
    if (file.data.length > 100_000) throw new Error("This shortcuts file is too large.");
    let data: { version?: unknown; bindings?: unknown } | null;
    try { data = JSON.parse(new TextDecoder().decode(file.data)); } catch { throw invalid(); }
    if (!data || typeof data !== "object" || data.version !== 1 || !data.bindings || typeof data.bindings !== "object" || Array.isArray(data.bindings)) throw invalid();
    const imported = keepOwnDualKey(data.bindings) as BindingMap;
    validateBindings(defaults(), imported);
    await save(imported);
  };
  const resetAll = async () => {
    if (await messageBox({ type: "question", message: "Reset all shortcuts to their defaults?", buttons: ["Cancel", "Reset All"], defaultId: 1, cancelId: 0 }) === 1) await save({});
  };
  const preset = elementPreset(defaults(), bindings, mac);

  return <div className="shortcut-settings">
    <input className="input" type="search" autoFocus={autoFocus} aria-label="Search shortcuts" placeholder="Search by command or keys" value={query}
      onChange={(event) => setQuery(event.target.value)}
      onKeyDown={(event) => { if (event.key === "ArrowDown" && active) { event.preventDefault(); button(active)?.focus(); } }} />
    <div className="shortcut-list" ref={list} onKeyDown={move}>
      {groups.map((group) => <section key={group.title} aria-label={group.title}>
        <h3>{group.title}</h3>
        <ul>{group.commands.map((command) => {
          const keys = keysOf(command.accelerator), on = recording?.id === command.id;
          const changed = !on && !sameShortcut(command.accelerator, original.get(command.id), mac);
          const tabIndex = command.id === active ? 0 : -1;
          return <li key={command.id} className={on ? "recording" : undefined}
            // The whole row lights up, so all of it starts the recording. The keys button stays the one control for the keyboard.
            onMouseDown={(event) => { if (!onControl(event)) event.preventDefault(); }}
            onClick={(event) => { if (!on && !onControl(event)) { button(command.id)?.focus(); record(command); } }}>
            <span className="shortcut-name">{command.label}</span>
            {on ? <span className="shortcut-hint" id="shortcut-hint">Esc to cancel, Delete to clear</span> : null}
            {changed ? <button type="button" className="shortcut-reset" tabIndex={tabIndex} aria-label={`Reset ${command.label}`}
              title={`Default: ${keysOf(original.get(command.id)) || "none"}`} onClick={() => { setCurrent(command.id); void bind(command.id, undefined).catch(fail); }}>Reset</button> : null}
            <button type="button" className="shortcut-keys" data-command={command.id} tabIndex={tabIndex} data-empty={!keys && !on}
              aria-label={on ? `Press keys for ${command.label}` : `${command.label}, ${keys || "add shortcut"}`} aria-describedby={on ? "shortcut-hint" : undefined}
              onFocus={() => setCurrent(command.id)} onBlur={() => { if (on) cancel(); }} onClick={() => record(command)}>
              {on ? recording.held || "Press keys" : keys || "Add"}
            </button>
            {note?.id === command.id ? <div className="shortcut-note" role="alert">
              <span>{note.text}</span>
              {note.conflict ? <>
                <button type="button" className="button" autoFocus onClick={() => void bind(command.id, note.conflict!.value, true).catch(fail)}>Replace</button>
                <button type="button" className="button" onClick={() => closeNote(command.id)}>Cancel</button>
              </> : null}
            </div> : null}
          </li>;
        })}</ul>
      </section>)}
      {!groups.length ? <p className="shortcut-none">No matching commands.</p> : null}
    </div>
    {error ? <p className="shortcut-error" role="alert">{error}</p> : null}
    <div className="shortcut-footer">
      <label><span>Element keys</span>
        <select className="input" value={preset ?? "custom"} onChange={(event) => attempt(() => save(withElementPreset(bindings, event.target.value as ElementPreset)))}>
          <option value="finalDraft">Final Draft</option>
          <option value="writerDuet">WriterDuet</option>
          {preset ? null : <option value="custom" disabled>Custom</option>}
        </select>
      </label>
      <button type="button" className="button" onClick={() => attempt(importMap)}>Import…</button>
      <button type="button" className="button" onClick={() => attempt(exportMap)}>Export…</button>
      <button type="button" className="button" disabled={!Object.keys(bindings).length} onClick={() => attempt(resetAll)}>Reset all…</button>
    </div>
  </div>;
}
