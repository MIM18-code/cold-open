import { NARRATOR, plainText, type ReadCue } from "@screenplay/engine";
import { TABLE_READ, type ReadEngine, type SynthesisResult } from "../../../shared/channels/table-read.ts";
import { app } from "../../core/app.ts";
import { desktop } from "../../core/platform.ts";
import { browserAudio, browserAudioGroup, browserGap, ReadPlayer } from "./player.ts";
import { pronounce } from "./pronunciation.ts";
import { cancelSpeech, voiceDownload } from "./voice-download.ts";

let playback: ReadPlayer | undefined;
let currentEngine: ReadEngine = "system";
let currentVoices: Record<string, string> = {};
let currentPronunciations: unknown = [];
let sessionReset: (() => void) | undefined;

export function currentPlayback(): ReadPlayer | undefined {
  return playback;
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

// The page goes along with the reading until the writer types, moves the caret or scrolls. It goes along again on Play,
// Next, Previous and Resume, or once the spoken passage is on screen and the writer has stopped moving.
let following = true, spoken = "";
let place: ReturnType<typeof markPlace> = { caret: null, box: null, top: 0 };
function scroller(): Element | null {
  return typeof document === "undefined" ? null : document.querySelector(".editor-scroll");
}
function markPlace() {
  const at = app.editor?.getSelection() ?? null, box = scroller();
  const line = at && app.session.doc.has(at.head.paragraphId) ? plainText(app.session.doc.paragraph(at.head.paragraphId).runs) : "";
  return { caret: at && JSON.stringify([at, line]), box, top: box?.scrollTop ?? 0 };
}
/** The writer has done something in the script since the page was last placed. Another view in between is no sign of it. */
function movedOn(): boolean {
  const now = markPlace();
  return (!!now.caret && !!place.caret && now.caret !== place.caret) || (!!now.box && now.box === place.box && Math.abs(now.top - place.top) > 1);
}
function spokenOnScreen(): boolean {
  const box = scroller(), area = box?.getBoundingClientRect();
  return !!area && [...box!.querySelectorAll(".table-read-speaking")].some((line) => {
    const at = line.getBoundingClientRect();
    return at.bottom > area.top && at.top < area.bottom;
  });
}
function follow(): void {
  following = true;
  spoken = "";
  place = markPlace();
}
function followTo(cue: ReadCue): void {
  const paragraphId = cue.paragraphIds[0];
  // Simultaneous dialogue is highlighted twice for one passage.
  if (cue.id === spoken || !paragraphId || !app.session.doc.has(paragraphId)) return;
  if (!app.setting("tableRead.follow", true)) return follow();
  spoken = cue.id;
  if (following && !movedOn()) app.editor?.revealParagraph(paragraphId, { select: false });
  else following = spokenOnScreen();
  place = markPlace();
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
    // Stopping the reader, as opening another script does, must not end a voice download: they share one cancel channel.
    cancel: () => voiceDownload().busy ? Promise.resolve() : cancelSpeech(),
    highlight(cue) {
      const span = cue?.source?.[0];
      if (span && app.session.path) {
        localStorage.setItem(`tableRead.resume:${app.session.path}`, JSON.stringify({ paragraphId: span.paragraphId, offset: span.from }));
      }
      app.editor?.setDecorations("table-read", cue ? cue.paragraphIds.filter((id) => app.session.doc.has(id)).map((paragraphId) => ({ paragraphId, className: "table-read-speaking" })) : []);
      if (cue) followTo(cue);
    },
    follow,
  });
}
