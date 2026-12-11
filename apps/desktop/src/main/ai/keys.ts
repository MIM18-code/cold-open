// API keys, encrypted at rest and never handed to the renderer. The cipher is Electron's safeStorage in the app
// (the macOS keychain holds its key) and a stand-in in tests.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { KEYED_PROVIDERS, type KeyedProvider } from "../../shared/channels/ai.ts";

/** Electron's asynchronous safeStorage in the app. The synchronous calls are deprecated in Electron 45 and removed in 46. */
export interface Cipher {
  /** In the app this reads the macOS keychain, which can wait on a password prompt. Ask only when a secret is about to be encrypted or decrypted. */
  available(): Promise<boolean>;
  encrypt(text: string): Promise<Buffer>;
  /** `stale` means the key that sealed the data has been replaced, so the caller should encrypt the text again. */
  decrypt(data: Buffer): Promise<{ text: string; stale: boolean }>;
}

/**
 * A key is saved but could not be opened: the keychain refused, or the stored bytes did not decrypt. The message is
 * fixed text, so neither the key nor its ciphertext can reach a log or the writer.
 */
export class KeyUnlockError extends Error {
  constructor() {
    super(process.platform === "win32" ? "Could not unlock the saved API key. Paste the key again in Settings > AI." : "Could not unlock the saved API key. Check that the login keychain is unlocked, or paste the key again in Settings > AI.");
    this.name = "KeyUnlockError";
  }
}

export function isKeyedProvider(value: unknown): value is KeyedProvider {
  return (KEYED_PROVIDERS as readonly string[]).includes(value as string);
}

export class KeyStore {
  private readonly file: string;
  private readonly cipher: Cipher;
  private usable: boolean | undefined;
  /** Providers whose saved key failed to open on the last try, for status. Cleared by a good read, a save or a clear. */
  private readonly unlockFailed = new Set<KeyedProvider>();
  /** Saves, clears and re-seals run one at a time in call order, so a slow encryption can't land after a later change. */
  private queue: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(file: string, cipher: Cipher) {
    this.file = file;
    this.cipher = cipher;
  }

  /** For status checks: the last answer, without asking the keychain again. Saving a key asks. */
  get encryption(): boolean {
    return this.usable ?? true;
  }

  /** A keychain check that throws counts as "can't encrypt". */
  private async canEncrypt(): Promise<boolean> {
    return (this.usable = await this.cipher.available().catch(() => false));
  }

  private read(): Record<string, string> {
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8"));
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  private write(values: Record<string, string>): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const temp = `${this.file}.tmp`;
    writeFileSync(temp, JSON.stringify(values), { mode: 0o600 });
    renameSync(temp, this.file);
  }

  has(provider: KeyedProvider): boolean {
    return typeof this.read()[provider] === "string";
  }

  /** For status: the saved key failed to open on the last try. Answers without asking the keychain. */
  locked(provider: KeyedProvider): boolean {
    return this.unlockFailed.has(provider) && this.has(provider);
  }

  /**
   * For the main process only, when it builds a request. Undefined only when no key is saved; a saved key that
   * can't be opened throws KeyUnlockError.
   */
  async get(provider: KeyedProvider): Promise<string | undefined> {
    const stored = this.read()[provider];
    if (typeof stored !== "string") return undefined;
    let opened: { text: string; stale: boolean };
    try {
      if (!(await this.canEncrypt())) throw new KeyUnlockError();
      const sealed = Buffer.from(stored, "base64");
      // Electron opens an empty ciphertext as an empty string, and set() never saves an empty key, so either is damage.
      if (!sealed.length) throw new KeyUnlockError();
      opened = await this.cipher.decrypt(sealed);
      if (!opened.text) throw new KeyUnlockError();
    } catch {
      // The cause is dropped on purpose: Electron's message can quote what it was given.
      this.unlockFailed.add(provider);
      throw new KeyUnlockError();
    }
    this.unlockFailed.delete(provider);
    // Sealed with a key the keychain has since replaced: seal it again, unless the key changed meanwhile. The key
    // was read either way, so a failed re-seal only means trying again next time.
    if (opened.stale) {
      // Queued behind any save or clear, and only if the stored seal is still the one that was opened.
      void this.enqueue(async () => {
        if (this.read()[provider] !== stored) return;
        const sealed = (await this.cipher.encrypt(opened.text)).toString("base64");
        if (this.read()[provider] === stored) this.write({ ...this.read(), [provider]: sealed });
      }).catch(() => { /* kept as it was */ });
    }
    return opened.text;
  }

  /** Runs `task` after every save, clear and re-seal asked for before it. */
  private enqueue(task: () => Promise<void>): Promise<void> {
    if (this.closed) return Promise.reject(new Error("Cold Open is quitting, so the key was not changed."));
    const done = this.queue.then(task);
    this.queue = done.catch(() => undefined);
    return done;
  }

  /** Resolves once every save, clear and re-seal asked for so far has finished. */
  settled(): Promise<void> {
    return this.queue;
  }

  /** For quit: refuses further changes and resolves once the pending ones are on disk. */
  close(): Promise<void> {
    this.closed = true;
    return this.queue;
  }

  async set(provider: KeyedProvider, key: string): Promise<void> {
    const trimmed = key.trim();
    if (!trimmed) throw new Error("Paste the key first.");
    if (/\s/.test(trimmed)) throw new Error("A key has no spaces. Check what was pasted.");
    return this.enqueue(async () => {
      if (!(await this.canEncrypt())) throw new Error("This Mac can't encrypt the key, so it was not saved.");
      let sealed: string;
      // Electron's message is not passed on: it could quote what it was given.
      try { sealed = (await this.cipher.encrypt(trimmed)).toString("base64"); }
      catch { throw new Error(process.platform === "win32" ? "Windows could not encrypt the key. It was not saved." : "This Mac could not encrypt the key, so it was not saved. Check that the login keychain is unlocked."); }
      this.write({ ...this.read(), [provider]: sealed });
      this.unlockFailed.delete(provider);
    });
  }

  clear(provider: KeyedProvider): Promise<void> {
    return this.enqueue(async () => {
      const values = this.read();
      delete values[provider];
      this.write(values);
      this.unlockFailed.delete(provider);
    });
  }
}
