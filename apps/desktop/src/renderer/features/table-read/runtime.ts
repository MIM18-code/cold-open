import { NARRATOR } from "@screenplay/engine";
import { TABLE_READ, type ReadEngine, type SynthesisResult } from "../../../shared/channels/table-read.ts";
import { app } from "../../core/app.ts";
import { desktop } from "../../core/platform.ts";
import { browserAudio, browserAudioGroup, browserGap, ReadPlayer } from "./player.ts";
import { pronounce } from "./pronunciation.ts";

let playback: ReadPlayer | undefined;
let currentEngine: ReadEngine = "system";
let currentVoices: Record<string, string> = {};
let currentPronunciations: unknown = [];
let sessionReset: (() => void) | undefined;

export function currentPlayback(): ReadPlayer | undefined {
  return playback;
}

export function getPlaybackVoices(): Record<string, string> {
  return currentVoices;
}

export function setPlaybackConfig(engine: ReadEngine, voices: Record<string, string>, pronunciations: unknown): void {
  currentEngine = engine;
  currentVoices = voices;
  currentPronunciations = pronunciations;
}

export function registerSessionReset(fn: () => void): void {
  sessionReset = fn;
}

export function runSessionReset(): void {
  sessionReset?.();
}

export function getReader(): ReadPlayer {
  return playback ??= new ReadPlayer({
    async synthesize(cue) {
      const voice = currentVoices[cue.speaker];
      if (!voice) throw new Error(`Choose a voice for ${cue.speaker === NARRATOR ? "the narrator" : cue.speaker}.`);
      const result = await desktop.invoke<SynthesisResult>(TABLE_READ.synthesize, {
        id: crypto.randomUUID(),
        engine: currentEngine,
        voice,
        text: pronounce(cue.text, currentPronunciations),
      });
      return result.audio;
    },
    audio: browserAudio,
    audioGroup: browserAudioGroup,
    gap: browserGap,
    cancel: () => desktop.invoke(TABLE_READ.cancel),
    highlight(cue) {
      const span = cue?.source?.[0];
      if (span && app.session.path) {
        localStorage.setItem(`tableRead.resume:${app.session.path}`, JSON.stringify({ paragraphId: span.paragraphId, offset: span.from }));
      }
      app.editor?.setDecorations("table-read", cue ? cue.paragraphIds.filter((id) => app.session.doc.has(id)).map((paragraphId) => ({ paragraphId, className: "table-read-speaking" })) : []);
      if (cue?.paragraphIds[0] && app.session.doc.has(cue.paragraphIds[0]) && app.setting("tableRead.follow", true)) app.editor?.revealParagraph(cue.paragraphIds[0], { select: false });
    },
  });
}
