import { useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import { NativeModule, requireNativeModule } from "expo";
import { errorText } from "./errors";
import { speechError } from "./speech-errors";

declare class Speech extends NativeModule<{
  result: (e: { text: string }) => void; ended: (e: { error?: string }) => void;
}> {
  authorize(): Promise<boolean>; start(): Promise<void>; finish(): void; cancel(): void;
}
const speech = requireNativeModule<Speech>("InklotLocalSpeech");
// How long to wait for the recognizer's last words after Stop before giving up on them.
const FINISH_LIMIT = 5000;
// How long the recognizer may take to start. Starting the audio session can take seconds; past this it is stuck,
// and the Capture screen's button is off while starting, so nothing else would end it.
const START_LIMIT = 15000;
export type SpeechPhase = "idle" | "starting" | "listening" | "finishing";
// Every screen shares one recognizer. Presses are numbered across all screens, and `newest` is the press that last
// started it, so a start that answers late for a closed screen cannot stop the recognizer a new screen has started.
let presses = 0, newest = 0;
// The last take's start. A new take waits for it to answer, or for its start limit to give it up: a take given up
// while its start was still pending can start after all, and two starts at once could leave two recognition tasks,
// the older one's end stopping the newer take. Each native start clears what the one before it left running, and a
// start cancelled while it waited for the audio session turns nothing on.
let lastStart: Promise<void> = Promise.resolve();

/** On-device dictation. `begin` runs as a take starts; `heard` gets the take's whole transcript so far.
 * Events reach only the screen that started the take, so a hidden screen never receives another's words. */
export function useSpeech(begin: () => void, heard: (text: string) => void) {
  const [phase, setPhase] = useState<SpeechPhase>("idle"), [error, setError] = useState("");
  const held = useRef(false), active = useRef(false), mounted = useRef(true), ending = useRef(false);
  const handlers = useRef({ begin, heard });
  const stall = useRef<ReturnType<typeof setTimeout>>(undefined);
  // Counts presses, so a start the give-up timer abandoned cannot answer for a later press.
  const run = useRef(0), startedBy = useRef(0);
  handlers.current = { begin, heard };
  useEffect(() => {
    mounted.current = true;
    const result = speech.addListener("result", e => { if (active.current) handlers.current.heard(e.text); });
    const end = speech.addListener("ended", e => {
      if (!active.current) return;
      clearTimeout(stall.current);
      active.current = false; held.current = false; setPhase("idle");
      const message = speechError(e.error);
      if (message) setError(message);
    });
    const watch = AppState.addEventListener("change", s => {
      if (s === "background") finish();
    });
    return () => {
      mounted.current = false; held.current = false; clearTimeout(stall.current);
      result.remove(); end.remove(); watch.remove();
      if (active.current) { active.current = false; speech.cancel(); }
    };
  }, []);
  async function start() {
    if (held.current || active.current) return;
    clearTimeout(stall.current);
    held.current = true; ending.current = false; setError(""); setPhase("starting");
    const mine = run.current = ++presses;
    // Set when the start limit gives this take up; its late answer, even a failure, then says nothing.
    let gaveUp = false;
    try {
      if (!(await speech.authorize())) throw new Error("Allow microphone and speech access in Settings.");
      // A release and a new press during authorization: the new press owns `held` and starts the recognizer itself.
      if (mine !== run.current || !mounted.current || !held.current) return;
      handlers.current.begin();
      active.current = true; startedBy.current = mine; newest = mine;
      let answered = false, freeQueue!: () => void;
      // This take's place in the queue of starts: free once its start answers, or once the limit gives it up, so a
      // start that never answers can't hold every later take.
      const slot = new Promise<void>(done => { freeQueue = done; });
      const limit = setTimeout(() => {
        freeQueue();
        if (answered || !active.current || startedBy.current !== mine) return;
        gaveUp = true;
        clearTimeout(stall.current);
        active.current = false; held.current = false; speech.cancel();
        if (mounted.current) { setPhase("idle"); setError("Dictation didn’t start. Try again."); }
      }, START_LIMIT);
      // A take given up while it waited never starts the recognizer.
      const starting = lastStart.then(() => active.current && startedBy.current === mine ? speech.start() : undefined);
      lastStart = slot;
      starting.then(freeQueue, freeQueue);
      try { await starting; } finally { answered = true; clearTimeout(limit); }
      // Stop a recognizer that started late for an abandoned press, unless a newer press on any screen started its own.
      if (mine !== run.current) { if (newest === mine) speech.finish(); return; }
      if (!mounted.current || !held.current) { if (newest === mine) speech.finish(); return; }
      setPhase("listening");
    } catch (e) {
      if (mine !== run.current || gaveUp) return;
      clearTimeout(stall.current);
      active.current = false; held.current = false;
      if (mounted.current) setError(speechError(errorText(e)) || errorText(e));
    } finally { if (mounted.current && !active.current && mine === run.current) setPhase("idle"); }
  }
  // A recognizer that never answers after Stop would leave the note read-only. Cancel it; the words heard so far
  // are already in the note.
  function giveUpLater() {
    clearTimeout(stall.current);
    const owner = startedBy.current;
    stall.current = setTimeout(() => {
      if (!active.current || startedBy.current !== owner) return;
      active.current = false; held.current = false; speech.cancel();
      if (mounted.current) setPhase("idle");
    }, FINISH_LIMIT);
  }
  // Once a take is finishing, asking again (Save, then lifting a held mic) neither re-sends the stop nor restarts the limit.
  function finish() {
    held.current = false;
    if (active.current && !ending.current) { ending.current = true; setPhase("finishing"); speech.finish(); giveUpLater(); }
  }
  return { phase, error, setError, start, finish, toggle: () => active.current || held.current ? finish() : void start(),
    held, active };
}
