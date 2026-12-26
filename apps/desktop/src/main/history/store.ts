import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { AUTOMATIC_LABEL, HISTORY_LIMITS, type HistoryEntry, type HistoryRecord } from "../../shared/channels/history.ts";
import { isRealDirectory, openForRead, replaceFile, writeNewFile } from "../safe-fs.ts";

const validId = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9_-]{12,80}$/.test(value);
const sha = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
type StoredEntry = HistoryEntry & { stateHash: string };
const validExports = (value: unknown): boolean => value === undefined || Array.isArray(value) && value.length <= HISTORY_LIMITS.exports
  && value.every((e) => !!e && typeof e.name === "string" && e.name.length <= 120 && Number.isFinite(Date.parse(e.at)));
interface Index { version: 1; entries: StoredEntry[]; }

/** No caller-supplied path ever reaches the file system. Keys and entry IDs are opaque identifiers. */
export class HistoryStore {
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly root: string;
  constructor(root: string) { this.root = root; }
  private async folder(key: string): Promise<string> {
    if (!validId(key)) throw new Error("Invalid document history identifier.");
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    if (!isRealDirectory(this.root)) throw new Error("The Draft History folder is not a normal folder.");
    const path = join(this.root, key);
    await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    if (!isRealDirectory(path)) throw new Error("This script's Draft History folder is not a normal folder.");
    return path;
  }
  private async bytes(path: string, limit: number): Promise<Uint8Array | null> {
    const file = await openForRead(path);
    if (!file) return null;
    try {
      if (file.info.size > limit) throw new Error("A Draft History file exceeds the storage limit.");
      return await file.read(limit);
    } finally { await file.close(); }
  }
  private async index(folder: string): Promise<Index> {
    const bytes = await this.bytes(join(folder, "index.json"), 256_000);
    if (!bytes) return { version: 1, entries: [] };
    const value = JSON.parse(new TextDecoder().decode(bytes)) as Index;
    if (!value || value.version !== 1 || !Array.isArray(value.entries) || value.entries.length > HISTORY_LIMITS.entries || value.entries.some((e) =>
      !e || !validId(e.id) || typeof e.label !== "string" || e.label.length > 160 || !Number.isFinite(Date.parse(e.at)) ||
      !Number.isInteger(e.bytes) || e.bytes < 12 || e.bytes > HISTORY_LIMITS.snapshotBytes || typeof e.named !== "boolean" || !validExports(e.exports) ||
      !/^[a-f0-9]{64}$/.test(e.hash) || !/^[a-f0-9]{64}$/.test(e.stateHash))) {
      throw new Error("Draft History's list is damaged. Existing versions have been left untouched.");
    }
    return value;
  }
  private async persist(folder: string, index: Index): Promise<void> {
    await replaceFile(join(folder, "index.json"), join(folder, `index-${randomUUID()}.tmp`), JSON.stringify(index), 0o600);
  }
  private serialize<T>(key: string, task: () => Promise<T>): Promise<T> {
    const pending = (this.queues.get(key) ?? Promise.resolve()).catch(() => undefined).then(task);
    this.queues.set(key, pending);
    void pending.finally(() => { if (this.queues.get(key) === pending) this.queues.delete(key); }).catch(() => undefined);
    return pending;
  }
  async list(key: string): Promise<HistoryEntry[]> {
    await this.queues.get(key)?.catch(() => undefined);
    // A script with no history yet has no folder, and looking must not make one.
    if (validId(key) && !existsSync(join(this.root, key))) return [];
    return (await this.index(await this.folder(key))).entries.map(({ stateHash: _, ...entry }) => entry);
  }
  async record(request: HistoryRecord): Promise<HistoryEntry> {
    if (!request || !validId(request.documentId) || typeof request.label !== "string" || request.label.length > 160 || typeof request.named !== "boolean" ||
      (request.exported !== undefined && typeof request.exported !== "string") || !(request.data instanceof Uint8Array) || request.data.length < 13) throw new Error("Invalid or oversized history version.");
    if (request.data.length > HISTORY_LIMITS.snapshotBytes) throw new Error("Draft History can keep versions up to 32 MiB. Save a separate Cold Open copy of this draft.");
    const data = new Uint8Array(request.data); // Never observe a caller mutating an in-flight snapshot.
    if (new TextDecoder().decode(data.subarray(0, 8)) !== "SCRNPLY1") throw new Error("Draft History accepts Cold Open files only.");
    const end = 12 + new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(8, false);
    if (end >= data.length) throw new Error("The version header is invalid.");
    const header = JSON.parse(new TextDecoder().decode(data.subarray(12, end)));
    // The base64 record grows with edits. Keep the metadata limit for everything else
    // and the snapshot limit above for the whole file, including the record.
    const edits = typeof header?.localEdits === "string" ? header.localEdits.length : 0;
    if (end - 12 - edits > 65_536 || header?.format !== 1 || typeof header.schema !== "number") {
      throw new Error("The version header is invalid.");
    }
    const exported = request.exported?.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 120);
    // The state hash is for spotting an unchanged draft here; like list, the renderer gets the entry without it.
    return this.serialize(request.documentId, async (): Promise<StoredEntry> => {
      const folder = await this.folder(request.documentId), index = await this.index(folder);
      const stateHash = sha(data.subarray(end));
      const made = exported ? [{ name: exported, at: new Date().toISOString() }] : [], latest = index.entries[0];
      if (!request.named && latest?.stateHash === stateHash) {
        if (!made.length) return latest;
        // The version is already here, so the export costs a line in the index and no storage.
        const entry = { ...latest, exports: [...made, ...latest.exports ?? []].slice(0, HISTORY_LIMITS.exports) };
        await this.persist(folder, { version: 1, entries: [entry, ...index.entries.slice(1)] });
        return entry;
      }
      if (request.named && index.entries.filter((e) => e.named).length >= HISTORY_LIMITS.named) throw new Error("Twenty named versions are already kept. Remove an unwanted named version before saving another.");
      const entry: StoredEntry = { id: randomUUID(), at: new Date().toISOString(), label: request.label.trim() || AUTOMATIC_LABEL, named: request.named, bytes: data.length, hash: sha(data), stateHash, ...(made.length ? { exports: made } : {}) };
      const entries = [entry, ...index.entries], removed: StoredEntry[] = [];
      // An hour of writing can fill the list with automatic versions, so the last few that were sent out go after those.
      const sent = new Set(entries.filter((e) => e.exports?.length).slice(0, HISTORY_LIMITS.exported));
      const oldest = (spare: (e: StoredEntry) => boolean) => { let at = entries.length - 1; while (at > 0 && !spare(entries[at]!)) at--; return at; };
      let total = entries.reduce((n, e) => n + e.bytes, 0);
      while (entries.length > HISTORY_LIMITS.entries || total > HISTORY_LIMITS.documentBytes) {
        const at = oldest((e) => !e.named && !sent.has(e)) || oldest((e) => !e.named);
        if (at === 0) throw new Error("Named versions fill Draft History's storage limit. Remove an unwanted named version first.");
        const [old] = entries.splice(at, 1); total -= old!.bytes; removed.push(old!);
      }
      await writeNewFile(join(folder, `${entry.id}.screenplay`), data, 0o600);
      try { await this.persist(folder, { version: 1, entries }); }
      catch (error) { await rm(join(folder, `${entry.id}.screenplay`), { force: true }); throw error; }
      // Publish the safe index before removing only obsolete automatic snapshots.
      for (const old of removed) await rm(join(folder, `${old.id}.screenplay`), { force: true }).catch(() => undefined);
      return entry;
    }).then(({ stateHash: _, ...entry }) => entry);
  }
  async read(key: string, id: string): Promise<Uint8Array> {
    if (!validId(id)) throw new Error("Invalid version identifier.");
    // In the queue, so a record that prunes or a removal cannot take the file between the index and the file read.
    return this.serialize(key, async () => {
      const folder = await this.folder(key), entry = (await this.index(folder)).entries.find((e) => e.id === id);
      if (!entry) throw new Error("This version is no longer in Draft History.");
      const data = await this.bytes(join(folder, `${id}.screenplay`), HISTORY_LIMITS.snapshotBytes);
      if (!data || data.length !== entry.bytes || sha(data) !== entry.hash) throw new Error("This saved version is damaged. Your current draft was not changed.");
      return data;
    });
  }
  async remove(key: string, id: string): Promise<void> {
    if (!validId(id)) throw new Error("Invalid version identifier.");
    return this.serialize(key, async () => {
      const folder = await this.folder(key), index = await this.index(folder);
      if (!index.entries.some((e) => e.id === id)) return;
      await this.persist(folder, { version: 1, entries: index.entries.filter((e) => e.id !== id) });
      await rm(join(folder, `${id}.screenplay`), { force: true });
    });
  }
}
