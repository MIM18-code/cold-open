import { formatAccelerator, matchesKey, type KeyPress } from "../../shared/accelerator.ts";
import type { Command } from "./app.ts";
export type BindingMap = Record<string, string | null>;
const cache = new WeakMap<Command, { value: string | undefined; command: Command }>();
export function resolveCommands(commands: Command[], raw: unknown): Command[] {
  const bindings = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as BindingMap : {};
  return commands.map((command) => {
    if (!Object.prototype.hasOwnProperty.call(bindings,command.id)) return command;
    const bound = bindings[command.id];
    if (bound !== null && (typeof bound !== "string" || bound.length > 80)) return command;
    const value = bound || undefined;
    const previous = cache.get(command);
    if (previous && previous.value === value) return previous.command;
    const resolved = { ...command, accelerator: value };
    cache.set(command,{value,command:resolved}); return resolved;
  });
}
export function canonicalBinding(value: string, mac = true): string {
  const parts=value.trim().split("+");let key=parts.pop()!;
  if(!key&&parts.at(-1)===""){parts.pop();key="Plus";}
  const aliases:Record<string,string>={command:"cmd",meta:"cmd",super:"cmd",control:"ctrl",option:"alt",cmdorctrl:mac?"cmd":"ctrl",commandorcontrol:mac?"cmd":"ctrl"};
  const mods=parts.map((m)=>aliases[m.toLowerCase()]??m.toLowerCase());
  if(mods.some((m)=>!["cmd","ctrl","alt","shift"].includes(m))||new Set(mods).size!==mods.length)throw new Error("Use Command, Control, Option, or Shift with another key.");
  key=({return:"enter",escape:"esc",arrowup:"up",arrowdown:"down",arrowleft:"left",arrowright:"right"} as Record<string,string>)[key.toLowerCase()]??key.toLowerCase();
  if(!/^(?:[a-z0-9=\-\[\]\/.,;'\\]|f(?:[1-9]|1[0-9]|2[0-4])|up|down|left|right|enter|tab|space|backspace|delete|home|end|pageup|pagedown|esc|plus)$/.test(key))throw new Error("Choose a letter, number, function key, or navigation key.");
  if(!mods.includes("cmd")&&!mods.includes("ctrl")&&!/^f\d+$/.test(key))throw new Error("Use Command or Control so the shortcut does not replace typing, accent entry or normal navigation.");
  return [...["cmd","ctrl","alt","shift"].filter((m)=>mods.includes(m)),key].join("+");
}
export function validateBindings(commands: Command[], bindings: BindingMap): void {
  const ids=new Set(commands.map((c)=>c.id));
  for(const [id,value] of Object.entries(bindings)){
    if(!ids.has(id))throw new Error(`Unknown command: ${id}`);
    if(value!==null&&typeof value!=="string")throw new Error("Each shortcut in the file must be a key combination or empty.");
    if(value){const key=canonicalBinding(value);if(["cmd+c","cmd+x","cmd+v","cmd+a","cmd+q","cmd+tab","ctrl+tab"].includes(key)&&commands.find((c)=>c.id===id)?.accelerator!==value)throw new Error("That shortcut is reserved for standard editing or window navigation.");}
  }
  const keys=new Map<string,Command>();
  for(const command of resolveCommands(commands,bindings)){
    if(!command.accelerator)continue;
    const key=canonicalBinding(command.accelerator);
    const prior=keys.get(key);
    if(prior&&prior.id!==command.id)throw new Error(`${prior.label} and ${command.label} use the same shortcut. Clear one first.`);
    keys.set(key,command);
  }
}
/** ⌘D became the default for Make Dual Dialogue in beta 50. A writer who had given it to another command keeps it there. */
export function keepOwnDualKey(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || "editor.dualDialogue" in raw) return raw;
  return Object.values(raw as BindingMap).some((value) => sameShortcut(value ?? undefined, "CmdOrCtrl+D", true)) ? { ...raw, "editor.dualDialogue": null } : raw;
}
/** WriterDuet's documented element subset only; unrelated application commands are unchanged. */
export const WRITERDUET_ELEMENTS: BindingMap = {
  "editor.element.sceneHeading":"CmdOrCtrl+1","editor.element.action":"CmdOrCtrl+2","editor.element.character":"CmdOrCtrl+3",
  "editor.element.parenthetical":"CmdOrCtrl+4","editor.element.dialogue":"CmdOrCtrl+5","editor.element.transition":"CmdOrCtrl+6",
  "editor.element.shot":"CmdOrCtrl+7","editor.element.general":"CmdOrCtrl+8","editor.element.note":"CmdOrCtrl+9",
  "editor.element.section":"CmdOrCtrl+0","editor.element.castList":null,"editor.element.lyrics":null,
};

const MODIFIER_KEYS = new Set(["Meta", "Control", "Alt", "Shift", "CapsLock", "Fn", "FnLock"]);
const NAMED_KEYS: Record<string, string> = {
  " ": "Space", "+": "Plus", ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right", Escape: "Esc",
};
const CODE_KEYS: Record<string, string> = { Equal: "=", Minus: "-", Comma: ",", Semicolon: ";", Period: ".", Slash: "/" };

/** Keys the system and the menus' standard items own, by canonicalBinding. A saved map may still hold one. */
const FIXED_MAC: Record<string, string> = {
  "cmd+c": "Copy", "cmd+x": "Cut", "cmd+v": "Paste", "cmd+a": "Select All", "cmd+alt+shift+v": "Paste and Match Style",
  "cmd+q": "Quit", "cmd+w": "Close Window", "cmd+m": "Minimize", "cmd+h": "Hide", "cmd+alt+h": "Hide Others",
  "cmd+alt+d": "hiding the Dock",
  "cmd+shift+n": "New Window", "cmd+ctrl+f": "Full Screen", "cmd+alt+i": "Developer Tools", "cmd+tab": "switching apps", "ctrl+tab": "switching tabs",
};
const FIXED_OTHER: Record<string, string> = {
  "ctrl+c": "Copy", "ctrl+x": "Cut", "ctrl+v": "Paste", "ctrl+a": "Select All", "ctrl+shift+v": "Paste and Match Style",
  "ctrl+q": "Quit", "ctrl+w": "Close Window", "ctrl+m": "Minimize", "ctrl+shift+n": "New Window", "ctrl+shift+i": "Developer Tools", "ctrl+tab": "switching tabs",
};

/** The modifiers held, as an accelerator prefix in the order the app writes them. */
export function heldModifiers(press: Pick<KeyPress, "meta" | "control" | "alt" | "shift">, mac: boolean): string[] {
  const main = !mac ? (press.control ? ["CmdOrCtrl"] : [])
    : press.control ? ["Ctrl", ...(press.meta ? ["Cmd"] : [])] : press.meta ? ["CmdOrCtrl"] : [];
  return [...main, ...(press.alt ? ["Alt"] : []), ...(press.shift ? ["Shift"] : [])];
}

/**
 * The accelerator for a key press while recording a shortcut, or null while only modifiers are down. Throws with the
 * reason when the press cannot be a shortcut. What it returns always matches the press it came from.
 */
export function recordedAccelerator(press: KeyPress, mac: boolean, own?: string): string | null {
  if (MODIFIER_KEYS.has(press.key)) return null;
  // Option and Shift change the character (Option+F types "ƒ", Shift+1 types "!"), so those go by the key's position,
  // as matchesKey does.
  const physical = CODE_KEYS[press.code] ?? press.code.replace(/^(Key|Digit|Numpad)(?=.$)/, "");
  const key = NAMED_KEYS[press.key]
    ?? (/^[a-z0-9]$/i.test(press.key) ? press.key.toUpperCase()
      : /^[!-~]$/.test(press.key) && !/^(Digit|Numpad)/.test(press.code) ? press.key
      : press.key.length > 1 && press.key !== "Dead" && press.key !== "Process" ? press.key : physical);
  const accelerator = [...heldModifiers(press, mac), key].join("+");
  const include = mac ? "Include ⌘ or ⌃." : "Include Ctrl.";
  if (!press.control && !(mac && press.meta) && !/^F\d+$/.test(key)) throw new Error(include);
  let canonical: string;
  try { canonical = canonicalBinding(accelerator, mac); } catch { throw new Error("That key can’t be used in a shortcut."); }
  if (!matchesKey(press, accelerator, mac)) throw new Error("That combination can’t be used. Try a letter or number.");
  const fixed = (mac ? FIXED_MAC : FIXED_OTHER)[canonical];
  if (fixed && !(own && canonicalBinding(own, mac) === canonical)) throw new Error(`${formatAccelerator(accelerator, mac)} is reserved for ${fixed}.`);
  return accelerator;
}

/** Whether two accelerators are the same keys, however they are written. An unreadable one equals only itself. */
export function sameShortcut(a: string | undefined, b: string | undefined, mac: boolean): boolean {
  if (!a || !b) return !a && !b;
  try { return canonicalBinding(a, mac) === canonicalBinding(b, mac); } catch { return a === b; }
}

/**
 * Give a command a shortcut (null for none, undefined for its default). When another command has it, that command is
 * returned instead, unless `replace` takes it away. `commands` are the features' own, before any bindings.
 */
export function bindShortcut(commands: Command[], bindings: BindingMap, id: string, value: string | null | undefined, mac: boolean, replace = false):
  { bindings: BindingMap } | { conflict: Command } {
  const original = new Map(commands.map((command) => [command.id, command.accelerator]));
  const next = { ...bindings };
  const set = (command: string, accelerator: string | undefined) => {
    // The default is stored as nothing at all, so it follows the app if a later version changes it.
    if (sameShortcut(accelerator, original.get(command), mac)) delete next[command];
    else next[command] = accelerator ?? null;
  };
  const wanted = value === undefined ? original.get(id) : value ?? undefined;
  set(id, wanted);
  if (wanted) for (const other of resolveCommands(commands, next)) {
    if (other.id === id || !other.accelerator || !sameShortcut(other.accelerator, wanted, mac)) continue;
    if (!replace) return { conflict: other };
    set(other.id, undefined);
  }
  return { bindings: next };
}

export type ElementPreset = "finalDraft" | "writerDuet";
/** The element keys as Final Draft (the defaults) or WriterDuet has them. Other commands keep their shortcuts. */
export function withElementPreset(bindings: BindingMap, preset: ElementPreset): BindingMap {
  const next = { ...bindings };
  for (const id of Object.keys(WRITERDUET_ELEMENTS)) delete next[id];
  return preset === "writerDuet" ? { ...next, ...WRITERDUET_ELEMENTS } : next;
}
/** Which preset the element keys match now, or null when the writer has changed one. */
export function elementPreset(commands: Command[], bindings: BindingMap, mac: boolean): ElementPreset | null {
  const keys = (map: BindingMap) => new Map(resolveCommands(commands, map).map((command) => [command.id, command.accelerator]));
  const now = keys(bindings);
  return (["finalDraft", "writerDuet"] as const).find((preset) => {
    const expected = keys(withElementPreset({}, preset));
    return Object.keys(WRITERDUET_ELEMENTS).every((id) => sameShortcut(now.get(id), expected.get(id), mac));
  }) ?? null;
}
