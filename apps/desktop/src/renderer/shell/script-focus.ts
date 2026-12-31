// A Mac button does not take the keyboard when it is clicked, so typing goes on in the script.
import type { MouseEvent } from "react";
import { app } from "../core/app.ts";

/** onMouseDown for a button beside the script: a click leaves the caret where it is. The keyboard can still reach the button. */
export const keepFocus = (event: MouseEvent) => event.preventDefault();

/** The same for every button in a bar. Its fields and menus still take the keyboard. */
export const keepFocusFromButtons = (event: MouseEvent) => { if ((event.target as Element).closest("button")) event.preventDefault(); };

/** Run a command from a button, then give the script the keyboard if the button still has it, whether the command finished or was cancelled. */
export const runFromButton = (button: HTMLElement, commandId: string) => thenScript(button, app.runCommand(commandId));

/** The same for anything else a button starts. */
export async function thenScript(button: HTMLElement, done: Promise<unknown>): Promise<void> {
  await done;
  const active = document.activeElement;
  if (app.ui.view === "script" && !app.ui.modal && (!active || active === document.body || active === button)) app.editor?.focus();
}
