// Record into the main script. Selections, uncertain formatting and edit commands need review.
import {
  autoApplySafe, DICTATION, formattedByText, type FormatTextRequest, type MicStatus, type PrepareResult, type ProcessAudioRequest, type SpeechModelProgress,
  type SpeechModelStatus, type TakeContext, type TakeProgress, type TakeResult,
} from "../../../shared/channels/dictation.ts";
import { app } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { desktop } from "../../core/platform.ts";
import { MAX_SECONDS, Recorder } from "./capture.ts";
import { buildTakeContext } from "./context.ts";
import { applyMatches, findMatches } from "./edits.ts";
import { captureDelivery, deliverElements, scriptEnd, type DeliveryTarget } from "./delivery.ts";
import { announceEdit, announceInserted } from "../format-draft/announce.ts";
import { caretLeft, markPlace, movedOn, type Place } from "../format-draft/place.ts";
import { INITIAL_STATE, prepareMessage, store } from "./store.ts";
import { transcribing } from "./transcribe.ts";

const STAGES: Record<TakeProgress["stage"], string> = {
  saved: "Saved the recording",
  transcribing: "Transcribing",
  formatting: "Formatting",
  done: "Done",
};
const MIN_SECONDS = 0.4;
const SILENT = 0.003;
const PANEL = "dictation";

let recorder: Recorder | null = null;
let ticker: ReturnType<typeof setInterval> | undefined;
let takeCounter = 0;
let currentTake = 0;
let lastAudio: Uint8Array | null = null;
let warmed: Promise<unknown> | null = null;
/** Push-to-talk: true while the button is held, so a release that arrives before the microphone opens still stops. */
let holding = false;
/** Which audio tap the last recording used ("worklet" or "script"); tests read it. */
let lastTapKind = "";
/** The microphone is opening. A second press during that moment means "stop", so it is remembered, not started again. */
let starting = false;
let stopWhenReady = false;
let delivery: DeliveryTarget | null = null;
let directDelivery = false;
/** Where the writer was when the recording was handed over. */
let place: Place | null = null;

export function continueAtEnd(): void {
  const end = scriptEnd(app.session);
  if (end) app.editor?.setSelection(end);
  app.editor?.focus();
}

export function tapKind(): string {
  return lastTapKind;
}

function preserved() {
  const { prepare, draft, speechModel, modelDownload } = store.state;
  return { prepare, draft, speechModel, modelDownload };
}

export function startListening(): void {
  desktop.on(DICTATION.progress, (payload) => {
    const progress = payload as TakeProgress;
    if (progress.takeId === currentTake && store.state.phase === "working") store.set({ stage: STAGES[progress.stage] });
  });
  desktop.on(DICTATION.modelProgress, (payload) => {
    const progress = payload as SpeechModelProgress;
    store.set({ modelDownload: { state: "busy", progress, message: "" } });
  });
  desktop.on(DICTATION.modelChanged, () => {
    void refreshSpeechModel();
  });
}

export async function refreshSpeechModel(): Promise<SpeechModelStatus | null> {
  try {
    const speechModel = await desktop.invoke<SpeechModelStatus | null>(DICTATION.modelStatus);
    const current = store.state.modelDownload;
    let nextDownload = current;
    if (speechModel?.downloading) {
      nextDownload = { state: "busy", progress: speechModel.progress ?? current.progress, message: "" };
    } else if (current.state === "busy" || (speechModel?.installed && current.state === "error")) {
      nextDownload = { state: "idle", progress: null, message: "" };
    }
    store.set({ speechModel, modelDownload: nextDownload });
    return speechModel;
  } catch {
    return null;
  }
}

export async function downloadSpeechModel(): Promise<boolean> {
  if (store.state.modelDownload.state === "busy") return false;
  store.set({ modelDownload: { state: "busy", progress: store.state.speechModel?.progress ?? null, message: "" } });
  try {
    const speechModel = await desktop.invoke<SpeechModelStatus>(DICTATION.downloadModel);
    warmed = null;
    store.set({ speechModel, modelDownload: { state: "idle", progress: null, message: "" }, error: null });
    app.toast("Offline speech engine ready.", "success");
    void warmUp();
    return true;
  } catch (error) {
    const msg = errorMessage(error);
    if (/^Download cancelled\.?$|operation was aborted/i.test(msg)) {
      store.set({ modelDownload: { state: "idle", progress: null, message: "Download paused. Resume keeps what's already downloaded." } });
    } else {
      const sentence = /[.!?]$/.test(msg) ? msg : `${msg}.`;
      const keepNote = /disk space|verification|discarded/i.test(msg) ? "" : " Retry keeps what's already downloaded.";
      store.set({ modelDownload: { state: "error", progress: null, message: `${sentence}${keepNote}` } });
    }
    void refreshSpeechModel();
    return false;
  }
}

export async function cancelSpeechModelDownload(): Promise<void> {
  await desktop.invoke(DICTATION.cancelModelDownload).catch(() => undefined);
}

export async function removeSpeechModel(): Promise<void> {
  const speechModel = await desktop.invoke<SpeechModelStatus>(DICTATION.removeModel);
  warmed = null;
  store.set({ speechModel, modelDownload: { state: "idle", progress: null, message: "" } });
}

export function caretParagraph(): string | null {
  const editor = app.editor;
  return editor?.getSelection()?.head.paragraphId ?? editor?.currentParagraphId() ?? null;
}

function microphoneError(error: unknown): string {
  const name = (error as { name?: string }).name;
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "Cold Open does not have microphone access. Open System Settings > Privacy & Security > Microphone, turn on Cold Open, then try again.";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No microphone was found. Connect one and try again.";
  return errorMessage(error);
}

export function unresolved(): boolean {
  const { take, inserted, suggestions } = store.state;
  return store.state.retryable || (!!take && ((!inserted && (!!take.elements.length || !!take.error)) || suggestions.some((s) => s.status === "pending")));
}

export async function startRecording(): Promise<void> {
  const { phase } = store.state;
  if (phase === "recording" || starting) return;
  if (transcribing()) return app.toast("Finish the note recording first.");
  if (phase === "working") return app.toast("Still working on the last take.");
  if (unresolved()) return app.toast("Insert or discard the take in the Dictate panel first.");
  try {
    delivery = captureDelivery(app.session, app.editor);
  } catch (error) {
    return app.toast(errorMessage(error), "error");
  }
  const session = app.session;
  starting = true;
  stopWhenReady = false;
  try {
    const speechModel = await refreshSpeechModel();
    if (stopWhenReady || app.session.id !== session.id) return;
    if (speechModel?.required) {
      app.togglePanel(PANEL, true);
      return;
    }
    await openMicrophone(session.id);
  } finally {
    starting = false;
  }
}

async function openMicrophone(sessionId: string): Promise<void> {
  const access = await desktop.invoke<MicStatus>(DICTATION.micAccess).catch((): MicStatus => "unknown");
  if (stopWhenReady || app.session.id !== sessionId) return;
  if (access === "denied" || access === "restricted") {
    app.togglePanel(PANEL, true);
    return store.set({ error: microphoneError({ name: "NotAllowedError" }), phase: "idle" });
  }
  const next = new Recorder();
  try {
    await next.start();
  } catch (error) {
    app.togglePanel(PANEL, true);
    return store.set({ error: microphoneError(error), phase: "idle" });
  }
  if (stopWhenReady || app.session.id !== sessionId) return next.cancel();
  recorder = next;
  lastTapKind = next.kind + (next.workletError ? ` (worklet failed: ${next.workletError})` : "");
  // A held microphone button must keep focus so Space release reaches pushStop.
  if (!holding) {
    if (!delivery?.replacement) continueAtEnd();
    else app.editor?.focus();
  }
  store.set({ ...INITIAL_STATE, ...preserved(), phase: "recording", replacing: !!delivery?.replacement });
  ticker = setInterval(tick, 50);
  void warmUp();
}

function tick(): void {
  if (!recorder) return;
  store.set({ level: recorder.meter, seconds: recorder.seconds });
  if (recorder.seconds >= MAX_SECONDS) void stopRecording();
}

export async function stopRecording(): Promise<void> {
  const active = recorder;
  if (!active) return;
  recorder = null;
  clearInterval(ticker);
  const { wav, seconds, peak } = active.stop();
  if (seconds < MIN_SECONDS) {
    app.toast("That was too short to transcribe.");
    return store.set({ phase: "idle", level: 0, seconds: 0 });
  }
  if (peak < SILENT) {
    app.togglePanel(PANEL, true);
    return store.set({
      phase: "idle", level: 0, seconds: 0,
      error: "The recording is silent. Check that the right microphone is selected in System Settings > Sound > Input.",
    });
  }
  await processAudio(wav, true, true);
}

export async function toggleRecording(): Promise<void> {
  if (store.state.phase === "recording") await stopRecording();
  else if (starting) stopWhenReady = true;
  else await startRecording();
}

export async function pushStart(): Promise<void> {
  holding = true;
  await startRecording();
  if (!holding && store.state.phase === "recording") await stopRecording();
}

export async function pushStop(): Promise<void> {
  holding = false;
  if (store.state.phase === "recording") await stopRecording();
}

/** Send a recording through the speech helper and the formatter. */
export async function processAudio(wav: Uint8Array, extractCommands = true, direct = false, retry = false): Promise<void> {
  if (store.state.phase === "working" || (unresolved() && !retry)) return app.toast("Insert or discard the current take first.");
  try {
    if ((!direct && !retry) || !delivery) delivery = captureDelivery(app.session, app.editor);
  } catch (error) {
    return app.toast(errorMessage(error), "error");
  }
  directDelivery = direct;
  place = markPlace(app.editor);
  const takeId = ++takeCounter;
  currentTake = takeId;
  lastAudio = wav;
  if (!direct) app.togglePanel(PANEL, true);
  store.set({ ...INITIAL_STATE, ...preserved(), phase: "working", stage: "Saving the recording" });
  try {
    const request: ProcessAudioRequest = { takeId, audio: wav, context: deliveryContext(), extractCommands };
    const take = await desktop.invoke<TakeResult>(DICTATION.process, request);
    if (takeId !== currentTake) return;
    lastAudio = null;
    show(take);
  } catch (error) {
    if (takeId !== currentTake) return;
    app.togglePanel(PANEL, true);
    store.set({ phase: "idle", stage: "", error: errorMessage(error), retryable: true });
  }
}

export async function retryAudio(): Promise<void> {
  if (lastAudio) await processAudio(lastAudio, true, directDelivery, true);
}

/** Format typed or pasted text, or a transcript the writer corrected. */
export async function formatText(text: string, extractCommands = true): Promise<void> {
  if (!text.trim()) return;
  const reformat = store.state.editing || text === store.state.take?.transcript || !extractCommands;
  if (store.state.phase === "working" || store.state.phase === "recording" || (unresolved() && !reformat)) {
    return app.toast("Insert or discard the current take first.");
  }
  try {
    if (!reformat || !delivery) delivery = captureDelivery(app.session, app.editor);
  } catch (error) {
    return app.toast(errorMessage(error), "error");
  }
  const submittedDraft = text === store.state.draft ? text : undefined;
  const previous = store.state;
  directDelivery = false;
  const takeId = ++takeCounter;
  currentTake = takeId;
  app.togglePanel(PANEL, true);
  store.set({ ...INITIAL_STATE, ...preserved(), phase: "working", stage: "Formatting" });
  try {
    const request: FormatTextRequest = { takeId, text, context: deliveryContext(), extractCommands };
    const take = await desktop.invoke<TakeResult>(DICTATION.format, request);
    if (takeId !== currentTake) return;
    show(take, submittedDraft);
  } catch (error) {
    if (takeId !== currentTake) return;
    store.set({ ...previous, draft: store.state.draft, phase: previous.take ? "review" : "idle", stage: "",
      ...(reformat && previous.take ? { editing: true, editText: text } : {}),
      error: errorMessage(error) });
  }
}

function deliveryContext(): TakeContext {
  const from = delivery?.replacement?.from ?? scriptEnd(app.session);
  return buildTakeContext(app.session.script(), from?.paragraphId ?? null, from?.offset);
}

function show(take: TakeResult, submittedDraft?: string): void {
  store.set({
    phase: "review", stage: "", take, inserted: false, editing: false, editText: take.transcript, error: null, retryable: false,
    draft: submittedDraft !== undefined && store.state.draft === submittedDraft && !take.error ? "" : store.state.draft,
    suggestions: take.commands.map((command) => ({ command, status: "pending", scope: command.scope })),
    replacing: !!delivery?.replacement,
    selectedText: delivery?.replacement?.text ?? "",
  });
  if (directDelivery && !delivery?.replacement && autoApplySafe(take)) insert(true);
  else app.togglePanel(PANEL, true);
}

/** Back to idle once the writer has dealt with everything in the take. */
function settle(): void {
  if (!unresolved()) store.set({ ...INITIAL_STATE, ...preserved() });
}

/** Insert the formatted elements directly into the script. */
export function insertTake(): void {
  insert();
}

/** Insert the raw spoken or edited transcript as plain action paragraphs without AI formatting. */
export function insertPlainTranscript(): void {
  const { take, inserted, editing, editText } = store.state;
  if (!take || inserted) return;
  const raw = (editing ? editText : take.transcript).replace(/\r\n?/g, "\n");
  const lines = raw.split(/\n+/).map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return;
  let target = delivery;
  if (!target) {
    try {
      target = captureDelivery(app.session, app.editor);
    } catch (error) {
      return app.toast(errorMessage(error), "error");
    }
  }
  const elements = lines.map((text) => ({ type: "action" as const, text, uncertainty: "" }));
  try {
    const caret = deliverElements(app.session, target, elements);
    app.editor?.setSelection(caret);
    app.editor?.focus();
  } catch (error) {
    return app.toast(errorMessage(error), "error");
  }
  announceEdit("dictation", "Inserted plain transcript. Undo restores the previous draft.");
  store.set({ inserted: true, editing: false });
  settle();
}

/** `arrived`: the take came back by itself, so the caret goes with it only if the writer has not gone elsewhere. */
function insert(arrived = false): void {
  const { take, inserted } = store.state;
  if (!take?.elements.length || inserted) return;
  if (!delivery) return;
  try {
    const { editor } = app, stay = arrived && !!place && movedOn(editor, place);
    const writingOn = stay && caretLeft(editor, place!) ? editor?.getSelection()?.head.paragraphId : undefined;
    const end = deliverElements(app.session, delivery, take.elements, writingOn);
    if (stay) announceInserted("dictation", "Dictation inserted.", end);
    else {
      editor?.setSelection(end);
      editor?.focus();
      const by = take.formattedBy ? ` (${formattedByText(take.formattedBy).replace(/^Formatted /, "")})` : "";
      announceEdit("dictation", `Inserted ${take.elements.length} screenplay ${take.elements.length === 1 ? "element" : "elements"}${by}. Undo restores the previous draft.`);
    }
  } catch (error) {
    return app.toast(errorMessage(error), "error");
  }
  store.set({ inserted: true });
  settle();
}

export function discardTake(): void {
  currentTake = 0;
  lastAudio = null;
  delivery = null;
  directDelivery = false;
  store.set({ ...INITIAL_STATE, ...preserved() });
}

/**
 * The writer opened another document. A proposal was made for the old script's scene, cast and caret, so it is
 * dropped, and a take still in flight is ignored when it arrives.
 */
export function resetForNewDocument(): void {
  const { phase, take } = store.state;
  stopWhenReady = true;
  recorder?.cancel();
  recorder = null;
  clearInterval(ticker);
  const pending = phase === "working" || (!!take && unresolved());
  discardTake();
  if (pending) app.toast("The dictation take was dropped because the document changed.");
}

export function setEditing(editing: boolean): void {
  store.set({ editing, editText: store.state.take?.transcript ?? "" });
}

export function setScope(index: number, scope: "script" | "scene"): void {
  store.set({ suggestions: store.state.suggestions.map((s, i) => (i === index ? { ...s, scope } : s)) });
}

export function acceptSuggestion(index: number): void {
  const suggestion = store.state.suggestions[index];
  if (!suggestion || suggestion.status !== "pending") return;
  const matches = findMatches(app.session.script(), { ...suggestion.command, scope: suggestion.scope }, caretParagraph());
  const count = applyMatches(app.session, matches);
  app.toast(count ? `Changed ${count} place${count === 1 ? "" : "s"}.` : "Nothing matched.", count ? "success" : "info");
  mark(index, "accepted");
}

export function ignoreSuggestion(index: number): void {
  mark(index, "ignored");
}

function mark(index: number, status: "accepted" | "ignored"): void {
  store.set({ suggestions: store.state.suggestions.map((s, i) => (i === index ? { ...s, status } : s)) });
  settle();
}

/** The writer meant that sentence as script text: format the transcript again without picking out commands. */
export async function keepCommandsAsText(): Promise<void> {
  const text = store.state.take?.transcript;
  if (text) await formatText(text, false);
}

/** Load the speech model now, so the first take does not wait for it. */
export async function prepareEngine(): Promise<PrepareResult | null> {
  store.set({ prepare: { state: "busy", message: "Preparing the speech engine. The first load can take about 17 seconds. Later loads are faster." } });
  try {
    const result = await desktop.invoke<PrepareResult>(DICTATION.prepare);
    store.set({ prepare: { state: "done", message: prepareMessage(result) } });
    return result;
  } catch (error) {
    store.set({ prepare: { state: "error", message: errorMessage(error) } });
    return null;
  }
}

/** Start loading the models when recording starts, so they load while the writer speaks. */
function warmUp(): Promise<unknown> {
  return (warmed ??= desktop.invoke<PrepareResult>(DICTATION.prepare).catch(() => {
    warmed = null;
  }));
}
