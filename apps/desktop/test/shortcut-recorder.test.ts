// Recording a shortcut: what a key press becomes, how conflicts and presets change the saved map, and that the app's
// own keys always come back afterwards.
import assert from "node:assert/strict";
import { test } from "node:test";

import { ShortcutRecording } from "../src/main/shortcut-recording.ts";
import type { KeyPress } from "../src/shared/accelerator.ts";
import { matchesKey } from "../src/shared/accelerator.ts";
import { CHANNELS } from "../src/shared/api.ts";
import type { Command } from "../src/renderer/core/app.ts";
import { bindShortcut, elementPreset, keepOwnDualKey, recordedAccelerator, sameShortcut, validateBindings, withElementPreset, WRITERDUET_ELEMENTS, type BindingMap } from "../src/renderer/core/shortcuts.ts";

const press = (key: string, code: string, mods = ""): KeyPress => ({
  key, code, meta: mods.includes("m"), control: mods.includes("c"), alt: mods.includes("a"), shift: mods.includes("s"),
});

test("a press becomes the accelerator that matches it", () => {
  const cases: [KeyPress, string][] = [
    [press("d", "KeyD", "ms"), "CmdOrCtrl+Shift+D"], [press("D", "KeyD", "ms"), "CmdOrCtrl+Shift+D"],
    [press("2", "Digit2", "m"), "CmdOrCtrl+2"], [press("@", "Digit2", "ms"), "CmdOrCtrl+Shift+2"],
    [press("ƒ", "KeyF", "ma"), "CmdOrCtrl+Alt+F"], [press("Dead", "KeyE", "ma"), "CmdOrCtrl+Alt+E"],
    [press("1", "Digit1", "mc"), "Ctrl+Cmd+1"], [press("k", "KeyK", "c"), "Ctrl+K"],
    [press("ArrowUp", "ArrowUp", "ma"), "CmdOrCtrl+Alt+Up"], [press("Enter", "Enter", "m"), "CmdOrCtrl+Enter"],
    [press(" ", "Space", "ms"), "CmdOrCtrl+Shift+Space"], [press("/", "Slash", "m"), "CmdOrCtrl+/"],
    [press("+", "Equal", "ms"), "CmdOrCtrl+Shift+Plus"], [press("F5", "F5"), "F5"], [press("F5", "F5", "s"), "Shift+F5"],
    [press("7", "Numpad7", "m"), "CmdOrCtrl+7"],
    // Dvorak types ";" where QWERTY has Z; a Russian layout types a letter no accelerator can name.
    [press(";", "KeyZ", "m"), "CmdOrCtrl+;"], [press("в", "KeyD", "m"), "CmdOrCtrl+D"],
  ];
  for (const [key, expected] of cases) {
    const got = recordedAccelerator(key, true)!;
    assert.equal(got, expected);
    assert(matchesKey(key, got, true), got);
  }
  assert.equal(recordedAccelerator(press("d", "KeyD", "cs"), false), "CmdOrCtrl+Shift+D");
});

test("modifiers alone keep recording", () => {
  for (const key of ["Meta", "Shift", "Alt", "Control"]) assert.equal(recordedAccelerator(press(key, key, "m"), true), null);
});

test("typing keys, Option letters, unusable keys and the system's own shortcuts are refused", () => {
  for (const key of [press("a", "KeyA"), press("A", "KeyA", "s"), press("å", "KeyA", "a"), press("Enter", "Enter"), press("ArrowUp", "ArrowUp")]) {
    assert.throws(() => recordedAccelerator(key, true), /Include ⌘ or ⌃/);
  }
  assert.throws(() => recordedAccelerator(press("a", "KeyA"), false), /Include Ctrl/);
  for (const key of [press("AudioVolumeUp", "AudioVolumeUp", "m"), press("{", "BracketLeft", "ms"), press("?", "Slash", "ms")]) {
    assert.throws(() => recordedAccelerator(key, true), /can’t be used/);
  }
  assert.throws(() => recordedAccelerator(press("w", "KeyW", "m"), true), /⌘W is reserved for Close Window/);
  assert.throws(() => recordedAccelerator(press("q", "KeyQ", "m"), true), /Quit/);
  assert.throws(() => recordedAccelerator(press("v", "KeyV", "c"), false), /Paste/);
  // The tab command may keep the key it came with.
  assert.throws(() => recordedAccelerator(press("Tab", "Tab", "c"), true), /reserved/);
  assert.equal(recordedAccelerator(press("Tab", "Tab", "c"), true, "Ctrl+Tab"), "Ctrl+Tab");
});

const command = (id: string, accelerator?: string): Command => ({ id, label: id, ...(accelerator ? { accelerator } : {}), run() {} });
const COMMANDS = [command("action", "CmdOrCtrl+2"), command("dialogue", "CmdOrCtrl+5"), command("reports")];
const bound = (result: ReturnType<typeof bindShortcut>): BindingMap => {
  assert("bindings" in result);
  validateBindings(COMMANDS, result.bindings);
  return result.bindings;
};

test("a free shortcut is saved, and going back to the default leaves nothing behind", () => {
  const first = bound(bindShortcut(COMMANDS, {}, "action", "CmdOrCtrl+Shift+9", true));
  assert.deepEqual(first, { action: "CmdOrCtrl+Shift+9" });
  assert.deepEqual(bound(bindShortcut(COMMANDS, first, "action", undefined, true)), {});
  // The same keys written another way are the default too.
  assert.deepEqual(bound(bindShortcut(COMMANDS, first, "action", "Cmd+2", true)), {});
  assert.deepEqual(bound(bindShortcut(COMMANDS, {}, "action", null, true)), { action: null });
  assert.deepEqual(bound(bindShortcut(COMMANDS, { reports: "CmdOrCtrl+Shift+R" }, "reports", null, true)), {});
});

test("a taken shortcut names the other command, and Replace takes it", () => {
  const conflict = bindShortcut(COMMANDS, {}, "reports", "CmdOrCtrl+5", true);
  assert("conflict" in conflict && conflict.conflict.id === "dialogue");
  const replaced = bound(bindShortcut(COMMANDS, {}, "reports", "CmdOrCtrl+5", true, true));
  assert.deepEqual(replaced, { reports: "CmdOrCtrl+5", dialogue: null });
  // Restoring the default that was taken asks as well.
  const restore = bindShortcut(COMMANDS, replaced, "dialogue", undefined, true);
  assert("conflict" in restore && restore.conflict.id === "reports");
  assert.deepEqual(bound(bindShortcut(COMMANDS, replaced, "dialogue", undefined, true, true)), {});
  // A shortcut another command no longer uses is free.
  assert.deepEqual(bound(bindShortcut(COMMANDS, { dialogue: null }, "action", "CmdOrCtrl+5", true)), { dialogue: null, action: "CmdOrCtrl+5" });
});

test("editing one shortcut keeps entries this build does not know", () => {
  const result = bindShortcut(COMMANDS, { "windows.only": "Ctrl+J" }, "action", "CmdOrCtrl+Shift+9", true);
  assert("bindings" in result);
  assert.deepEqual(result.bindings, { "windows.only": "Ctrl+J", action: "CmdOrCtrl+Shift+9" });
});

test("Make Dual Dialogue leaves ⌘D to a command the writer gave it to, and ⌘⌥D belongs to the Dock", () => {
  assert.deepEqual(keepOwnDualKey({ reports: "Command+D" }), { reports: "Command+D", "editor.dualDialogue": null });
  for (const kept of [undefined, {}, { reports: "CmdOrCtrl+Shift+D" }, { "editor.dualDialogue": "CmdOrCtrl+Shift+2", reports: "CmdOrCtrl+D" }]) assert.equal(keepOwnDualKey(kept), kept);
  assert.throws(() => recordedAccelerator(press("∂", "KeyD", "ma"), true), /reserved for hiding the Dock/);
});

test("presets change the element keys only, and Custom means neither", () => {
  const elements = Object.keys(WRITERDUET_ELEMENTS).map((id, i) => command(id, i < 10 ? `CmdOrCtrl+${i}` : undefined));
  const commands = [...elements, command("reports")];
  const mine: BindingMap = { reports: "CmdOrCtrl+Shift+R" };
  assert.equal(elementPreset(commands, mine, true), "finalDraft");
  const duet = withElementPreset(mine, "writerDuet");
  assert.equal(duet.reports, "CmdOrCtrl+Shift+R");
  assert.equal(elementPreset(commands, duet, true), "writerDuet");
  assert.deepEqual(withElementPreset(duet, "finalDraft"), mine);
  assert.equal(elementPreset(commands, { ...duet, "editor.element.action": "CmdOrCtrl+Shift+9" }, true), null);
});

test("shortcuts compare by meaning, and an unreadable one only equals itself", () => {
  assert(sameShortcut("CmdOrCtrl+Alt+Up", "Option+Command+ArrowUp", true));
  assert(sameShortcut(undefined, undefined, true));
  assert(!sameShortcut("CmdOrCtrl+K", undefined, true));
  assert(sameShortcut("nonsense+", "nonsense+", true));
  assert(!sameShortcut("nonsense+", "CmdOrCtrl+K", true));
});

test("the main process gives a window its keys back, once, and never touches a closed one", () => {
  const recording = new ShortcutRecording();
  const calls: string[] = [];
  let destroyed = false;
  const contents = (id: number) => ({ id, isDestroyed: () => destroyed, setIgnoreMenuShortcuts: (ignore: boolean) => void calls.push(`${id}:${ignore}`) });
  recording.start(contents(1));
  recording.start(contents(2));
  assert(recording.active(1) && recording.active(2) && !recording.active(3));
  recording.stop(1); recording.stop(1); recording.stop(3);
  assert(!recording.active(1) && recording.active(2));
  assert.deepEqual(calls, ["1:true", "2:true", "1:false"]);
  destroyed = true;
  recording.stop(2);
  recording.start(contents(4));
  assert(!recording.active(2) && !recording.active(4));
  assert.equal(calls.length, 3);
});

test("the recorder holds the menu back until the keys are let go, and gives it back on blur", async () => {
  const held: unknown[] = [];
  (globalThis as { window?: unknown }).window = { desktop: { platform: "darwin", invoke: async (channel: string, on: unknown) => { assert.equal(channel, CHANNELS.recordShortcut); held.push(on); } } };
  const { beginRecording, captureEscape, endRecording, installRecorder } = await import("../src/renderer/features/writer-preferences/recorder.ts");
  const target = new EventTarget();
  const uninstall = installRecorder(target as Window);
  // Stands for the dialog's own listener, added later on the same target.
  const dialog: string[] = [];
  target.addEventListener("keydown", (event) => dialog.push((event as KeyboardEvent).key), true);
  const send = (type: string, key: string, init: object = {}) => {
    const event = Object.assign(new Event(type, { cancelable: true }), { key, code: "", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, repeat: false, ...init });
    target.dispatchEvent(event);
    return event;
  };
  const seen: string[] = [];
  let cancelled = 0;
  const begin = () => beginRecording({ key: (event) => { seen.push(`${event.type} ${event.key}`); if (event.type === "keydown" && event.key !== "Meta") endRecording(); }, cancelled: () => { cancelled++; } });

  begin();
  assert.deepEqual(held, [true]);
  send("keydown", "Meta", { metaKey: true });
  assert(send("keydown", "p", { metaKey: true }).defaultPrevented);
  // ⌘P is still held: repeats go nowhere, and letting go of Shift is not letting go of ⌘.
  assert(send("keydown", "p", { metaKey: true, repeat: true }).defaultPrevented);
  send("keyup", "Shift", { metaKey: true });
  assert.deepEqual(held, [true]);
  send("keyup", "Meta");
  assert.deepEqual(held, [true, false]);
  assert.deepEqual(seen, ["keydown Meta", "keydown p"]);
  assert.deepEqual(dialog, []);

  // Tab leaves the field instead of being recorded.
  begin();
  assert(!send("keydown", "Tab").defaultPrevented);
  endRecording(true);
  assert.deepEqual(held.splice(0), [true, false, true, false]);

  begin();
  target.dispatchEvent(new Event("blur"));
  assert.equal(cancelled, 1);
  assert.deepEqual(held.splice(0), [true, false]);
  target.dispatchEvent(new Event("blur"));
  assert.equal(cancelled, 1);

  // Escape closes the conflict question, not the dialog; held down, it still does not reach the dialog.
  dialog.length = 0;
  let closed = 0;
  captureEscape(() => { closed++; captureEscape(null); });
  send("keydown", "Escape");
  send("keydown", "Escape", { repeat: true });
  send("keyup", "Escape");
  assert.equal(closed, 1);
  assert.deepEqual(dialog, []);
  send("keydown", "Escape");
  assert.deepEqual(dialog, ["Escape"]);
  held.length = 0;
  begin();
  uninstall();
  assert.deepEqual(held, [true, false]);
});
