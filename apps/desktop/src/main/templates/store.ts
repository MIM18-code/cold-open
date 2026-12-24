// The writer's templates on disk. The renderer sends names, never paths: every name is checked and joined to the one
// folder here, and a link in the folder is never followed. No Electron here, so tests drive it directly.
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import { TEMPLATE_BYTES, templateName, type TemplateEntry, type TemplateWrite } from "../../shared/channels/templates.ts";
import { fileWriter } from "../file-writer.ts";
import { isRealDirectory, openForRead } from "../safe-fs.ts";

const EXTENSION = ".screenplay";
const MAGIC = "SCRNPLY1";
const HEADER_BYTES = 65_536;

/** Whether the file starts like a .screenplay file. Its document is only decoded when a script is made from it. */
function readable(start: Uint8Array, size: number): boolean {
  if (size > TEMPLATE_BYTES || start.length < 13 || new TextDecoder().decode(start.subarray(0, 8)) !== MAGIC) return false;
  const end = 12 + new DataView(start.buffer, start.byteOffset, start.byteLength).getUint32(8, false);
  if (end > start.length || end >= size) return false;
  try {
    const header = JSON.parse(new TextDecoder().decode(start.subarray(12, end))) as { format?: unknown; schema?: unknown } | null;
    return header?.format === 1 && typeof header.schema === "number";
  } catch {
    return false;
  }
}

/** Names that differ only in case or accents' encoding are one file on a Mac, so they are one template here. */
const key = (name: string) => name.normalize("NFC").toLowerCase();
const missing = (name: string) => new Error(`The template “${name}” is no longer there.`);

export class TemplateStore {
  private readonly root: string;
  private readonly write: ReturnType<typeof fileWriter>;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(root: string) {
    this.root = root;
    this.write = fileWriter((path) => dirname(path) === root && isRealDirectory(root));
  }

  /** One change at a time, so two windows cannot both find a name free. */
  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.catch(() => undefined).then(task);
    this.queue = next;
    return next;
  }

  /** The template files, by the name each is stored under. Links, folders and other files are not templates. */
  private async files(): Promise<string[]> {
    if (!isRealDirectory(this.root)) return [];
    return (await readdir(this.root, { withFileTypes: true })).flatMap((entry) => {
      if (!entry.isFile() || !entry.name.endsWith(EXTENSION)) return [];
      const name = entry.name.slice(0, -EXTENSION.length);
      try { return templateName(name) === name.normalize("NFC") ? [name] : []; } catch { return []; }
    });
  }

  private async find(name: string): Promise<string | undefined> {
    return (await this.files()).find((stored) => key(stored) === key(name));
  }

  private path(stored: string): string {
    return join(this.root, stored + EXTENSION);
  }

  async list(): Promise<TemplateEntry[]> {
    const entries = await Promise.all((await this.files()).map(async (name): Promise<TemplateEntry | null> => {
      try {
        const file = await openForRead(this.path(name));
        if (!file) return null;
        try {
          return readable(await file.readFirst(Math.min(HEADER_BYTES, file.info.size)), file.info.size) ? { name } : { name, damaged: true };
        } finally {
          await file.close();
        }
      } catch {
        return { name, damaged: true };
      }
    }));
    return entries.filter((entry) => entry !== null).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  }

  async read(value: unknown): Promise<Uint8Array> {
    const name = templateName(value), stored = await this.find(name);
    const file = stored === undefined ? null : await openForRead(this.path(stored));
    if (!file) throw missing(name);
    try {
      if (!readable(await file.readFirst(Math.min(HEADER_BYTES, file.info.size)), file.info.size)) throw new Error(`The template “${name}” is damaged.`);
      return await file.read(TEMPLATE_BYTES);
    } finally {
      await file.close();
    }
  }

  async save(value: unknown, bytes: unknown, replace: unknown): Promise<TemplateWrite> {
    const name = templateName(value);
    if (!(bytes instanceof Uint8Array)) throw new Error("That is not a screenplay template.");
    if (bytes.length > TEMPLATE_BYTES) throw new Error("This script is too large to save as a template.");
    // Copied, so a caller cannot change what is written after it was checked.
    const data = new Uint8Array(bytes);
    if (!readable(data.subarray(0, HEADER_BYTES), data.length)) throw new Error("That is not a screenplay template.");
    return this.serialize(async () => {
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      if (!isRealDirectory(this.root)) throw new Error("The Templates folder is not a normal folder.");
      const stored = await this.find(name);
      if (stored !== undefined && replace !== true) return "exists";
      await this.write(null, this.path(stored ?? name), data);
      return "saved";
    });
  }

  async rename(from: unknown, to: unknown): Promise<TemplateWrite> {
    const old = templateName(from), name = templateName(to);
    return this.serialize(async () => {
      const stored = await this.find(old);
      if (stored === undefined) throw missing(old);
      const taken = await this.find(name);
      if (taken !== undefined && taken !== stored) return "exists";
      if (stored !== name) await rename(this.path(stored), this.path(name));
      return "saved";
    });
  }

  async remove(value: unknown): Promise<void> {
    const name = templateName(value);
    await this.serialize(async () => {
      const stored = await this.find(name);
      if (stored !== undefined) await rm(this.path(stored));
    });
  }
}
