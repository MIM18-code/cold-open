// One take, start to finish: WAV bytes to a temp file, the speech helper, then the formatter (local, or the writer's AI provider) and
// the checks in @screenplay/dictation. Spoken edit commands are pulled out first. The pipeline takes its
// speech engine and formatter as arguments so tests can run it without the helper or a model server.
import {
  type Diagnostic, type Element, type Formatter, MAX_TRANSCRIPT, type Proposal, type SpeechEngine, type Transcript,
  cueKey, formatTake, normalizedSpokenHeading, omittedStoryWords, shortcutErrors, unspokenCues,
} from "@screenplay/dictation";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type FormattedBy, type FormatTextRequest, type ProcessAudioRequest, type ProgressStage, type ProposedElement, type TakeContext, type TakeResult,
  parentheticalText, toEngineType,
} from "../../shared/channels/dictation.ts";
import { extractEditCommands } from "./commands.ts";
import type { DictationConfig } from "./config.ts";
import { diagnoseTake, explainError } from "./errors.ts";
import { wavInfo } from "./wav-info.ts";

export interface PipelineDeps {
  speech(config: DictationConfig): SpeechEngine | Promise<SpeechEngine>;
  /** May decide asynchronously (is the writer's AI provider ready?). A `formattedBy` on it is reported with the take. */
  formatter(config: DictationConfig): (Formatter & { formattedBy?: FormattedBy }) | Promise<Formatter & { formattedBy?: FormattedBy }>;
  now?: () => number;
}

export type Progress = (stage: ProgressStage) => void;

/** The context object Writers Block's prompt expects. */
export function modelContext(context: TakeContext): Record<string, unknown> {
  return {
    characters: context.characters,
    locations: context.locations,
    current_heading: context.currentHeading,
    reference_text: context.referenceText,
    previous_elements: context.previousElements,
  };
}

export class DictationPipeline {
  private readonly prepared = new Map<string, Promise<number>>();
  private readonly deps: PipelineDeps;

  constructor(deps: PipelineDeps) {
    this.deps = deps;
  }

  private now(): number {
    return (this.deps.now ?? performance.now.bind(performance))();
  }

  private key(config: DictationConfig): string {
    return [config.helperPath, config.engine, config.whisperModel].join("|");
  }

  /** Load the speech model once per engine and helper; later calls return at once. Resolves to the load time. */
  prepare(config: DictationConfig): Promise<number> {
    const key = this.key(config);
    let pending = this.prepared.get(key);
    if (!pending) {
      const start = this.now();
      pending = Promise.resolve(this.deps.speech(config)).then((engine) => engine.prepare()).then(() => this.now() - start);
      this.prepared.set(key, pending);
      pending.catch(() => this.prepared.delete(key));
    }
    return pending;
  }

  /** Forget cached preparation state (for example after a speech model is removed or re-downloaded). */
  resetPrepared(engine?: string): void {
    if (!engine) {
      this.prepared.clear();
      return;
    }
    for (const key of this.prepared.keys()) {
      if (key.split("|")[1] === engine) this.prepared.delete(key);
    }
  }

  private async transcribe(file: string, config: DictationConfig): Promise<Transcript> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.prepare(config);
        const engine = await this.deps.speech(config);
        return await engine.transcribe(file);
      } catch (error) {
        // The helper restarted and forgot its engines: load again, once.
        const lost = /Prepare .* first|Speech helper exited/.test((error as Error).message);
        if (!lost || attempt > 0) throw new Error(explainError(error, config));
        this.prepared.delete(this.key(config));
      }
    }
  }

  async processAudio(request: ProcessAudioRequest, config: DictationConfig, progress: Progress = () => {}): Promise<TakeResult> {
    const started = this.now();
    const info = wavInfo(request.audio);
    if (info.seconds < 0.2) throw new Error("The recording is too short.");
    // The recording sits in a private temp folder only while the helper reads it.
    const folder = await mkdtemp(join(tmpdir(), "screenplay-dictation-"));
    let transcript: Transcript;
    const heardAt = { start: 0, end: 0 };
    try {
      const file = join(folder, "take.wav");
      await writeFile(file, request.audio);
      progress("saved");
      progress("transcribing");
      heardAt.start = this.now();
      transcript = await this.transcribe(file, config);
      heardAt.end = this.now();
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
    const text = transcript.text.trim();
    if (!text) throw new Error("No speech was found in the recording. Check the microphone and try again.");
    if (request.transcribeOnly) {
      const transcribeMs = heardAt.end - heardAt.start;
      return {
        takeId: request.takeId, source: "audio", transcript: text, engine: transcript.engine, audioSeconds: transcript.audioSeconds,
        elements: [], diagnostics: [], warnings: [], commands: [], timings: { transcribeMs, formatMs: 0, totalMs: this.now() - started },
      };
    }
    const take = await this.formatText(text, request, config, progress);
    return {
      ...take, source: "audio", engine: transcript.engine, audioSeconds: transcript.audioSeconds,
      timings: { ...take.timings, transcribeMs: heardAt.end - heardAt.start, totalMs: this.now() - started },
    };
  }

  async processText(request: FormatTextRequest, config: DictationConfig, progress: Progress = () => {}, signal?: AbortSignal): Promise<TakeResult> {
    signal?.throwIfAborted();
    const started = this.now();
    const text = request.text.trim();
    if (!text) throw new Error("There is no text to format.");
    const take = await this.formatText(text, request, config, progress, signal);
    signal?.throwIfAborted();
    return { ...take, timings: { ...take.timings, totalMs: this.now() - started } };
  }

  private async formatText(
    text: string, request: { takeId: number; context: TakeContext; extractCommands?: boolean }, config: DictationConfig, progress: Progress, signal?: AbortSignal,
  ): Promise<TakeResult> {
    const { commands, rest } = request.extractCommands === false ? { commands: [], rest: text } : extractEditCommands(text);
    const result: TakeResult = {
      takeId: request.takeId, source: "text", transcript: text, elements: [], diagnostics: [], warnings: [], commands,
      timings: { transcribeMs: 0, formatMs: 0, totalMs: 0 },
    };
    if (rest.trim()) {
      progress("formatting");
      const start = this.now();
      let formatter: (Formatter & { formattedBy?: FormattedBy }) | undefined;
      try {
        if (rest.length > MAX_TRANSCRIPT) {
          throw new Error(`A take can hold ${MAX_TRANSCRIPT.toLocaleString("en-US")} characters; this one has ${rest.length.toLocaleString("en-US")}. Split it into smaller takes.`);
        }
        formatter = await this.deps.formatter(config);
        const { proposal, diagnostics: rawDiagnostics } = await formatTake(formatter, rest, modelContext(request.context),
          { cast: request.context.characters, introduced: request.context.introduced, signal, mergeUnresolved: false });
        // A character cue with no speaker name ("", "?", "(V.O.)") becomes a visible UNKNOWN stand-in so it formats
        // with an unknown_speaker finding instead of holding the take. A cue with no dialogue still holds via empty_speech.
        for (const element of proposal.elements) {
          if (element.type === "character" && !cueKey(element.text)) {
            const ext = /\s*(\([^)]*\))\s*$/u.exec(element.text)?.[1];
            element.text = ext ? `UNKNOWN ${ext}` : "UNKNOWN";
          }
        }
        const diagnostics = inferMissingHeadingTimes(proposal, rawDiagnostics, request.context.currentHeading, rest);
        result.autoApplyErrors = [...new Set(shortcutErrors(proposal, rest, { notesBlock: false }).map(plainDiagnostic))];
        // The omitted-words note alone does not stop an automatic apply (autoApplySafe), because cue words raise it.
        // When anything other than a cue went missing with them, that does: pronouns and "and" included, which the
        // check above forgives.
        const lost = diagnostics.some((d) => d.code === "omitted_words") ? omittedStoryWords(proposal, rest) : [];
        if (lost.length && !result.autoApplyErrors.some((e) => e.startsWith("Some dictated words were omitted"))) {
          result.autoApplyErrors.push("Some dictated words were omitted: " + lost.join(", "));
        }
        result.elements = proposal.elements.map((element): ProposedElement => ({
          type: toEngineType(element.type),
          text: element.type === "parenthetical" ? parentheticalText(element.text) : element.text,
          uncertainty: element.uncertainty,
        }));
        result.warnings = proposal.warnings.map(plainDiagnostic);
        result.diagnostics = diagnostics.map((d) => ({ code: d.code, severity: d.severity, message: plainDiagnostic(d.message), elementIndex: d.element_index }));
        for (const index of unspokenCues(proposal, rest)) {
          result.diagnostics.push({ code: "guessed_speaker", severity: "warning", elementIndex: index,
            message: `You didn't name the speaker here. Check that ${proposal.elements[index]!.text} is right.` });
        }
      } catch (error) {
        Object.assign(result, diagnoseTake(error, config));
      }
      if (formatter?.formattedBy) result.formattedBy = { ...formatter.formattedBy };
      result.timings.formatMs = this.now() - start;
    }
    progress("done");
    return result;
  }
}

const HEADING_TIME_RE = /\s+-\s+(DAY|NIGHT|MORNING|EVENING|AFTERNOON|DAWN|DUSK|LATER|CONTINUOUS)\s*$/i;
const TIME_CUES: readonly [RegExp, string][] = [
  [/\b(?:night|midnight|darkness|moonlight|stars|bedtime|asleep)\b/i, "NIGHT"],
  [/\b(?:dawn|sunrise)\b/i, "DAWN"],
  [/\b(?:morning|breakfast)\b/i, "MORNING"],
  [/\b(?:dusk|sunset)\b/i, "DUSK"],
  [/\b(?:evening|dinner)\b/i, "EVENING"],
  [/\bafternoon\b/i, "AFTERNOON"],
];
const MISSING_TIME_MENTION = /\btime\s+of\s+day\b/i;
const MISSING_TIME_ABSENT = /\b(?:no|not|missing|omits?|omitted|omitting|absent|unspecified|without|lacks?|lacking|never|doesn't|didn't|wasn't|unclear)\b/i;
const MISSING_TIME_OTHER_CONCERN = /\b(?:and|but|also|however|location|place|setting|interior|exterior|speaker|character|dialogue|action|pronoun|contradict|correction|filler|order)\b/i;

function extractHeadingTime(heading: string): string | null {
  const match = HEADING_TIME_RE.exec(heading.trim());
  return match ? match[1]!.toUpperCase() : null;
}

function inferTimeFromText(text: string): string {
  for (const [pattern, time] of TIME_CUES) {
    if (pattern.test(text)) return time;
  }
  return "DAY";
}

function isMissingTimeRemark(message: string): boolean {
  const trimmed = message.trim().replaceAll("’", "'").replace(/[.!?]+$/u, "");
  if (!trimmed || /[;!?]|(?<!\b(?:INT|EXT))\.\s/i.test(trimmed)) return false;
  return MISSING_TIME_MENTION.test(trimmed) && MISSING_TIME_ABSENT.test(trimmed) && !MISSING_TIME_OTHER_CONCERN.test(trimmed);
}

function sceneTextForHeading(elements: Element[], headingIndex: number, transcript: string): string {
  const headingCount = elements.filter((e) => e.type === "scene_heading").length;
  if (headingCount <= 1) return transcript;
  const start = elements.slice(0, headingIndex).some((e) => e.type === "scene_heading") ? headingIndex : 0;
  let end = elements.length;
  for (let j = headingIndex + 1; j < elements.length; j++) {
    if (elements[j]!.type === "scene_heading") {
      end = j;
      break;
    }
  }
  return elements.slice(start, end).map((e) => e.source_quote).join(" ");
}

/**
 * Fill in missing scene heading times of day from the active scene heading, earlier headings in the take,
 * clear time cues in the scene text, or DAY by default. Strips diagnostics and warnings that only flagged
 * the resolved missing time of day.
 */
function inferMissingHeadingTimes(
  proposal: Proposal, diagnostics: Diagnostic[], currentHeading: string, transcript: string,
): Diagnostic[] {
  let lastTime = extractHeadingTime(currentHeading);
  const inferredIndices = new Set<number>();
  proposal.elements.forEach((element, index) => {
    if (element.type !== "scene_heading") return;
    const spoken = normalizedSpokenHeading(element.source_quote);
    const spokenTime = spoken ? extractHeadingTime(spoken) : null;
    if (spoken && spokenTime) {
      if (!extractHeadingTime(element.text)) element.text = spoken;
      lastTime = spokenTime;
      return;
    }
    if (spoken && !spoken.includes(" - ")) {
      const existing = extractHeadingTime(element.text), next = proposal.elements[index + 1];
      // A time the model took from the action right below ("into the winter night") counts before the last scene's time.
      // "Day" is too common a word to count.
      const said = existing && existing !== "DAY" && next?.type === "action" && new RegExp(`\\b${existing}\\b`, "i").test(next.text) ? existing : null;
      const inferred = said ?? lastTime ?? inferTimeFromText(sceneTextForHeading(proposal.elements, index, transcript));
      const base = (existing ? element.text.trim().replace(HEADING_TIME_RE, "") : element.text.trim()).replace(/[\s,;:-]+$/u, "");
      if (base && !base.includes(" - ")) {
        element.text = `${base} - ${inferred}`;
        lastTime = inferred;
        inferredIndices.add(index);
        if (element.uncertainty && isMissingTimeRemark(element.uncertainty)) {
          element.uncertainty = "";
        }
        return;
      }
    }
    const explicit = extractHeadingTime(element.text);
    if (explicit) {
      lastTime = explicit;
      return;
    }
    const base = element.text.trim().replace(/[\s,;:-]+$/u, "");
    if (!base || base.includes(" - ")) return;
    const inferred = lastTime ?? inferTimeFromText(sceneTextForHeading(proposal.elements, index, transcript));
    element.text = `${base} - ${inferred}`;
    lastTime = inferred;
    inferredIndices.add(index);
    if (element.uncertainty && isMissingTimeRemark(element.uncertainty)) {
      element.uncertainty = "";
    }
  });
  if (!inferredIndices.size) return diagnostics;
  proposal.warnings = proposal.warnings.filter((w) => !isMissingTimeRemark(w));
  return diagnostics.filter((d) => {
    if (d.code === "uncertain" && d.element_index !== null && inferredIndices.has(d.element_index) && isMissingTimeRemark(d.message)) {
      return false;
    }
    if (d.code === "model_warning" && isMissingTimeRemark(d.message)) {
      return false;
    }
    return true;
  });
}

/** The source checks speak to the model in its own field names; a writer sees what they mean, wherever they show. */
export function plainDiagnostic(message: string): string {
  return message
    .replace("Choose the speaker before committing or exporting.", "This line has no speaker. Put the character's name in the cue.")
    .replace(/Element (\d+): source_quote must be an exact substring of current_transcript\./g,
      "Line $1 isn't in your original text. Check the wording.")
    .replace(/Omission (\d+): source_quote is not in current_transcript\./g,
      "Removed-words note $1 quotes words that aren't in your original text.");
}
