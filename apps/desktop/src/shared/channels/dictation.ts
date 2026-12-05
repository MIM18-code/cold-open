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
 * Whether a take may go into the script without the writer reviewing it first.
 *
 * Every note still sends a take to review, with one exception: `omitted_words`. It appears whenever four or more
 * spoken words are absent from the result, and it counts the cue words the formatter is meant to drop ("interior",
 * "says"), so any scene with a heading and a few lines of dialogue carries it. Stopping on it made automatic
 * formatting give up on exactly those scenes. Words that really went missing are not lost by letting it through:
 * the formatter's own list, `autoApplyErrors`, names them ("Some dictated words were omitted: ...") and must be empty.
 */
export function autoApplySafe(take: TakeResult): boolean {
  return take.autoApplyErrors?.length === 0 && !take.error && !take.needsFormatterSetup && !take.commands.length &&
    !take.warnings.length && take.diagnostics.every((d) => d.code === "omitted_words" && d.severity === "warning") &&
    !take.elements.some((e) => e.uncertainty) && take.elements.length > 0;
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
  models: string[];
  message: string;
}

export interface CheckResult {
  helper: HelperStatus;
  server: ServerStatus;
}

export type MicStatus = "granted" | "denied" | "restricted" | "not-determined" | "unknown";
