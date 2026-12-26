// Local AI apps get one explicitly shared window. Switching files or reloading it ends the grant.
import { app, dialog, type WebContents } from "electron";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { ServiceContext } from "../context.ts";
import { AI_APPS, type Reply } from "../../shared/channels/ai-apps.ts";
import { listen } from "../ai-apps/listener.ts";

export function register(ctx: ServiceContext) {
  let owner: WebContents | undefined;
  let shutdown: (() => Promise<void>) | undefined;
  let generation = 0;
  let pending: { id: string; answer: (reply: Reply) => void } | undefined;

  async function stop() {
    generation++;
    const old = owner, close = shutdown;
    owner = undefined;
    shutdown = undefined;
    pending?.answer({ error: "The writer stopped sharing." });
    if (old) {
      old.removeListener("destroyed", stop);
      old.removeListener("render-process-gone", stop);
      old.removeListener("did-start-loading", stop);
    }
    await close?.();
  }
  ctx.onQuit(stop);

  ctx.handle(AI_APPS.config, () => ({
    command: process.execPath,
    args: [...(app.isPackaged ? [] : [app.getAppPath()]),
      ...(app.commandLine.hasSwitch("user-data-dir") ? ["--user-data-dir=" + app.getPath("userData")] : []), "mcp"],
  }));
  ctx.handle(AI_APPS.reply, ({ sender }, id, data: Reply) => {
    if (sender === owner && pending?.id === id) pending?.answer(data);
  });
  ctx.handle(AI_APPS.stop, ({ sender }) => { if (sender === owner) return stop(); });
  ctx.handle(AI_APPS.start, async ({ sender }, sessionId: string) => {
    const window = ctx.windowOf(sender);
    if (!window || process.platform !== "darwin" || !sessionId || typeof sessionId !== "string") throw new Error("Open a script on this Mac first.");
    if (owner) throw new Error("A script is already shared. Stop sharing it before connecting another script.");
    const active = ++generation;
    owner = sender;
    sender.once("destroyed", stop);
    sender.once("render-process-gone", stop);
    sender.once("did-start-loading", stop);
    // Do not tie the socket to a legacy settings folder name.
    const profile = app.commandLine.hasSwitch("user-data-dir") ? app.getPath("userData") : join(app.getPath("appData"), "Cold Open");
    try {
      const close = await listen(profile, {
        async allow() {
          if (active !== generation) return false;
          const result = await dialog.showMessageBox(window, {
            type: "question", buttons: ["Don't Allow", "Allow"], defaultId: 0, cancelId: 0,
            message: "Allow a local program to read this script?",
            detail: "Only allow this if you just asked your AI app to connect. It can read unsaved lines, jump to a scene and suggest edits until you disconnect. Its service may receive the text. You decide which edits to apply.",
          });
          return result.response === 1 && active === generation;
        },
        connected(open) {
          if (active === generation) ctx.send(window, AI_APPS.state, sessionId, open ? "connected" : "waiting");
        },
        call(request) {
          if (active !== generation || pending) return Promise.resolve({ error: "The script is not available. Try again." });
          const id = randomUUID();
          return new Promise<Reply>(resolve => {
            const timer = setTimeout(() => pending?.answer({ error: "The script window did not respond. Try again." }), 12000);
            pending = { id, answer(reply) {
              clearTimeout(timer);
              pending = undefined;
              resolve(reply);
            } };
            ctx.send(window, AI_APPS.request, sessionId, id, request);
          });
        },
      });
      if (active !== generation) { await close(); return; }
      shutdown = close;
    } catch (error) {
      if (active === generation) await stop();
      throw error;
    }
  });
}
