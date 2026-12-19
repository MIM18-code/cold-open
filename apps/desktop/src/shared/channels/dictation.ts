// Dictation channels and payloads, shared by the main-process service (src/main/services/dictation.ts) and
// the renderer feature (src/renderer/features/dictation). Pure data and small pure helpers only: both
// processes import this file, so it must not touch Node or the DOM.
import type { ElementType } from "@screenplay/engine";

import type { ProviderId } from "./ai.ts";

export const DICTATION = {
  /** renderer → main: WAV bytes in, a formatted take out. */
  process: "dictation:process",
  /** renderer → main: a typed or pasted transcript in, a formatted take out. */
  format: "dictation:format",
  /** Cancel a text-formatting job owned by this window. Payload: take ID. */
  cancelFormat: "dictation:cancel-format",
  /** renderer → main: load the speech model (and warm the formatting model). */
  prepare: "dictation:prepare",
  /** renderer → main: does the helper run, and does the model server answer? */
  check: "dictation:check",
  /** renderer → main: the resolved helper path, without starting it. */
  status: "dictation:status",
  /** renderer → main: pick the speech helper in an open dialog. Returns the path, or null when cancelled. */
  chooseHelper: "dictation:choose-helper",
  /** renderer → main: forget the chosen helper and find the app's own build again. */
  clearHelper: "dictation:clear-helper",
  /** renderer → main: microphone permission on macOS, asking once if it was never decided. */
  micAccess: "dictation:mic-access",
  /** main → renderer: progress of one take. */
  progress: "dictation:progress",
  /** renderer → main: which model the next take would be formatted with (FormattedBy). */
  formatter: "dictation:formatter",
  /** renderer → main: whether a take can be formatted now, and if not, what fixes it (FormatterReadiness). */
  readiness: "dictation:readiness",
  /** renderer → main: whether the offline Parakeet speech model is downloaded and ready. */
  modelStatus: "dictation:model-status",
  /** renderer → main: download and verify the offline Parakeet speech model. */
  downloadModel: "dictation:download-model",
  /** renderer → main: cancel an in-progress Parakeet model download (keeps partial files for resume). */
  cancelModelDownload: "dictation:cancel-model-download",
  /** renderer → main: delete the downloaded Parakeet model from app data. */
  removeModel: "dictation:remove-model",
  /** main → renderer: progress bytes while downloading Parakeet. */
  modelProgress: "dictation:model-progress",
  /** main → renderer: Parakeet install/remove state changed. */
  modelChanged: "dictation:model-changed",
} as const;

export type SpeechEngineName = "parakeet" | "apple" | "whisper";
export const SPEECH_ENGINES: { id: SpeechEngineName; label: string }[] = [
  { id: "parakeet", label: "Parakeet (recommended)" },
  { id: "apple", label: "Apple speech recognition (macOS 26 or later)" },
  { id: "whisper", label: "Whisper" },
];

/** Settings keys in the settings store. */
export const SETTING_KEYS = {
  engine: "dictation.engine",
  /** The helper the writer picked with Choose. Main-owned (grants.*): pages can read it but not set it. */
  helperPath: "grants.speechHelper",
  whisperModel: "dictation.whisperModel",
  provider: "dictation.provider",
  endpoint: "dictation.endpoint",
  model: "dictation.model",
  localConfirmed: "dictation.localConfirmed",
  mode: "dictation.mode",
  /** "selected": the AI model chosen in Settings > AI when it is ready, else the local formatter. "local": only this Mac. */
  formatWith: "dictation.formatWith",
} as const;

/** The formatting model defaults match Writers Block's. */
export const SETTING_DEFAULTS = {
  engine: "parakeet" as SpeechEngineName,
  helperPath: "",
  whisperModel: "",
  provider: "ollama" as "ollama" | "compatible",
  endpoint: "http://127.0.0.1:11434",
  model: "qwen3.5:4b",
  localConfirmed: true,
  mode: "toggle" as "toggle" | "push",
  formatWith: "selected" as FormatWith,
};

export type FormatWith = "selected" | "local";

/** Where the writer fixes a formatter that isn't ready: the AI setup sheet, or a Settings section. */
export type FormatterFix = "ai-setup" | "ai-settings" | "dictation-settings" | "formatting-models";
export type FormatterReadiness =
  | { state: "ready" }
  /** Nothing is set up: no ready cloud provider and no AI on this Mac. The AI setup sheet is the fix. */
  | { state: "setup"; message: string }
  /** Something was set up but can't format now (Ollama stopped, a model or key is missing). */
  | { state: "broken"; message: string; fix: FormatterFix };

/** Who formats a take: the writer's selected cloud provider, or the local formatter on this Mac. */
export type FormattedBy =
  | { where: "cloud"; provider: Exclude<ProviderId, "ollama">; name: string; model?: string }
  | { where: "local"; model: string };

/** Short provider names for "Formatted with …". */
export const CLOUD_FORMATTER_NAMES: Record<Exclude<ProviderId, "ollama">, string> = {
  chatgpt: "ChatGPT", anthropic: "Claude", google: "Gemini", openai: "OpenAI",
};

/** What a finished take says about its formatting. */
export function formattedByText(by: FormattedBy): string {
  return by.where === "cloud" ? `Formatted with ${by.name}` : "Formatted on this Mac";
}

/** The element names the formatter speaks. */
export const DICTATION_TYPES = ["scene_heading", "action", "character", "dialogue", "parenthetical", "transition", "shot", "note"] as const;
export type DictationType = (typeof DICTATION_TYPES)[number];

const TO_ENGINE: Record<DictationType, ElementType> = {
  scene_heading: "sceneHeading", action: "action", character: "character", dialogue: "dialogue",
  parenthetical: "parenthetical", transition: "transition", shot: "shot", note: "note",
};

export function toEngineType(type: DictationType): ElementType {
  return TO_ENGINE[type];
}

/** The formatter's name for an engine type, for the context it is shown. Types it has no word for read as action. */
export function fromEngineType(type: ElementType): DictationType {
  return DICTATION_TYPES.find((name) => TO_ENGINE[name] === type) ?? "action";
}

/** Parentheticals live in the script with their brackets; the formatter returns the bare direction. */
export function parentheticalText(text: string): string {
  const bare = text.trim().replace(/^\(+\s*/, "").replace(/\s*\)+$/, "");
  return `(${bare})`;
}

export interface ProposedElement {
  type: ElementType;
  text: string;
  /** Why the formatter was unsure, when it was. */
  uncertainty: string;
}

export interface TakeDiagnostic {
  code: string;
  severity: "warning" | "error";
  message: string;
  elementIndex: number | null;
}

/** "Change Bob to Robert everywhere": offered as a suggestion, never applied by itself. */
export interface EditCommand {
  kind: "replace";
  find: string;
  replacement: string;
  scope: "script" | "scene";
  /** The sentence the writer spoke. */
  spoken: string;
}

/** What the renderer knows about the script around the caret. */
export interface TakeContext {
  /** Character names in the script, upper case. */
  characters: string[];
  /** Locations from the scene headings, upper case. */
  locations: string[];
  currentHeading: string;
  /** The current scene's text before the caret. */
  referenceText: string;
  previousElements: { type: DictationType; text: string }[];
  /** Characters whose first appearance is already in the script. */
  introduced: string[];
}

export const EMPTY_CONTEXT: TakeContext = {
  characters: [], locations: [], currentHeading: "", referenceText: "", previousElements: [], introduced: [],
};

export interface ProcessAudioRequest {
  takeId: number;
  /** A WAV file: 16 kHz, mono, 16-bit PCM. */
  audio: Uint8Array;
  context: TakeContext;
  /** Pick out spoken edit commands. Off when the writer chose to keep them as script text. */
  extractCommands?: boolean;
  /** Return only what was heard: no formatting model, no elements. For the quick note box. */
  transcribeOnly?: boolean;
}

export interface FormatTextRequest {
  takeId: number;
  text: string;
  context: TakeContext;
  extractCommands?: boolean;
}

export interface TakeTimings {
  transcribeMs: number;
  formatMs: number;
  totalMs: number;
}

export interface TakeResult {
  takeId: number;
  source: "audio" | "text";
  /** What was heard or typed. */
  transcript: string;
  /** Speech engine and audio length, for audio takes. */
  engine?: string;
  audioSeconds?: number;
  elements: ProposedElement[];
  diagnostics: TakeDiagnostic[];
  /** Strict word/source checks for one-step delivery. Missing means review is required. */
  autoApplyErrors?: string[];
  warnings: string[];
  commands: EditCommand[];
  timings: TakeTimings;
  /** Set when the transcript is good but formatting failed. The transcript stays for another try. */
  error?: string;
  needsFormatterSetup?: true;
  /** The model this take was sent to for formatting. Missing when nothing was formatted. */
  formattedBy?: FormattedBy;
}

/**
 * Findings that never stop an automatic apply. They are about the writer's dictation or the model's own doubts,
 * not about damage to the words: a missing time of day, a pronoun where a name belongs, a doubt about a speaker,
 * a correction phrase left on the page, a line with no speaker (the cue reads UNKNOWN until the writer names
 * one), a speaker the model took from the scene. Any code that is not listed here holds the take.
 */
const NOTES = new Set(["omitted_words", "removed_from_quote", "model_warning", "uncertain", "pronoun_speaker", "correction_unapplied",
  "unknown_speaker", "guessed_speaker"]);
/** Notes with nothing for the writer to do: they count the cue words the formatter is meant to drop. */
const QUIET = new Set(["omitted_words", "removed_from_quote"]);
/** Notes of error severity. Review still stops on them; an automatic apply marks the line and goes on. */
const MARKED_ERRORS = new Set(["unknown_speaker"]);

/**
 * Why a take waits for the writer to review it, or null when it may go into the script directly.
 *
 * A take is held only when the result is unusable or the model may have damaged what was said: lost, added or
 * reordered words (`autoApplyErrors`, which must be empty and is where a cue with no text at all is caught),
 * a dropped line or a mangled correction, a cue that contradicts the spoken name. A slip in the dictation
 * itself is never a reason to hold. The scene is formatted and `withCheckNotes` marks what to check.
 */
export function autoApplyHold(take: TakeResult): string | null {
  if (take.error) return take.error;
  if (take.needsFormatterSetup) return "Formatting is not set up.";
  if (take.commands.length) return "It contains an editing command.";
  if (!take.autoApplyErrors || !take.elements.length) return "Nothing was formatted.";
  if (take.autoApplyErrors.length) return take.autoApplyErrors[0]!;
  return take.diagnostics.find((d) => !NOTES.has(d.code) || (d.severity !== "warning" && !MARKED_ERRORS.has(d.code)))?.message ?? null;
}

export function autoApplySafe(take: TakeResult): boolean {
  return autoApplyHold(take) === null;
}

export const CHECK_PREFIX = "CHECK: ";

/** The model's own remarks. The other notes are the app's findings, in the app's words. */
const MODEL_NOTES = new Set(["model_warning", "uncertain"]);
/** A model warning that only reports routine dictation-filler removal needs no CHECK note in the script. */
const FILLER_PREFIX = /^(?:removed|discarded|omitted|stripped|dropped)\s+(?:the\s+writer['’]s\s+|stray\s+)?(?:dictation\s+)?filler(?:\s+words?)?(.*)$/i;
const FILLER_TAIL = /\s+from\s+(?:the\s+)?(?:narration|transcript|scene|start|beginning)$/i;
const FILLER_WORD = /^(?:um+|uh+|erm+|er|ah+|hm+|haha+|heh+|(?:stray\s+)?laughter)$/i;

function isFillerRemark(message: string): boolean {
  const match = FILLER_PREFIX.exec(message.trim().replace(/[.!?]$/, ""));
  if (!match) return false;
  let rest = match[1]!.trim().replace(FILLER_TAIL, "").trim();
  if (!rest) return true;
  if (rest.startsWith(":")) rest = rest.slice(1).trim();
  else if (rest.startsWith("(") && rest.endsWith(")")) rest = rest.slice(1, -1).trim();
  if (!rest) return false;
  return rest.split(/\s*(?:,\s*(?:and\s+)?|\band\b)\s*/i)
    .every((item) => FILLER_WORD.test(item.replace(/^['"“‘]+|['"”’]+$/g, "")));
}
/** Words of four letters or more that say a remark is a remark, not what it is about. Compared by their first five letters. */
const GENERIC = new Set(["this", "that", "have", "does", "with", "here", "there", "line", "scene", "headi", "speci", "ident", "uncle", "missi"]);
/** What a remark is about: its longer words, cut to five letters so "specify" and "specified" agree. */
const subjects = (message: string): Set<string> =>
  new Set((message.toLowerCase().match(/[\p{L}\p{N}']{4,}/gu) ?? []).map((w) => w.slice(0, 5)).filter((w) => !GENERIC.has(w)));
/** Whether `remark` names nothing that `other` does not. "Location not specified" is not covered by a note about the time of day. */
function covered(remark: string, other: string): boolean {
  const mine = subjects(remark), theirs = subjects(other);
  return mine.size > 0 && [...mine].every((w) => theirs.has(w));
}

/**
 * The take's elements with a note line beside each one that has something to check, for an automatic apply.
 * A note is a script element that never prints: it stays on the page until the writer deletes it. It goes above
 * the line it is about, above the cue when that line is speech, and below a scene heading so it stays in the
 * scene. A finding about the take as a whole goes on its first line.
 *
 * Each point is written once. The model often says in its own words what the app already says about a line
 * ("No speaker is identified" beside "This line has no speaker"), and repeats a line's remark as a remark on the
 * take. A model remark that names nothing another note does not is left out; of two model remarks on one point
 * the fuller one is kept. Its doubt on a cue the app has already marked is left out too: a cue holds nothing but
 * the speaker. A remark with a subject of its own is always kept.
 */
export function withCheckNotes(take: TakeResult): { elements: ProposedElement[]; marked: number } {
  const lineOf = (d: TakeDiagnostic): number => {
    let at = d.elementIndex !== null && take.elements[d.elementIndex] ? d.elementIndex : 0;
    while (at > 0 && (take.elements[at]!.type === "dialogue" || take.elements[at]!.type === "parenthetical")) at--;
    return at;
  };
  const shown = take.diagnostics.filter((d) => NOTES.has(d.code) && !QUIET.has(d.code)
    && !(d.code === "model_warning" && isFillerRemark(d.message)));
  const appLines = new Set(shown.filter((d) => !MODEL_NOTES.has(d.code) && d.elementIndex !== null).map(lineOf));
  const kept: { at: number; message: string; model: boolean }[] = [];
  // Findings about a line first, so a remark on the whole take is compared with all of them.
  for (const d of [...shown.filter((d) => d.elementIndex !== null), ...shown.filter((d) => d.elementIndex === null)]) {
    const at = lineOf(d), model = MODEL_NOTES.has(d.code);
    if (model && d.elementIndex !== null && take.elements[d.elementIndex]?.type === "character" && appLines.has(at)) continue;
    if (kept.some((k) => k.at === at && k.message === d.message)) continue;
    if (model) {
      const near = kept.filter((k) => d.elementIndex === null || k.at === at);
      if (near.some((k) => covered(d.message, k.message))) continue;
      // The same point in fewer words, also from the model: this remark takes its place on that line.
      const shorter = near.find((k) => k.model && covered(k.message, d.message));
      if (shorter) { shorter.message = d.message; continue; }
    }
    kept.push({ at, message: d.message, model });
  }
  const marks = new Map<number, string[]>();
  for (const { at, message } of kept) marks.set(at, [...(marks.get(at) ?? []), message]);
  const elements = take.elements.flatMap((element, i) => {
    const messages = marks.get(i);
    if (!messages) return [element];
    const note: ProposedElement = { type: "note", text: CHECK_PREFIX + messages.join(" "), uncertainty: "" };
    return element.type === "sceneHeading" ? [element, note] : [note, element];
  });
  return { elements, marked: marks.size };
}

export type ProgressStage = "saved" | "transcribing" | "formatting" | "done";

export interface TakeProgress {
  takeId: number;
  stage: ProgressStage;
}

export interface PrepareResult {
  engine: SpeechEngineName;
  /** Time to load the speech model. About 17 seconds the first time on a machine, then under a second. */
  speechMs: number;
  /** Which formatter is active when preparing finished. */
  formattedBy?: FormattedBy;
  /** Set when the formatting model could not be warmed; speech is still ready. */
  modelWarning?: string;
}

export interface HelperStatus {
  ok: boolean;
  path: string;
  message: string;
}

export interface ServerStatus {
  ok: boolean;
  /** The server answered its model list. False when it is not running or not reachable. */
  reachable?: boolean;
  models: string[];
  message: string;
}

export interface CheckResult {
  helper: HelperStatus;
  server: ServerStatus;
}

export interface SpeechModelProgress {
  completedBytes: number;
  totalBytes: number;
}

export interface SpeechModelStatus {
  installed: boolean;
  /** True when the weights came from the app bundle instead of a user download (cannot be removed from app data). */
  bundled: boolean;
  /** True when the active engine needs Parakeet downloaded before recording can begin. */
  required: boolean;
  downloading: boolean;
  totalBytes: number;
  diskBytes: number;
  progress?: SpeechModelProgress;
  license: string;
  licenseUrl: string;
  provenance: string;
}

export type MicStatus = "granted" | "denied" | "restricted" | "not-determined" | "unknown";
