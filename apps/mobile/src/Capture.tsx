import { useEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import { AppState, KeyboardAvoidingView, Linking, PanResponder, Pressable, TextInput, View } from "react-native";
import type { Capture as Draft, Passage } from "./store";
import type { Outcome } from "./outbox";
import { useSpeech } from "./useSpeech";
import { Action, Bar, c, Caption, errorText, Label, NavBar, Symbol } from "./ui";

/** The screen Cold Open Remote opens on: type or tap the mic, and the note is kept from the first keystroke. */
export function Capture({ initial, script, paired = script !== null, connected = paired, refused, ended, waiting, keep, save, delivery,
  activity, reader, readerLabel }: {
  initial: Draft;
  /** The paired script's title once the Mac has sent it, or null. */
  script: string | null;
  /** A Mac is paired (the pairing may still be out of reach). */
  paired?: boolean;
  /** The pairing is live right now, so a saved note goes straight to the Mac. */
  connected?: boolean;
  /** Why the Mac, though reached, won't take what is waiting. */
  refused?: string;
  /** The pairing ended; notes wait for the next one. */
  ended?: boolean;
  /** Notes saved before pairing, waiting for a Mac. */
  waiting: number;
  keep(draft: Draft): void;
  /** Saves the note; its ID when it is queued for the paired Mac, or null when it waits for a pairing. */
  save(text: string, row: Passage | null): string | null;
  /** How far a queued note has got: delivered or accepted means the Mac has it. */
  delivery?(id: string): Outcome | undefined;
  /** Opens what this iPhone has saved, when no Mac is paired and Status can't. */
  activity?(): void;
  reader(): void; readerLabel: string;
}) {
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const [text, updateText] = useState(initial.text), [row, setRow] = useState(initial.row);
  // The last saved note: its ID when it was queued for the paired Mac, null when it waits for a pairing.
  const [saved, setSaved] = useState<{ id: string | null } | null>(null), [saveError, setSaveError] = useState("");
  const state = useRef({ text, row });
  state.current = { text, row };
  function update(next: Draft) {
    updateText(next.text); setRow(next.row); setSaved(null);
    try { keep(next); setSaveError(""); }
    catch { setSaveError("Your iPhone couldn’t save this edit. Copy the text before leaving."); }
  }
  const prefix = useRef("");
  const mic = useSpeech(() => { prefix.current = state.current.text.trimEnd(); },
    spoken => update({ row: state.current.row, text: [prefix.current, spoken].filter(Boolean).join(prefix.current.endsWith("\n") ? "" : " ") }));
  const { phase } = mic;
  function commit() {
    const { text, row } = state.current;
    if (!text.trim()) return;
    try {
      const id = save(text, row);
      // Cleared here too, so a second commit in the same moment (Save and leaving the app) finds nothing to file.
      state.current = { text: "", row: null };
      updateText(""); setRow(null); setSaveError(""); mic.setError("");
      setSaved({ id });
      input.current?.focus();
    } catch (e) { setSaveError(errorText(e)); }
  }
  // Leaving the app files the note, so "open, speak, close" is the whole job.
  // Leaving mid-take stops recognition (useSpeech); the note is filed once its last words arrive.
  const latest = useRef({ phase, commit }), filePending = useRef(false), savePending = useRef(false);
  latest.current = { phase, commit };
  useEffect(() => {
    const watch = AppState.addEventListener("change", s => {
      if (s !== "background") return;
      if (latest.current.phase === "idle") latest.current.commit(); else filePending.current = true;
    });
    return () => watch.remove();
  }, []);
  useEffect(() => {
    if (phase !== "idle") return;
    // Leaving the app files the note whatever happened; a Save waits on dictation that ended without an error.
    const leaving = filePending.current, saving = savePending.current;
    filePending.current = false; savePending.current = false;
    if (leaving || (saving && !mic.error)) commit();
  }, [phase]);
  // Save while dictating is Stop then Save: dictation ends, and the note is saved once its last words arrive.
  function saveNow() {
    if (phase === "idle") { commit(); return; }
    savePending.current = true;
    if (phase === "listening" || phase === "starting") mic.finish();
  }
  const swipe = useMemo(() => PanResponder.create({
    onMoveShouldSetPanResponder: (_, g) => Math.abs(g.dx) > 24 && Math.abs(g.dx) > Math.abs(g.dy) * 2,
    onPanResponderRelease: (_, g) => { if (g.dx < -60) reader(); },
  }), [reader]);
  const listening = phase === "listening";
  // Say only what is true: sent once the Mac has it, otherwise where the note is waiting.
  const outcome = saved?.id ? delivery?.(saved.id) : undefined;
  const savedText = !saved ? ""
    : !saved.id ? "Saved on this iPhone. Pair with your Mac to send it to Notes."
    : outcome === "delivered" || outcome === "accepted" ? script ? `Sent to Notes in “${script}” on your Mac.` : "Sent to Notes on your Mac."
    : outcome === "ignored" ? "Your Mac received this note, then discarded it."
    : outcome === "rejected" ? "Your Mac didn’t take this note. Open Script, then Status, to see why."
    : ended ? "This pairing ended before your Mac confirmed this note. A copy stays on this iPhone, in Status."
    : refused ? "Saved on this iPhone."
    : connected ? "Saved on this iPhone. Sending it to your Mac."
    : "Saved on this iPhone. It goes to your Mac once this iPhone connects.";
  const done = outcome === "delivered" || outcome === "accepted" || outcome === "ignored";
  const failed = outcome === "rejected" || (!!saved?.id && !!ended && !done);
  const waitingText = waiting > 0 ? `${waiting === 1 ? "1 note is" : `${waiting} notes are`} waiting for your Mac.` : "";
  return <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }} {...swipe.panHandlers}>
    <NavBar title="Note" leading={<Action label={readerLabel} icon="doc.text" press={reader} />}
      trailing={<Action label="Save" disabled={phase === "idle" && !text.trim()} press={saveNow} />} />
    <View style={{ flex: 1, padding: 20, gap: 12 }}>
      {paired && <Caption>{ended ? "Pairing ended. Open Script to pair again."
        : refused ? refused
        : connected ? script ? `For “${script}”` : "Connected to your Mac."
        : "Mac disconnected. Notes will send when it reconnects."}</Caption>}
      {row && <View style={{ flexDirection: "row", alignItems: "center", gap: 8, borderLeftWidth: 2, borderColor: c.accent, paddingLeft: 12 }}>
        <View style={{ flex: 1 }}>
          <Caption>{row.scene ? `${row.scene} · attached passage` : "Attached passage"}</Caption>
          <Label numberOfLines={2} style={{ fontFamily: "CourierPrime_400Regular", marginTop: 4 }}>{row.text || "Empty paragraph"}</Label>
        </View>
        <Action label="Detach" press={() => update({ text, row: null })} />
      </View>}
      <TextInput ref={input} multiline autoFocus editable={phase === "idle"} accessibilityLabel="Note text"
        value={text} onChangeText={value => update({ text: value, row })} maxLength={20000}
        scrollEnabled
        style={{ flex: 1, textAlignVertical: "top", fontSize: 20, color: c.ink }} />
      {savedText ? <Label accessibilityRole="alert" style={{ color: failed ? c.danger : done ? c.green : c.sub }}>{savedText}</Label> : null}
      {saveError ? <Label accessibilityRole="alert" style={{ color: c.danger }}>{saveError}</Label> : null}
      {mic.error ? <View style={{ gap: 8 }}>
        <Label accessibilityRole="alert" style={{ color: c.danger }}>{mic.error}</Label>
        {/Allow Microphone/i.test(mic.error) && <Action label="Open Settings" press={() => void Linking.openSettings()} />}
      </View> : null}
      {activity ? <Action label={waitingText || "Activity"} icon="tray.full" press={activity} />
        : waitingText && <Caption>{waitingText}</Caption>}
    </View>
    <Bar><View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", padding: 10,
      borderTopWidth: 0.5, borderColor: c.line, backgroundColor: c.page }}>
      <Pressable accessibilityRole="button" accessibilityLabel={listening ? "Stop dictation" : "Dictate a note"}
        accessibilityHint="Tap to start, tap again to stop." disabled={phase === "starting" || phase === "finishing"}
        onPress={mic.toggle} style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 10, minHeight: 52,
          paddingHorizontal: 22, borderRadius: 26, opacity: pressed ? 0.7 : 1,
          backgroundColor: listening ? c.danger : c.accent })}>
        <Symbol name={listening ? "stop.fill" : "mic.fill"} size={22} color="white" />
        <Label numberOfLines={1} maxFontSizeMultiplier={1.35} style={{ color: "white", fontWeight: "600" }}>
          {listening ? "Stop" : phase === "starting" ? "Starting…" : phase === "finishing" ? "Finishing…" : "Dictate"}</Label>
      </Pressable>
    </View></Bar>
  </KeyboardAvoidingView>;
}
