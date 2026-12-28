// Local settings, and what the app itself saves while the writer types: writing positions and when notes were last
// seen. Kept apart from context.ts, which needs Electron, so tests can load it.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

import { randomSuffix, replaceFile } from "./safe-fs.ts";

type Values = Record<string, unknown>;
const isPosition = (key: string) => /^(?:workspace\.position\.[0-9a-f]{64}|notes\.since\.[0-9a-f]{32})$/.test(key);
const positionsIn = (values: Values) => Object.fromEntries(Object.entries(values).filter(([key]) => isPosition(key)));

function read(file: string): Values | undefined {
  try {
    const saved: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (saved && typeof saved === "object" && !Array.isArray(saved)) return saved as Values;
  } catch { /* Missing or unreadable preferences. */ }
}

/** User settings are namespaced by feature, including "ai.provider" and "editor.zoom". */
export class Settings {
  // No prototype: a page names keys (settings:set), and "__proto__" on a plain object would swap its prototype, so
  // every lookup, grants.* included, would inherit what the page sent.
  private values: Values;
  private positions?: Values;
  private writingPositions = Promise.resolve();
  private readonly file: string;
  private readonly positionFile: string;
  private readonly listeners = new Set<(key: string, value: unknown) => void>();

  constructor(file: string) {
    this.file = file;
    this.positionFile = join(dirname(file), "workspace-positions.json");
    this.values = Object.assign(Object.create(null), read(file));
    const saved = read(this.positionFile);
    if (saved) this.usePositions(positionsIn(saved));
  }

  get<T = unknown>(key: string): T | undefined {
    const values = this.positions && isPosition(key) ? this.positions : this.values;
    return (Object.hasOwn(values, key) ? values[key] : undefined) as T | undefined;
  }

  all(): Record<string, unknown> {
    return structuredClone({ ...this.values, ...this.positions });
  }

  set(key: string, value: unknown): void | Promise<void> {
    if (isPosition(key)) {
      // A pause in typing saves the caret, and the notes tray writes every minute. A slow disk must not hold up the
      // main process or let a late position write overwrite settings from another window.
      const save = this.writingPositions.then(() => this.savePosition(key, value));
      this.writingPositions = save.catch(() => {});
      return save;
    }
    // Memory changes only once the file has the change: a value JSON cannot hold (a BigInt or a cycle, both of which
    // arrive over IPC) or a failed write would otherwise leave memory ahead of disk, and the bad value would make
    // every later save throw too.
    const next: Record<string, unknown> = Object.assign(Object.create(null), this.values);
    if (value === undefined || value === null) delete next[key];
    else next[key] = value;
    const text = JSON.stringify(next, null, 2);
    mkdirSync(dirname(this.file), { recursive: true });
    const temp = `${this.file}.tmp`;
    writeFileSync(temp, text);
    renameSync(temp, this.file);
    this.values = next;
    for (const listener of this.listeners) listener(key, value);
  }

  private async savePosition(key: string, value: unknown): Promise<void> {
    const next = this.positions ? { ...this.positions } : positionsIn(this.values);
    if (value === undefined || value === null) delete next[key];
    else next[key] = value;
    const text = JSON.stringify(next);
    await mkdir(dirname(this.positionFile), { recursive: true });
    await replaceFile(this.positionFile, `${this.positionFile}.${randomSuffix()}.tmp`, text, 0o600);
    this.usePositions(next);
    for (const listener of this.listeners) listener(key, value);
  }

  private usePositions(positions: Values): void {
    // Older versions kept places in settings.json. Retain them until the separate
    // file is durable, then ignore old entries even when a place has been deleted.
    if (!this.positions) for (const key of Object.keys(this.values)) if (isPosition(key)) delete this.values[key];
    this.positions = positions;
  }

  flushPositions(): Promise<void> { return this.writingPositions; }

  onChange(listener: (key: string, value: unknown) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
