// macOS spelling and grammar. Spelling is checked in the renderer (webFrame); adding words needs the session. Grammar
// comes from native/grammar-helper, one long-lived process started by the first script that asks.
import type { GrammarReading } from "@screenplay/engine";
import { app, Menu } from "electron";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { GRAMMAR_BATCH, GRAMMAR_CHARS, type GrammarReply, type MarkMenuItem, PROOFREAD } from "../../shared/channels/proofread.ts";
import type { ServiceContext } from "../context.ts";

const ANSWER_MS = 20_000;
/** A helper that keeps dying is left alone until the app restarts. Spelling and the other checks don't need it. */
const MAX_FAILURES = 3;
/** Each window waits for one answer before it asks again. */
const MAX_WAITING = 32;

const isReadings = (value: unknown, count: number): value is GrammarReading[] => Array.isArray(value) && value.length === count
  && value.every((reading) => Array.isArray(reading?.issues) && reading.issues.every((issue: unknown) => { const { from, to, fixes } = (issue ?? {}) as Record<string, unknown>; return typeof from === "number" && typeof to === "number" && Array.isArray(fixes) && fixes.every((fix) => typeof fix === "string"); })
    && Array.isArray(reading.words) && reading.words.every((word: unknown) => Array.isArray(word) && typeof word[0] === "number" && typeof word[1] === "number" && typeof word[2] === "string" && typeof word[3] === "string"));

export class GrammarHelper {
  private readonly binary: string;
  private readonly answerMs: number;
  private child: ChildProcessWithoutNullStreams | null = null;
  private next = 1;
  private failures = 0;
  private readonly waiting = new Map<number, { count: number; resolve: (reply: GrammarReply) => void; timer: ReturnType<typeof setTimeout> }>();

  constructor(binary: string, answerMs = ANSWER_MS) {
    this.binary = binary;
    this.answerMs = answerMs;
  }

  check(texts: string[]): Promise<GrammarReply> {
    if (this.failures >= MAX_FAILURES) return Promise.resolve(null);
    if (this.waiting.size >= MAX_WAITING) return Promise.resolve("retry");
    const child = this.child ?? this.start(), id = this.next++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.stop(child, true), this.answerMs);
      timer.unref?.();
      this.waiting.set(id, { count: texts.length, resolve, timer });
      child.stdin.write(`${JSON.stringify({ id, texts })}\n`);
    });
  }

  private start(): ChildProcessWithoutNullStreams {
    const child = spawn(this.binary, [], { stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    createInterface({ input: child.stdout }).on("line", (line) => {
      let reply: { id: number; results: unknown };
      try { reply = JSON.parse(line); } catch { return; }
      const waiter = this.waiting.get(reply?.id);
      if (!waiter) return;
      if (!isReadings(reply.results, waiter.count)) return this.stop(child, true);
      this.waiting.delete(reply.id);
      clearTimeout(waiter.timer);
      this.failures = 0;
      waiter.resolve(reply.results);
    });
    child.on("error", () => this.stop(child, true));
    child.on("exit", () => this.stop(child, true));
    child.stdin.on("error", () => undefined);
    child.stderr.resume();
    return child;
  }

  private stop(child: ChildProcessWithoutNullStreams, failed: boolean): void {
    if (this.child !== child) return;
    this.child = null;
    if (failed) this.failures++;
    for (const { resolve, timer } of this.waiting.values()) { clearTimeout(timer); resolve(this.failures >= MAX_FAILURES ? null : "retry"); }
    this.waiting.clear();
    child.kill("SIGKILL");
  }

  close(): void {
    if (this.child) this.stop(this.child, false);
  }
}

export function grammarHelperPath(packaged: boolean, resources: string, repo: string): string | null {
  const path = packaged ? join(resources, "grammar-helper") : join(repo, "native/grammar-helper/build/grammar-helper");
  return existsSync(path) ? path : null;
}

export function register(ctx: ServiceContext): void {
  ctx.handle(PROOFREAD.addWord, (event, word: string) => {
    if (typeof word === "string" && word.length < 64) event.sender.session.addWordToSpellCheckerDictionary(word);
  });

  const path = process.platform === "darwin" ? grammarHelperPath(app.isPackaged, process.resourcesPath, ctx.paths.repoRoot) : null;
  const helper = path ? new GrammarHelper(path) : null;
  ctx.onQuit(() => helper?.close());
  ctx.handle(PROOFREAD.grammar, (_event, texts: unknown): Promise<GrammarReply> | null => {
    if (!Array.isArray(texts) || texts.length > GRAMMAR_BATCH || !texts.every((text) => typeof text === "string" && text.length <= GRAMMAR_CHARS)) throw new Error("Invalid grammar request.");
    return helper ? helper.check(texts) : null;
  });

  ctx.handle(PROOFREAD.menu, (event, items: MarkMenuItem[]) => {
    const window = ctx.windowOf(event.sender), contents = event.sender;
    if (!window || !Array.isArray(items)) return null;
    return new Promise<string | null>((resolve) => {
      let chosen: string | null = null;
      const menu = Menu.buildFromTemplate([
        ...items.map((item) => item ? { label: String(item.label), enabled: item.enabled !== false, click: () => { chosen = item.id; } } : { type: "separator" as const }),
        { type: "separator" as const },
        { label: "Cut", click: () => contents.cut() }, { label: "Copy", click: () => contents.copy() }, { label: "Paste", click: () => contents.paste() },
      ]);
      // The click arrives just after the menu closes.
      menu.popup({ window, callback: () => setImmediate(() => resolve(chosen)) });
    });
  });
}
