import { realpathSync } from "node:fs";
import type { BrowserWindow, WebContents } from "electron";
import { REWRITE, type RewriteRequest, type RewriteSeed } from "../shared/channels/scene-rewrite.ts";
import type { ServiceContext } from "./context.ts";
import { realLocation } from "./safe-fs.ts";

interface Rewrite {
  source: BrowserWindow;
  seed?: RewriteSeed;
  answer?: (answer: unknown) => void;
  disconnect: () => void;
  detach: () => void;
}

const disconnected = "The original window closed or reloaded. Save this rewrite separately or copy it into your script.";

const originalPaths = new WeakMap<WebContents, () => (string | undefined)[]>();

/** The file a path leads to, spelled as it is on disk, so two ways to write one file compare equal. */
export function destinationOf(path: string): string {
  // Native realpath resolves the on-disk spelling on case-insensitive Mac volumes.
  try { return realpathSync.native(path); }
  catch { return realLocation(path) ?? path; }
}

/** Save As in a rewrite saves a standalone scene, never the whole screenplay. */
export function checkRewriteDestination(sender: WebContents, path: string): void {
  const paths = originalPaths.get(sender);
  if (!paths) return;
  const destination = destinationOf(path);
  if (paths().some(source => source && destinationOf(source) === destination)) {
    throw new Error("Choose a different file for this scene. Use Review rewrite… to update the original script.");
  }
}

/** Only the window that opened a rewrite can receive its text or acknowledge the edit. */
export function registerSceneRewrites(ctx: ServiceContext, create: () => BrowserWindow, paths: ReadonlyMap<number, string>): void {
  const rewrites = new Map<number, Rewrite>();
  ctx.handle(REWRITE.open, ({ sender }, seed: RewriteSeed) => {
    const source = ctx.windowOf(sender);
    if (!source || originalPaths.has(sender)) throw new Error("Open a rewrite from the original script.");
    const child = create(), target = child.webContents, id = target.id;
    const owner = sender.id, original = paths.get(owner);
    originalPaths.set(target, () => [original, paths.get(owner)]);
    const disconnect = () => {
      const answer = link.answer;
      delete link.answer;
      answer?.(disconnected);
      rewrites.delete(id);
      sender.off("did-navigate", disconnect);
      sender.off("render-process-gone", disconnect);
      source.off("closed", disconnect);
      child.off("closed", link.detach);
      if (!target.isDestroyed()) {
        target.off("did-navigate", link.detach);
        target.off("render-process-gone", link.detach);
      }
    };
    const link: Rewrite = { source, seed, disconnect, detach() {
      disconnect();
      ctx.send(source, REWRITE.closed, id);
    } };
    rewrites.set(id, link);
    source.once("closed", disconnect);
    sender.once("did-navigate", disconnect);
    sender.once("render-process-gone", disconnect);
    child.once("closed", link.detach);
    target.once("render-process-gone", link.detach);
    target.once("render-process-gone", () => originalPaths.delete(target));
    return id;
  });
  ctx.handle(REWRITE.take, ({ sender }) => {
    const link = rewrites.get(sender.id);
    if (!link?.seed) return null;
    const seed = link.seed;
    delete link.seed;
    sender.once("did-navigate", link.detach);
    sender.once("did-navigate", () => originalPaths.delete(sender));
    return seed;
  });
  // BrowserWindow.close runs the same unsaved-changes check as the red window button.
  ctx.handle(REWRITE.close, ({ sender }) => ctx.windowOf(sender)?.close());
  ctx.handle(REWRITE.apply, ({ sender }, request: RewriteRequest) => {
    const link = rewrites.get(sender.id);
    if (!link || link.source.isDestroyed()) throw new Error(disconnected);
    if (link.answer) throw new Error("This rewrite is already being applied.");
    return new Promise<unknown>((resolve) => {
      link.answer = resolve;
      ctx.send(link.source, REWRITE.apply, sender.id, request);
    });
  });
  ctx.handle(REWRITE.result, ({ sender }, id: number, answer: unknown) => {
    const link = rewrites.get(id);
    if (!link?.answer || link.source.webContents !== sender) return;
    link.answer(answer);
    delete link.answer;
    if (!answer) link.disconnect();
  });
}
