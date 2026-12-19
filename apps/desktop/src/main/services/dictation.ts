// Dictation: turns a recorded take or a pasted transcript into proposed screenplay elements. The work is in
// src/main/dictation; this file owns the IPC channels, progress events and the microphone permission.
import { app, dialog, session, systemPreferences } from "electron";
import { join } from "node:path";

import { AI_SETTINGS } from "../../shared/channels/ai.ts";
import {
  DICTATION, SETTING_KEYS, type FormatTextRequest, type MicStatus, type ProcessAudioRequest, type ProgressStage, type TakeProgress,
} from "../../shared/channels/dictation.ts";
import type { ServiceContext } from "../context.ts";
import { isAppPage } from "../renderer-url.ts";
import { allowPermissionCheck, allowPermissionRequest, type PermissionDetails } from "../permissions.ts";
import { chosenHelperProblem } from "../dictation/config.ts";
import { ParakeetModelManager } from "../dictation/parakeet-model.ts";
import type { DictationRuntime } from "../dictation/runtime.ts";
import { aiRunner } from "./ai.ts";
import { whenLocalRuntimeReady } from "./model-manager.ts";

/** The microphone is for the app's own page and nothing else: not another site, not a subframe, not the camera. */
function allowOwnMicrophone(): void {
  // Services register while the app is still starting; the session exists once it is ready.
  void app.whenReady().then(applyMicrophonePolicy);
}

function applyMicrophonePolicy(): void {
  // Same rule as the window: a packaged app always shows its own file, whatever the launching program sets.
  const devUrl = app.isPackaged ? undefined : process.env.SCREENPLAY_DEV_URL;
  const isOwn = (url: string) => (devUrl ? url.startsWith(devUrl) : isAppPage(url));
  session.defaultSession.setPermissionRequestHandler((_contents, permission, callback, details) =>
    callback(allowPermissionRequest(permission, details as PermissionDetails, isOwn)));
  session.defaultSession.setPermissionCheckHandler((_contents, permission, requestingOrigin, details) =>
    allowPermissionCheck(permission, requestingOrigin, details as PermissionDetails, isOwn));
}

/** The renderer sends bytes; anything else is refused before it is copied into a buffer of that size. */
function audioBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new Error("The recording is not audio data.");
}

async function micStatus(): Promise<MicStatus> {
  if (process.platform !== "darwin") return "granted";
  const status = systemPreferences.getMediaAccessStatus("microphone");
  // Tests use a fake microphone and must never raise the system prompt.
  if (status === "not-determined" && !process.env.SCREENPLAY_E2E) {
    return (await systemPreferences.askForMediaAccess("microphone")) ? "granted" : "denied";
  }
  return process.env.SCREENPLAY_E2E ? "granted" : status;
}

/** Same setting key as renderer/features/format-draft/incoming.ts (AUTO_INCOMING). */
const AUTO_INCOMING_KEY = "draftFormat.autoIncoming";
const LOCAL_WARM_KEYS = new Set<string>([
  SETTING_KEYS.model, SETTING_KEYS.endpoint, SETTING_KEYS.provider, SETTING_KEYS.localConfirmed,
  AI_SETTINGS.provider, AI_SETTINGS.model("ollama"), AI_SETTINGS.ollamaEndpoint,
]);

export function register(ctx: ServiceContext): void {
  allowOwnMicrophone();

  let quitting = false;
  const parakeet = new ParakeetModelManager({
    root: join(ctx.paths.userData, "models", "parakeet-tdt-0.6b-v3"),
    bundledDir: app.isPackaged ? join(process.resourcesPath, "parakeet-tdt-0.6b-v3") : undefined,
  });
  let runtime: Promise<DictationRuntime> | undefined;
  const load = () => (runtime ??= import("../dictation/runtime.ts").then(({ DictationRuntime }) => new DictationRuntime({
    settings: () => ctx.settings.all(),
    lookup: { repoRoot: ctx.paths.repoRoot, env: process.env, resourcesPath: process.resourcesPath, packaged: app.isPackaged },
    ai: aiRunner,
    parakeet,
    // Tests run as if this Mac had no Ollama app, so the first-time setup path doesn't depend on the test machine.
    ...(process.env.SCREENPLAY_E2E ? { ollamaInstalled: () => false } : {}),
  })));
  const warmInBackground = () => {
    if (quitting || process.env.SCREENPLAY_E2E) return;
    void load().then((r) => r.warmLocal()).catch(() => undefined);
  };
  // Warm Ollama after the first window draws (and after managed Ollama finishes starting) when Auto-format is already on,
  // or when the writer turns it on or switches to local formatting. warmLocal() returns immediately without hitting Ollama
  // whenever a cloud provider is active.
  ctx.onFirstWindow(() => {
    if (ctx.settings.get(AUTO_INCOMING_KEY) !== true) return;
    void whenLocalRuntimeReady().then(() => {
      if (!quitting && ctx.settings.get(AUTO_INCOMING_KEY) === true) warmInBackground();
    });
  });
  const stopSettingsWatch = ctx.settings.onChange((key, value) => {
    if (key === SETTING_KEYS.engine || key === SETTING_KEYS.helperPath) ctx.broadcast(DICTATION.modelChanged);
    else if (key === AUTO_INCOMING_KEY && value === true) warmInBackground();
    else if (key === SETTING_KEYS.formatWith && value === "local") warmInBackground();
    else if (LOCAL_WARM_KEYS.has(key) && ctx.settings.get(AUTO_INCOMING_KEY) === true) warmInBackground();
  });
  ctx.onQuit(async () => {
    quitting = true;
    stopSettingsWatch();
    parakeet.cancel();
    await (await runtime)?.close();
  });

  const progressTo = (sender: Electron.WebContents, takeId: number) => (stage: ProgressStage) => {
    const window = ctx.windowOf(sender);
    if (window) ctx.send(window, DICTATION.progress, { takeId, stage } satisfies TakeProgress);
  };

  ctx.handle(DICTATION.process, async (event, request: ProcessAudioRequest) => {
    const audio = audioBytes(request?.audio);
    return (await load()).processAudio({ ...request, audio }, progressTo(event.sender, request.takeId));
  });
  // Jobs belong to a webContents, not to a document name or globally shared take ID.
  const formatting = new Map<number, Map<number, AbortController>>();
  ctx.onQuit(() => {
    for (const jobs of formatting.values()) for (const job of jobs.values()) job.abort();
    formatting.clear();
  });
  ctx.handle(DICTATION.format, async (event, request: FormatTextRequest) => {
    if (typeof request?.text !== "string") throw new Error("There is no text to format.");
    if (!Number.isSafeInteger(request.takeId) || request.takeId < 0) throw new Error("Invalid formatting request ID.");
    const owner = event.sender.id;
    let jobs = formatting.get(owner);
    if (!jobs) {
      jobs = new Map();
      formatting.set(owner, jobs);
      event.sender.once("destroyed", () => {
        for (const job of formatting.get(owner)?.values() ?? []) job.abort();
        formatting.delete(owner);
      });
    }
    if (jobs.has(request.takeId)) throw new Error("That formatting request is already running.");
    if (jobs.size >= 2) throw new Error("Finish or cancel the current formatting request first.");
    const controller = new AbortController();
    jobs.set(request.takeId, controller);
    try {
      return await (await load()).processText(request, progressTo(event.sender, request.takeId), controller.signal);
    } finally {
      jobs.delete(request.takeId);
    }
  });
  ctx.handle(DICTATION.cancelFormat, (event, takeId: number) => {
    if (Number.isSafeInteger(takeId)) formatting.get(event.sender.id)?.get(takeId)?.abort();
  });
  ctx.handle(DICTATION.prepare, async () => (await load()).prepare());
  ctx.handle(DICTATION.check, async () => (await load()).check());
  ctx.handle(DICTATION.status, async () => (await load()).status());
  ctx.handle(DICTATION.formatter, async () => (await load()).formatter());
  ctx.handle(DICTATION.readiness, async () => (await load()).readiness());
  ctx.handle(DICTATION.modelStatus, async () => (await load()).modelStatus());
  ctx.handle(DICTATION.downloadModel, async () => {
    const rt = await load();
    try {
      const status = await rt.downloadModel((progress) => ctx.broadcast(DICTATION.modelProgress, progress));
      ctx.broadcast(DICTATION.modelChanged);
      return status;
    } catch (error) {
      ctx.broadcast(DICTATION.modelChanged);
      throw error;
    }
  });
  ctx.handle(DICTATION.cancelModelDownload, () => {
    parakeet.cancel();
  });
  ctx.handle(DICTATION.removeModel, async () => {
    const status = await (await load()).removeModel();
    ctx.broadcast(DICTATION.modelChanged);
    return status;
  });
  ctx.handle(DICTATION.micAccess, () => micStatus());
  // The main process runs the helper, so only the writer's pick in this native dialog chooses it. The choice is kept
  // in a grants.* setting, which pages cannot set.
  ctx.handle(DICTATION.chooseHelper, async (event) => {
    const window = ctx.windowOf(event.sender);
    const options: Electron.OpenDialogOptions = { title: "Choose the speech helper", properties: ["openFile"], buttonLabel: "Choose" };
    const result = window && window.isVisible() ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    const path = result.filePaths[0];
    if (result.canceled || !path) return null;
    const problem = await chosenHelperProblem(path);
    if (problem) throw new Error(problem);
    ctx.settings.set(SETTING_KEYS.helperPath, path);
    return path;
  });
  ctx.handle(DICTATION.clearHelper, () => ctx.settings.set(SETTING_KEYS.helperPath, undefined));
}
