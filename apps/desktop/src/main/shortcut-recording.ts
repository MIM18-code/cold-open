// While a window records a new keyboard shortcut, the keys belong to the recorder: ⌘P must be heard, not print.
// Only that window's keys are affected, and the menu itself keeps working with the mouse. index.ts stops the
// recording when the page says so and whenever the page might not be able to: the window loses focus, reloads,
// crashes or closes.

export interface RecordingContents {
  readonly id: number;
  isDestroyed(): boolean;
  /** Electron: when true, keys the page leaves alone are not handed to the application menu. */
  setIgnoreMenuShortcuts(ignore: boolean): void;
}

export class ShortcutRecording {
  private readonly windows = new Map<number, RecordingContents>();

  start(contents: RecordingContents): void {
    if (contents.isDestroyed()) return;
    this.windows.set(contents.id, contents);
    contents.setIgnoreMenuShortcuts(true);
  }

  stop(id: number): void {
    const contents = this.windows.get(id);
    if (!this.windows.delete(id) || contents!.isDestroyed()) return;
    contents!.setIgnoreMenuShortcuts(false);
  }

  active(id: number): boolean {
    return this.windows.has(id);
  }
}
