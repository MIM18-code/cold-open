// The Dictate panel: the record button and meter, the proposal for the last take, and a box for text
// dictated somewhere else.
import { ELEMENT_LAYOUT, type ElementType } from "@screenplay/engine";
import { useEffect, useMemo, useState, type KeyboardEvent } from "react";

import { CHANNELS } from "../../../shared/api.ts";
import { CHATGPT_USAGE_URL, PLAN_LIMIT_MESSAGE } from "../../../shared/channels/ai.ts";
import { formattedByText, SETTING_DEFAULTS, SETTING_KEYS, type ProposedElement, type TakeResult } from "../../../shared/channels/dictation.ts";
import { useScript, useSessionState, useSetting } from "../../core/hooks.ts";
import { desktop, messageBox } from "../../core/platform.ts";
import { formatAccelerator } from "../../shell/Shell.tsx";
import { openAiSetup } from "../assistant/setup.ts";
import { checkNotes } from "../format-draft/check-notes.ts";
import { formatterGate } from "../format-draft/index.tsx";
import {
  acceptSuggestion, cancelSpeechModelDownload, discardTake, downloadSpeechModel, formatText, ignoreSuggestion, insertPlainTranscript, insertTake,
  keepCommandsAsText, pushStart, pushStop, refreshSpeechModel, retryAudio, setEditing, setScope, toggleRecording, caretParagraph, unresolved,
} from "./controller.ts";
import { findMatches } from "./edits.ts";
import { formatDownloadSize, store, useDictation, type Suggestion } from "./store.ts";

export const SHORTCUT = "CmdOrCtrl+Shift+D";

/** Format, or set up AI first. The text stays in its box until formatting starts. */
async function formatWhenReady(text: string): Promise<void> {
  const format = () => void formatText(text);
  if (await formatterGate.ensure(format)) format();
}

function clock(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
}

export function MicIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <rect x="5.5" y="1" width="5" height="9" rx="2.5" fill="currentColor" />
      <path d="M3 7.5a5 5 0 0 0 10 0M8 12.5V15" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

function SpeechModelCard() {
  const { speechModel, modelDownload } = useDictation();
  useEffect(() => { void refreshSpeechModel(); }, []);
  const downloading = modelDownload.state === "busy" || !!speechModel?.downloading;
  if (!speechModel?.required && !downloading) return null;
  const totalBytes = speechModel?.totalBytes ?? modelDownload.progress?.totalBytes ?? 0;
  const completedBytes = modelDownload.progress?.completedBytes ?? speechModel?.progress?.completedBytes ?? 0;
  const hasPartial = (speechModel?.diskBytes ?? 0) > 0;
  return (
    <section className="dictation-model-card" aria-label="Offline speech engine download">
      {downloading ? (
        <div className="dictation-model-progress" role="status">
          <span>Downloading offline speech engine…</span>
          <progress aria-label="Offline speech engine download" value={completedBytes} max={totalBytes || 1} />
          <div className="dictation-row">
            <span className="dictation-hint">{formatDownloadSize(completedBytes)} / {formatDownloadSize(totalBytes)}</span>
            <button type="button" className="button" onClick={() => void cancelSpeechModelDownload()}>Cancel</button>
          </div>
        </div>
      ) : (
        <div className="dictation-row">
          <button type="button" className="button primary" onClick={() => void downloadSpeechModel()}>
            {hasPartial ? "Resume speech engine download" : "Download offline speech engine"}
          </button>
          {totalBytes > 0 && <span className="dictation-hint">{formatDownloadSize(totalBytes)}</span>}
        </div>
      )}
      {modelDownload.message ? (
        <p className={modelDownload.state === "error" ? "dictation-note-error" : "dictation-hint"} role={modelDownload.state === "error" ? "alert" : "status"}>
          {modelDownload.message}
        </p>
      ) : null}
    </section>
  );
}

function Capture() {
  const { phase, level, seconds: elapsed, speechModel, modelDownload } = useDictation();
  const [mode] = useSetting(SETTING_KEYS.mode, SETTING_DEFAULTS.mode);
  const recording = phase === "recording";
  const busy = phase === "working" || modelDownload.state === "busy" || !!speechModel?.downloading || !!speechModel?.required;
  const push = mode === "push";
  const label = recording ? (push ? "Release to stop" : "Stop") : push ? "Hold to talk" : "Start dictation";
  const space = (event: KeyboardEvent, down: boolean) => {
    if (!push || event.key !== " " || event.repeat) return;
    event.preventDefault();
    void (down ? pushStart() : pushStop());
  };
  return (
    <section className="dictation-capture">
      <SpeechModelCard />
      <button className={`dictation-mic ${recording ? "on" : ""}`} disabled={busy} aria-pressed={recording}
        onClick={push ? undefined : () => void toggleRecording()}
        onPointerDown={push ? () => void pushStart() : undefined}
        onPointerUp={push ? () => void pushStop() : undefined}
        onPointerLeave={push && recording ? () => void pushStop() : undefined}
        onKeyDown={(event) => space(event, true)} onKeyUp={(event) => space(event, false)}>
        <MicIcon /> {label}
      </button>
      <div className="dictation-meter" role="meter" aria-label="Microphone level" aria-valuemin={0} aria-valuemax={1} aria-valuenow={level}>
        <div className="dictation-meter-fill" style={{ width: `${Math.round(level * 100)}%` }} />
      </div>
      <div className="dictation-hint">
        {recording ? `Listening ${clock(elapsed)}` : `Press ${formatAccelerator(SHORTCUT)} to start and stop.`}
      </div>
      <p className="dictation-hint">Dictation replaces selected text or goes at the end of the script.</p>
    </section>
  );
}

function ElementPreview({ element, flagged }: { element: ProposedElement; flagged: string }) {
  const layout = ELEMENT_LAYOUT[element.type as ElementType];
  const width = 6;
  const style = {
    marginLeft: `${((layout.left - 1.5) / width) * 100}%`,
    marginRight: `${((7.5 - layout.right) / width) * 100}%`,
    textAlign: layout.align,
    textTransform: layout.caps ? ("uppercase" as const) : undefined,
    fontStyle: layout.italic ? "italic" : undefined,
  };
  return (
    <div className={`dictation-el dictation-el-${element.type} ${flagged ? "flagged" : ""}`} style={style} title={flagged || undefined}>
      {element.text}
    </div>
  );
}

function Transcript({ take, editing, editText, inserted, readOnly, showInlineInsert }: {
  take: TakeResult; editing: boolean; editText: string; inserted: boolean; readOnly: boolean; showInlineInsert: boolean;
}) {
  const hasText = Boolean((editing ? editText : take.transcript).trim());
  return (
    <section className="dictation-block">
      <div className="dictation-label">{take.source === "audio" ? "Heard" : "Text"}</div>
      {editing ? (
        <>
          <textarea className="dictation-textarea" aria-label="Transcript" value={editText} rows={5}
            onChange={(event) => store.set({ editText: event.target.value })} />
          <div className="dictation-row">
            <button className="button primary" disabled={!editText.trim()} onClick={() => void formatWhenReady(editText)}>Re-format</button>
            {!inserted ? <button className="button" disabled={!hasText || readOnly} title={readOnly ? "This script is read-only." : undefined} onClick={insertPlainTranscript}>Insert plain transcript</button> : null}
            <button className="button" onClick={() => setEditing(false)}>Cancel</button>
          </div>
        </>
      ) : (
        <>
          <p className="dictation-transcript">{take.transcript}</p>
          <div className="dictation-row">
            <button className="button" onClick={() => setEditing(true)}>Edit transcript</button>
            {showInlineInsert && !inserted && hasText ? (
              <button className="button" disabled={readOnly} title={readOnly ? "This script is read-only." : undefined} onClick={insertPlainTranscript}>Insert plain transcript</button>
            ) : null}
          </div>
        </>
      )}
    </section>
  );
}

function Timings({ take }: { take: TakeResult }) {
  const { transcribeMs, formatMs } = take.timings;
  const parts = [
    take.source === "audio" && take.audioSeconds ? `${take.audioSeconds.toFixed(1)} s of audio` : "",
    take.source === "audio" ? `transcribed in ${seconds(transcribeMs)}` : "",
    formatMs ? `formatted in ${seconds(formatMs)}` : "",
    // Which model formatted it.
    take.formattedBy && take.elements.length ? formattedByText(take.formattedBy) : "",
  ].filter(Boolean);
  return parts.length ? <div className="dictation-hint">{parts.join(", ")}</div> : null;
}

function SuggestionCard({ suggestion, index }: { suggestion: Suggestion; index: number }) {
  const script = useScript(150);
  const { command, status, scope } = suggestion;
  const matches = useMemo(() => findMatches(script, { ...command, scope }, caretParagraph()), [script, command, scope]);
  const { readOnly } = useSessionState();
  if (status !== "pending") {
    return <div className="dictation-suggestion done">{status === "accepted" ? "Changed" : "Ignored"}: {command.find} to {command.replacement}</div>;
  }
  return (
    <div className="dictation-suggestion">
      <div className="dictation-suggestion-title">Change “{command.find}” to “{command.replacement}”</div>
      <div className="dictation-hint">You said: {command.spoken}</div>
      <label className="dictation-inline">
        <span>Where</span>
        <select value={scope} onChange={(event) => setScope(index, event.target.value as "script" | "scene")}>
          <option value="script">Everywhere in the script</option>
          <option value="scene">This scene only</option>
        </select>
      </label>
      <div className="dictation-hint">{matches.length ? `${matches.length} match${matches.length === 1 ? "" : "es"}` : "No matches in the script."}</div>
      <ul className="dictation-matches">
        {matches.slice(0, 5).map((match, i) => (
          <li key={i}>
            <span className="dictation-context">{match.before}</span><del>{match.matched}</del><ins>{match.replacement}</ins>
            <span className="dictation-context">{match.after}</span>
          </li>
        ))}
        {matches.length > 5 ? <li className="dictation-hint">and {matches.length - 5} more</li> : null}
      </ul>
      <div className="dictation-row">
        <button className="button primary" disabled={!matches.length || readOnly} onClick={() => acceptSuggestion(index)}>Accept</button>
        <button className="button" onClick={() => ignoreSuggestion(index)}>Ignore</button>
      </div>
    </div>
  );
}

function Review() {
  const { take, inserted, editing, editText, suggestions, replacing, selectedText } = useDictation();
  // A read-only co-writing session: the take can be read and discarded, never inserted.
  const { readOnly } = useSessionState();
  if (!take) return null;
  const discard = async () => {
    if (!inserted) {
      const response = await messageBox({ type: "warning", message: "Discard this take?", detail: "The transcript and proposed script have not been inserted and will be lost.", buttons: ["Keep", "Discard"], defaultId: 0, cancelId: 0 });
      if (response !== 1) return;
    }
    discardTake();
  };
  const flags = new Map<number, string[]>();
  for (const d of take.diagnostics) if (d.elementIndex !== null) flags.set(d.elementIndex, [...(flags.get(d.elementIndex) ?? []), d.message]);
  take.elements.forEach((element, i) => element.uncertainty && flags.set(i, [...(flags.get(i) ?? []), element.uncertainty]));
  const notes = checkNotes([
    ...take.diagnostics.map((d) => ({ severity: d.severity, message: d.message, ...(d.elementIndex === null ? {} : { line: take.elements[d.elementIndex] }) })),
    ...take.warnings.map((message) => ({ severity: "warning" as const, message })),
  ]);
  const count = take.elements.length;
  const hasTranscript = Boolean(take.transcript.trim());
  const errorHasInsert = Boolean(take.error && !editing && !inserted && hasTranscript);
  const isPlanLimit = Boolean(take.error?.includes(PLAN_LIMIT_MESSAGE));
  return (
    <div className="dictation-review">
      <Transcript take={take} editing={editing} editText={editText} inserted={inserted} readOnly={readOnly} showInlineInsert={!errorHasInsert} />
      {take.error ? null : <Timings take={take} />}
      {take.error ? <div className="dictation-error" role="alert">{take.error} Your transcript is kept. Insert it as plain text, edit it, or format it again.
        <div className="dictation-row">
          {errorHasInsert ? <button className="button primary" disabled={readOnly} title={readOnly ? "This script is read-only." : undefined} onClick={insertPlainTranscript}>Insert plain transcript</button> : null}
          {errorHasInsert ? <button className="button" onClick={() => void formatWhenReady(take.transcript)}>Format again</button> : null}
          {!isPlanLimit ? <button className="button" onClick={openAiSetup}>Set up AI…</button> : null}
          {isPlanLimit ? <button className="button" onClick={() => void desktop.invoke(CHANNELS.openExternal, CHATGPT_USAGE_URL)}>Manage usage</button> : null}
        </div>
      </div> : null}
      {notes.length ? (
        <section className="dictation-block">
          <div className="dictation-label">Check before inserting</div>
          <ul className="dictation-notes">
            {notes.map((note, i) => <li key={i} className={`dictation-note-${note.severity}`}>{note.message}</li>)}
          </ul>
        </section>
      ) : null}
      {count ? (
        <section className="dictation-block">
          <div className="dictation-label">Proposed script</div>
          <p className="dictation-hint">{replacing ? "Replaces only the text you selected before this take. Review the transcript and formatted text before replacing." : "Adds to the end of your script."}</p>
          {replacing ? <details><summary>Original selected text</summary><p className="dictation-transcript">{selectedText}</p></details> : null}
          <div className="dictation-script">
            {take.elements.map((element, i) => <ElementPreview key={i} element={element} flagged={(flags.get(i) ?? []).join(" ")} />)}
          </div>
          <div className="dictation-row">
            {inserted ? <span className="dictation-hint">Inserted.</span>
              : <button className="button primary" disabled={readOnly} title={readOnly ? "This script is read-only." : undefined} onClick={insertTake}>
                {replacing ? "Replace selected text" : `Insert ${count} element${count === 1 ? "" : "s"}`}</button>}
            <button className="button" onClick={() => void discard()}>{inserted ? "Done" : "Discard"}</button>
          </div>
        </section>
      ) : null}
      {suggestions.length ? (
        <section className="dictation-block">
          <div className="dictation-label">Suggested edits</div>
          {suggestions.map((s, i) => <SuggestionCard key={i} suggestion={s} index={i} />)}
          {suggestions.some((s) => s.status === "pending") ? (
            <button className="button" disabled={readOnly} onClick={() => void keepCommandsAsText()}>Use as script text instead</button>
          ) : null}
        </section>
      ) : null}
      {/* A take whose formatting failed keeps its transcript for Re-format, and can still be discarded. */}
      {!count && !suggestions.length ? (
        <div className="dictation-row"><button className="button" onClick={() => void discard()}>Discard</button></div>
      ) : null}
    </div>
  );
}

function TextBox() {
  const { draft, phase } = useDictation();
  const pending = unresolved();
  return (
    <section className="dictation-block">
      <div className="dictation-label">Paste or type a transcript</div>
      <textarea className="dictation-textarea" aria-label="Transcript to format" rows={4} value={draft}
        onChange={(event) => store.set({ draft: event.target.value })} />
      <div className="dictation-row">
        <button className="button" disabled={!draft.trim() || pending || phase === "working" || phase === "recording"} onClick={() => void formatWhenReady(draft)}>
          Format
        </button>
      </div>
      {pending ? <p className="dictation-hint">Insert or discard the current take before formatting another. Your next transcript stays here.</p> : null}
    </section>
  );
}

export function DictationPanel() {
  const { phase, stage, error, retryable } = useDictation();
  return (
    <div className="dictation">
      <Capture />
      {phase === "working" ? <div className="dictation-working" role="status">{stage}…</div> : null}
      {error ? (
        <div className="dictation-error" role="alert">
          {error}
          {retryable ? <div className="dictation-row"><button className="button" onClick={() => void retryAudio()}>Try again</button></div> : null}
          {retryable ? <button className="button" onClick={async () => {
            const response = await messageBox({ type: "warning", message: "Discard this recording?", detail: "The audio has not been transcribed and cannot be tried again.", buttons: ["Keep", "Discard"], defaultId: 0, cancelId: 0 });
            if (response === 1) discardTake();
          }}>Discard recording</button> : null}
        </div>
      ) : null}
      <Review />
      <TextBox />
    </div>
  );
}
