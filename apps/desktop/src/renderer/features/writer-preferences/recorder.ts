// The keyboard while a new shortcut is being recorded. Keys go to the recorder alone: not to the dialog around it
// (Escape would close it), not to the app's commands, and not to the menu, which the main process holds back
// (src/main/shortcut-recording.ts) between begin and the end sent from here.
import { CHANNELS } from "../../../shared/api.ts";
import { desktop } from "../../core/platform.ts";

export interface RecorderHandlers {
  /** A key went down (repeats are left out) or up. */
  key(event: KeyboardEvent): void;
  /** The recording ended from outside: the window lost focus. */
  cancelled(): void;
}

let recording: RecorderHandlers | null = null;
let onEscape: (() => void) | null = null;
// The keys that ended the recording are still down. Holding ⌘P a moment too long must not print, so repeats are
// swallowed and the menu stays held back until they are let go.
let settling = false;

const hold = (on: boolean) => void desktop.invoke(CHANNELS.recordShortcut, on).catch(() => undefined);
const swallow = (event: Event) => { event.preventDefault(); event.stopImmediatePropagation(); };

function release(): void {
  settling = false;
  hold(false);
}

export function beginRecording(handlers: RecorderHandlers): void {
  recording = handlers;
  settling = false;
  hold(true);
}

/** End it. `now` for an end that no key press caused. */
export function endRecording(now = false): void {
  if (recording) {
    recording = null;
    settling = true;
  }
  if (settling && now) release();
}

/** Take Escape before the dialog does, while there is something smaller to close. */
export function captureEscape(handler: (() => void) | null): void {
  onEscape = handler;
}

/** Listen for the life of the window. Installed at startup, so it hears a key before any dialog's own listener. */
export function installRecorder(target: Window = window): () => void {
  const down = (event: KeyboardEvent) => {
    if (recording) {
      // Tab leaves the field, as it does everywhere else.
      if (event.key === "Tab" && !event.metaKey && !event.ctrlKey && !event.altKey) return;
      swallow(event);
      if (!event.repeat) recording.key(event);
    } else if (settling) {
      if (event.repeat) swallow(event);
      else release();
    } else if (onEscape && event.key === "Escape") {
      swallow(event);
      settling = true;
      onEscape();
    }
  };
  const up = (event: KeyboardEvent) => {
    if (recording) recording.key(event);
    // macOS sends no keyup for a letter let go while ⌘ is down, so wait for ⌘ itself.
    else if (settling && !event.metaKey && !event.ctrlKey) release();
  };
  const blur = () => {
    const current = recording;
    endRecording(true);
    current?.cancelled();
  };
  target.addEventListener("keydown", down, true);
  target.addEventListener("keyup", up, true);
  target.addEventListener("blur", blur);
  return () => {
    endRecording(true);
    target.removeEventListener("keydown", down, true);
    target.removeEventListener("keyup", up, true);
    target.removeEventListener("blur", blur);
  };
}
