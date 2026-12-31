import { characterEvidence, DEFAULT_READ_OPTIONS, NARRATOR, readRoles, scenesOf, type AliasSuggestion, type CastBinding, type CharacterRegistry, type ReadOptions, type Script } from "@screenplay/engine";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { CHANNELS, type OpenedFile } from "../../../shared/api.ts";
import { AI_CHANNELS, AI_SETTINGS, type AiStatus, type ProviderId } from "../../../shared/channels/ai.ts";
import { TABLE_READ, type ReadEngine, type ReaderStatus } from "../../../shared/channels/table-read.ts";
import { app } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useScript, useSession, useSessionState, useSetting } from "../../core/hooks.ts";
import { desktop, messageBox } from "../../core/platform.ts";
import { AiClientError, runAi, type AiRun } from "../assistant/client.ts";
import { openAiSetup } from "../assistant/setup.ts";
import { AI_SETUP_MESSAGE, needsAiSetup } from "../assistant/setup-state.ts";
import { destinationName, preferredProvider as castingProvider, providerName as castingLabel, sendTo } from "../assistant/provider.ts";
import { useHeldFocus } from "../../shell/held-focus.ts";
import { AliasList, CastRow } from "./cast-panel.tsx";
import { accentName, assignEnsemble, castAccent, recastCharacter, subjectFromPacket, voiceInfos } from "./cast-ensemble.ts";
import { castable, castForScript, castGenders, CastingProposalError, currentCast, fillCast, mergeAiCast, requestCastProposal, voiceMap, type CastSuggestion, type ModelRequest, type ProposalContext } from "./casting.ts";
import { ignoreAlias, mergeStoredCharacters, observeCast, readStoredCast, storedCharacter, storedCharacters, writeCast, writeCastState, type StoredCast } from "./cast-store.ts";
import { ChangedNotice, ReaderExtras, scopedRead, PRONUNCIATION_KEY } from "./extras.tsx";
import { LookingForVoices } from "./looking.tsx";
import { ReaderPersistence } from "./persistence.tsx";
import { getReader, registerSessionReset, setPlaybackConfig } from "./runtime.ts";
import { compareTake, estimatedDuration, modeOptions, readRevision, resumeIndex, type ListeningMode, type ReadLocation } from "./workflow.ts";
import { records, resolveAnchor } from "../rewrite/records.ts";
import { cancelSpeech, cancelVoiceDownload, downloadVoice, openVoiceSettings, useShowsVoiceDownload, useVoiceDownload } from "./voice-download.ts";
import { downloadSize, memoryWarning, playbackPack, VOICES_CHANGED } from "./voice-setup.ts";
import "./table-read.css";

let castingRun: AiRun | undefined;
// Each casting run takes a number; cancelling or switching scripts moves it on, so a stale run cannot apply.
let castingOp = 0, castingBusy = false;
const stopCasting = () => { castingOp++; castingBusy = false; castingRun?.cancel(); castingRun = undefined; };
registerSessionReset(stopCasting);

function usePlayer() { const p = getReader(); useSyncExternalStore(p.subscribe, p.snapshot); return p; }
function useStoredCast(session: ReturnType<typeof useSession>): StoredCast {
  const raw = useSyncExternalStore(
    (notify) => observeCast(session.doc, notify),
    () => JSON.stringify(readStoredCast(session.doc)),
  );
  return useMemo(() => JSON.parse(raw) as StoredCast, [raw]);
}
function subjectsFor(script: Script, registry: CharacterRegistry) {
  return registry.characters.map((identity, i) => subjectFromPacket(characterEvidence(script, identity),
    registry.characters.filter((_, j) => j !== i).flatMap((other) => [other.displayName, ...other.aliases]), identity.aliases));
}
interface AiPick { suggestions?: CastSuggestion[]; note: string; }

export function ReaderPanel() {
  const session = useSession(), script = useScript(300), sessionState = useSessionState(), player = usePlayer();
  const panel = useRef<HTMLElement>(null);
  useHeldFocus(panel);
  const [chosenEngine, setEngine] = useSetting<ReadEngine | "">("tableRead.engine", "");
  const [options, setOptions] = useSetting<ReadOptions>("tableRead.options", DEFAULT_READ_OPTIONS);
  const [follow, setFollow] = useSetting("tableRead.follow", true);
  const [scope, setScope] = useState("scene");
  const [mode, setMode] = useState<ListeningMode>("range");
  const [alternative, setAlternative] = useState("");
  const effectiveOptions = modeOptions(options, mode);
  const effectiveScope = mode === "full" || mode === "dialogue" ? "all" : scope;
  const scopeLocked = mode === "full" || mode === "dialogue" || mode === "compare";
  const [resumeLocation, setResumeLocation] = useState<ReadLocation | null>(null);
  useEffect(() => {
    try { setResumeLocation(JSON.parse(localStorage.getItem(`tableRead.resume:${session.path}`) ?? "null")); }
    catch { setResumeLocation(null); }
  }, [session, sessionState.path, player.revision]);
  const [status, setStatus] = useState<ReaderStatus | null>(null), [error, setError] = useState(""), [engineError, setEngineError] = useState(false);
  const [preparing, setPreparing] = useState(false), [casting, setCasting] = useState(false);
  const [exporting, setExporting] = useState(false), [checkNote, setCheckNote] = useState("");
  const download = useVoiceDownload();
  const [aiProvider, setAiProvider] = useState<ProviderId>("ollama"), [aiReady, setAiReady] = useState(false), [castNote, setCastNote] = useState("");
  const [aiSetup, setAiSetup] = useState(false);
  const [chosenProvider] = useSetting<string>(AI_SETTINGS.provider, "ollama");
  const [query, setQuery] = useState("");
  const showError = (message: string, isEngine = false) => { setError(message); setEngineError(Boolean(message) && isEngine); };
  const refresh = async () => {
    try { setStatus(await desktop.invoke<ReaderStatus>(TABLE_READ.status)); }
    catch (e) { showError(errorMessage(e), true); }
  };
  useEffect(() => {
    const changed = () => { void refresh(); };
    changed(); window.addEventListener(VOICES_CHANGED, changed);
    const off = desktop.on(TABLE_READ.modelsChanged, changed);
    return () => { off(); window.removeEventListener(VOICES_CHANGED, changed); };
  }, []);
  useEffect(() => {
    let active = true;
    const loadAi = () => {
      void desktop.invoke<AiStatus>(AI_CHANNELS.status).then((ai) => {
        if (!active || !ai) return;
        const next = castingProvider(ai);
        setAiProvider(next);
        setAiReady(Boolean(ai.providers.find((p) => p.provider === next)?.ready));
      }).catch(() => undefined);
    };
    loadAi();
    const off = desktop.on(AI_CHANNELS.statusChanged, loadAi);
    return () => { active = false; off(); };
  }, [chosenProvider]);
  useEffect(() => { showError(""); setQuery(""); setCasting(false); setCastNote(""); setScope("scene"); setAlternative(""); }, [session]);
  // Until the writer picks one, use the first engine that is ready; with none ready, Phonon offers its download.
  const engine: ReadEngine = chosenEngine || (["phonon", "kokoro", "ming", "system"] as const).find((id) => status?.engines.some((e) => e.id === id && e.ready)) || "phonon";
  const selected = status?.engines.find((e) => e.id === engine);
  const stored = useStoredCast(session);
  const { state: current, registry } = useMemo(() => castForScript(script, stored), [script, stored]);
  const genders = useMemo(() => castGenders(script, registry), [script, registry]);
  const [accentChoice, setAccentChoice] = useSetting<string>("tableRead.accent", "");
  const accents = useMemo(() => [...new Set(castable(selected?.voices ?? []).map((v) => v.language.toLowerCase()).filter((l) => l.startsWith("en")))].sort(), [selected]);
  const accent = castAccent(accentChoice, accents);
  const cast = useMemo(() => fillCast(current, engine, selected?.voices ?? [], false, genders, accent), [current, engine, selected, genders, accent]);
  const roles = useMemo(() => readRoles(script, registry.characters), [script, registry]);
  const subjects = useMemo(() => subjectsFor(script, registry), [script, registry]);
  const currentVoicesByCharacter = useMemo(() => Object.fromEntries(cast.cast.map((c) => [c.id, c.voices[engine] ?? ""])), [cast, engine]);
  const names = useMemo(() => Object.fromEntries(registry.characters.map((c) => [c.id, c.displayName])), [registry]);
  const writable = !sessionState.readOnly;
  const controlsDisabled = !selected?.ready || !writable || preparing || casting;
  const canAudition = !!selected?.ready && !preparing;
  const writeCharacter = (binding: CastBinding, patch: { voices?: Record<string, string>; locked?: boolean }) => {
    try {
      const updated = patch.locked === undefined ? binding : { ...binding, locked: patch.locked };
      writeCast(session, { characters: [storedCharacter(updated, patch.voices ?? binding.voices)] });
      showError("");
    } catch (e) { showError(errorMessage(e)); }
  };
  const chooseVoice = (binding: CastBinding, voice: string) => {
    player.stop();
    writeCharacter(binding, { voices: { [engine]: voice }, locked: true });
  };
  const chooseNarrator = (voice: string) => {
    player.stop();
    try { writeCast(session, { narrator: { [engine]: voice } }); showError(""); }
    catch (e) { showError(errorMessage(e)); }
  };
  const automaticPool = () => {
    // Locked roles keep their voice inside assignEnsemble; this pool is only what automatic casting may pick.
    const pool = castable(selected?.voices ?? []), english = pool.filter((v) => v.language.startsWith("en"));
    return english.length ? english : pool;
  };
  const automaticVoices = () => voiceInfos(automaticPool(), engine);
  /** The model's picks for the open roles, without suggestions when it failed; null when cancelled. */
  const aiCast = async (open: CastBinding[], op: number): Promise<AiPick | null> => {
    setAiSetup(false);
    const ai = await desktop.invoke<AiStatus>(AI_CHANNELS.status);
    const provider = castingProvider(ai), endpoint = app.setting<string>(AI_SETTINGS.ollamaEndpoint, "");
    const label = destinationName(provider, endpoint);
    setAiProvider(provider);
    setAiReady(Boolean(ai.providers.find((p) => p.provider === provider)?.ready));
    const original = session;
    const identities = registry.characters.filter((identity) => open.some((binding) => binding.id === identity.id));
    const source = original.script(), packets = identities.map((identity) => characterEvidence(source, identity));
    const context: ProposalContext = { accent, cast: open, inventory: automaticPool(), packets };
    const ask = async (request: ModelRequest) => {
      if (op !== castingOp) throw new AiClientError("cancelled", "Cancelled.");
      const run = runAi({ ...sendTo(provider, endpoint), tier: "fast", json: true, maxTokens: 3000, system: request.system, messages: request.messages }, undefined, { quiet: true });
      castingRun = run;
      return run.done;
    };
    try { return { suggestions: await requestCastProposal(ask, context), note: `Cast by ${label}.` }; }
    catch (e) {
      if (e instanceof AiClientError && e.code === "cancelled") return null;
      // Casting still happens by name and pronouns; the note says how to get the model's help next time.
      if (needsAiSetup(e)) { setAiSetup(true); return { note: `Voices were matched by name and pronouns. ${AI_SETUP_MESSAGE}` }; }
      const why = e instanceof CastingProposalError ? "its answer did not fit the cast list" : errorMessage(e);
      return { note: `${label[0]!.toUpperCase()}${label.slice(1)} could not cast (${why}). Voices were matched by name and pronouns instead.` };
    }
  };
  const assignAll = async () => {
    if (!selected || castingBusy) return;
    player.stop(); setCastNote("");
    const voices = automaticVoices();
    if (!voices.length) return;
    const original = session;
    const installedIds = new Set((selected.voices ?? []).map((v) => v.id));
    const locked = Object.fromEntries(cast.cast.filter((c) => c.locked && installedIds.has(c.voices[engine] ?? "")).map((c) => [c.id, c.voices[engine]!]));
    const input = { subjects, voices, narratorVoice: cast.narrator[engine], locked, accent };
    // The script decides gender where it can (descriptions, role words, pronouns, first names); the model is asked
    // only about the roles it leaves open.
    const open = cast.cast.filter((c) => !(c.id in locked) && !subjects.find((s) => s.id === c.id)?.gender);
    const op = ++castingOp;
    castingBusy = true; setCasting(true);
    let picked: AiPick | null;
    try {
      picked = open.length ? await aiCast(open, op).catch((e): AiPick => ({ note: `AI casting is unavailable (${errorMessage(e)}). Voices were matched by name and pronouns instead.` })) : { note: "" };
    } finally {
      if (op === castingOp) { castingBusy = false; castingRun = undefined; if (app.session === original) setCasting(false); }
    }
    if (!picked || op !== castingOp || app.session !== original) return;
    setCastNote(picked.note);
    try {
      // Write against the script and cast as they are now: an edit, an import, an alias merge or a co-writer may
      // have changed them while the model worked, and a gender the script now states outranks the model's pick.
      const now = readStoredCast(original.doc), source = original.script();
      const { state: latest, registry: latestRegistry } = castForScript(source, now);
      const fresh = { ...input, subjects: subjectsFor(source, latestRegistry) };
      const assignment = picked.suggestions ? mergeAiCast(fresh, picked.suggestions) : assignEnsemble(fresh);
      writeCast(original, {
        ...(now.narrator[engine] ? {} : { narrator: { [engine]: cast.narrator[engine] ?? "" } }),
        characters: latest.cast.filter((c) => !c.locked && assignment[c.id]).map((c) => storedCharacter(c, { [engine]: assignment[c.id]! })),
      });
      showError("");
    } catch (e) { showError(errorMessage(e)); }
  };
  const recast = (binding: CastBinding) => {
    if (!selected) return;
    player.stop();
    const next = recastCharacter({ subjects, voices: automaticVoices(), narratorVoice: cast.narrator[engine], current: currentVoicesByCharacter, accent }, binding.id);
    const voice = next[binding.id];
    if (voice) writeCharacter(binding, { voices: { [engine]: voice } });
  };
  const audition = (name: string, text: string, voice: string) => {
    if (!voice) return;
    setPlaybackConfig(
      engine,
      { ...voiceMap(cast, engine), [name]: voice },
      structuredClone(session.doc.meta.get(PRONUNCIATION_KEY) ?? []),
    );
    player.play([{ id: "audition", paragraphIds: [], source: [], sceneId: null, sceneHeading: "Voice audition", speaker: name, kind: "dialogue", text: text.slice(0, 900) }]);
  };
  const auditionCharacter = (binding: CastBinding, voice: string) => {
    audition(binding.name, roles.find((r) => r.id === binding.id)?.sample ?? "", voice);
  };
  const read = (resume = false, originalTake = false) => {
    try {
      showError(""); app.flushPending();
      const source = session.script();
      let cues = scopedRead(source, effectiveOptions, resume ? "all" : effectiveScope);
      if (mode === "compare") {
        const record = records(session.doc, "alternative").find((r) => r.id === alternative);
        const anchor = record && resolveAnchor(session.doc, record.anchor);
        if (!record || !anchor) throw new Error("Choose an attached alternate line.");
        cues = compareTake(source, anchor.paragraphId, originalTake ? source.paragraphs.find((p) => p.id === anchor.paragraphId)!.runs.filter((r) => !r.note).map((r) => r.text).join("") : record.text, effectiveOptions);
      }
      if (!selected?.ready) { showError("Load the selected engine before starting.", true); return; }
      const castSource = castForScript(source, readStoredCast(session.doc));
      const resolved = fillCast(castSource.state, engine, selected.voices, false, castGenders(source, castSource.registry), accent);
      setPlaybackConfig(
        engine,
        voiceMap(resolved, engine),
        structuredClone(session.doc.meta.get(PRONUNCIATION_KEY) ?? []),
      );
      let savedLocation: ReadLocation | null = null;
      if (resume) {
        try { savedLocation = JSON.parse(localStorage.getItem(`tableRead.resume:${session.path}`) ?? "null"); }
        catch { savedLocation = null; }
      }
      const index = savedLocation ? resumeIndex(cues, savedLocation) : 0;
      if (index < 0) throw new Error("The saved passage was removed. Choose a scene to restart.");
      player.sourceRevision = readRevision(cues); player.sessionId = crypto.randomUUID();
      player.play(cues, index);
    } catch (e) { showError(errorMessage(e)); }
  };
  const openSetup = () => { player.stop(); openVoiceSettings(); };
  const pack = playbackPack(status?.models ?? [], engine, status?.memoryGB);
  useShowsVoiceDownload(!!selected && !selected.ready && download.packId === pack?.id);
  /** Download the voice if it is missing, then load it, so one click ends with Play ready. */
  const prepare = async () => {
    if (engine !== "system" && !pack) { openSetup(); return; }
    const missing = !!pack && !pack.installed, warning = pack && memoryWarning(pack, status?.memoryGB);
    if (warning && await messageBox({ type: "warning", message: `${missing ? "Download" : "Load"} this voice anyway?`, detail: warning, buttons: [missing ? "Download Anyway" : "Load Anyway", "Cancel"], defaultId: 1, cancelId: 1 }) !== 0) return;
    showError(""); setCheckNote(""); player.stop();
    if (missing && !await downloadVoice(pack.id, !!warning)) return;
    setPreparing(true);
    try {
      const next = await desktop.invoke<ReaderStatus>(TABLE_READ.prepare, engine, true, warning ? pack?.id : undefined, true);
      setStatus(next);
      if (engine === "system" && !next.engines.find((e) => e.id === "system")?.ready) setCheckNote("No Premium or Enhanced voices found.");
      // The panel may have been closed and opened again during a download.
      if (missing) window.dispatchEvent(new Event(VOICES_CHANGED));
    }
    catch (e) { await refresh(); showError(errorMessage(e), true); }
    finally { setPreparing(false); }
  };
  const exportCast = async () => {
    const contents = JSON.stringify(cast, null, 2);
    const path = await desktop.invoke<string | null>(CHANNELS.saveDialog, { title: "Export Table Read Cast", defaultPath: `${session.name}.cast.json`, filters: [{ name: "Cast", extensions: ["json"] }] });
    if (path) await desktop.invoke(CHANNELS.writeFile, path, contents);
  };
  const importCast = async () => {
    const original = session;
    const files = await desktop.invoke<OpenedFile[] | null>(CHANNELS.openDialog, { title: "Import Table Read Cast", filters: [{ name: "Cast", extensions: ["json"] }] });
    const file = files?.[0]; if (!file || app.session !== original) return;
    if (file.data.length > 1_000_000) throw new Error("That cast file is too large.");
    const raw = JSON.parse(new TextDecoder().decode(file.data));
    if (raw?.version !== 1 || !Array.isArray(raw?.cast)) throw new Error("This is not a table-read cast file.");
    writeCastState(original, currentCast(original.script(), raw));
  };
  const mergeAlias = (suggestion: AliasSuggestion) => {
    try { mergeStoredCharacters(session, suggestion.aliasCharacterId, suggestion.characterId, storedCharacters(cast)); showError(""); }
    catch (e) { showError(errorMessage(e)); }
  };
  const differentAlias = (suggestion: AliasSuggestion) => {
    try { ignoreAlias(session, suggestion.characterId, suggestion.name); showError(""); }
    catch (e) { showError(errorMessage(e)); }
  };
  const handle = (fn: () => Promise<unknown>) => { void fn().catch((e) => showError(errorMessage(e))); };
  const isEngineError = engineError && Boolean(error);
  const designInstalled = !!status?.models?.some((p) => p.id === "qwen-design" && p.installed);
  const visibleCast = cast.cast.filter((c) => [c.name, ...c.aliases].some((name) => name.toLowerCase().includes(query.toLowerCase())));
  const counts = new Map<string, number>(); for (const c of cast.cast) { const v = c.voices[engine]; if (v) counts.set(v, (counts.get(v) ?? 0) + 1); }
  const cue = player.cues[player.index];
  let minutes: number | null = null;
  try { minutes = Math.ceil(estimatedDuration(scopedRead(script, effectiveOptions, effectiveScope), player.speed, player.gapMs) / 60); }
  catch { /* nothing to read there yet, for example no selection */ }
  // Until a voice is ready nothing below the setup works, so only the setup shows. A read or an export keeps its controls.
  const setupOnly = !selected?.ready && !player.active && !exporting;
  const errorNote = (error || player.error) && <div className="reader-error" role="alert">{error || player.error}<button className="button" onClick={() => { showError(""); player.stop(); if (isEngineError) void refresh(); }}>{isEngineError ? "Retry setup" : "Dismiss"}</button></div>;
  const enginePicker = <label className="field"><span>Voice engine</span><select aria-label="Voice engine" value={engine} disabled={preparing} onChange={(e) => { player.stop(); setEngine(e.target.value as ReadEngine); showError(""); setCheckNote(""); }}>
    {(status?.engines ?? [{ id: "phonon", tier: "Quick Read", label: "Phonon 31m" }, { id: "ming", tier: "Local presets", label: "Ming 3.0" }, { id: "system", tier: "Apple", label: "Apple Premium voices" }]).map((e) => <option key={e.id} value={e.id}>{e.tier} · {e.label}</option>)}
  </select></label>;
  return <section ref={panel} className="table-reader" aria-label="Table Read">
    {!status && setupOnly && !errorNote && <LookingForVoices />}
    <fieldset className="reader-primary-controls" disabled={exporting}>
    {selected && !selected.ready && <div className="reader-setup">
      <p className="reader-note">{engine === "system" || !selected.available ? selected.note : pack?.installed ? `The voice is downloaded.${preparing ? "" : " Load it to listen."}` : "Table Read needs a voice to read your script aloud."}</p>
      {download.busy ? <div className="reader-download" role="status">
        <span>Downloading voice…</span>
        <progress aria-label="Voice download" value={download.progress?.completedBytes ?? 0} max={download.progress?.totalBytes || pack?.sizeBytes || 1}/>
        <div className="reader-row"><span className="reader-inline">{downloadSize(download.progress?.completedBytes ?? 0)} / {downloadSize(download.progress?.totalBytes ?? pack?.sizeBytes ?? 0)}</span>
          <button className="button" onClick={() => void cancelVoiceDownload().catch((e) => showError(errorMessage(e), true))}>Cancel</button></div>
      </div> : selected.available && <div className="reader-row">
        <button className="button primary" disabled={preparing} onClick={() => void prepare()}>{engine === "system" ? (preparing ? "Checking…" : "Check for installed voices") : preparing ? "Loading…" : pack?.installed ? "Load voice engine" : pack?.diskBytes ? "Resume voice download" : "Download voice"}</button>
        {!preparing && pack && !pack.installed && <span className="reader-inline">{downloadSize(pack.sizeBytes)}</span>}
        {preparing && engine !== "system" && <button className="button" onClick={() => { player.stop(); void cancelSpeech().catch((e) => showError(errorMessage(e), true)); }}>Cancel loading</button>}
        {checkNote && <span className="reader-inline" role="status">{checkNote}</span>}
      </div>}
      {!download.busy && download.message && download.packId === pack?.id && !pack.installed && <p className={download.failed ? "reader-error" : "reader-note"} role={download.failed ? "alert" : "status"}>{download.message}</p>}
      {setupOnly && !download.busy && !preparing && <details open={chosenEngine !== "" || !selected.available}><summary>Other voices</summary><div className="reader-setup">
        {enginePicker}<div><button className="link-button" onClick={openSetup}>Manage voice packs…</button></div>
      </div></details>}
    </div>}
    {setupOnly && errorNote}
    {!setupOnly && <>
    <div className="reader-options"><label className="field"><span>Mode</span><select aria-label="Listening mode" disabled={player.active} value={mode} onChange={(e) => {
      setMode(e.target.value as ListeningMode); player.setRehearsalSpeaker("");
    }}>
      <option value="full">Full script</option><option value="dialogue">Dialogue only</option>
      <option value="range">Scene or selection</option><option value="compare">Compare takes</option>
    </select></label><label className="field"><span>Read</span><select aria-label="Reading range" disabled={player.active || scopeLocked} value={mode === "full" || mode === "dialogue" ? "all" : scope} onChange={(e) => setScope(e.target.value)}><option value="scene">Current scene</option><option value="all">Whole script</option><option value="caret">From current paragraph</option><option value="selection">Selected paragraphs</option>{scenesOf(script.paragraphs).map((scene) => <option key={scene.sceneId} value={`scene:${scene.sceneId}`}>{scene.heading}</option>)}</select></label></div>
    {mode === "compare" && <><label className="field"><span>Alternate line</span><select aria-label="Alternate line" value={alternative} onChange={(e) => setAlternative(e.target.value)}>
      <option value="">Choose an alternate line</option>{records(session.doc, "alternative").map((r) => <option key={r.id} value={r.id}>{r.title || r.text.slice(0, 70)}</option>)}
    </select></label><button className="button" disabled={!selected?.ready || player.active} onClick={() => read(false, true)}>Hear original line</button><button className="button" onClick={() => void app.runCommand("rewrite.alternatives")}>Review alternates</button></>}
    <div className="reader-transport" role="group" aria-label="Playback">
      <button className="button" aria-label="Previous speech" disabled={!player.active || preparing} onClick={() => player.next(-1)}>‹</button>
      <button className="button primary" disabled={!selected?.ready || preparing} onClick={() => player.state === "playing" || player.state === "loading" ? player.pause() : player.state === "paused" ? player.resume() : read()}>{player.state === "paused" ? "Resume" : player.active ? "Pause" : "Play"}</button>
      <button className="button" aria-label="Next speech" disabled={!player.active || preparing} onClick={() => player.next(1)}>›</button>
      <button className="button" disabled={!player.active && !preparing} onClick={() => player.stop()}>Stop</button>
    </div>
    <ChangedNotice player={player} options={effectiveOptions} scope={effectiveScope} onError={showError}/>
    <div className="reader-now" role="status" aria-live="polite">
      <span>{player.state === "loading" ? "Preparing audio…" : player.state === "finished" ? "Reading finished" : player.active ? `${player.state === "paused" ? "Paused · " : ""}${cue?.speaker === NARRATOR ? "Narrator" : cue?.speaker ?? ""}` : !selected ? "" : preparing ? "Preparing voice engine…" : !selected.ready ? "" : minutes === null ? "" : `About ${minutes} min`}</span>
      {player.cues.length > 0 && <small>{player.index + 1} / {player.cues.length} passages</small>}
    </div>
    {player.active && <p className="reader-line">{cue?.text}</p>}
    <div className="reader-row reader-speed"><label className="reader-inline">Speed <select aria-label="Playback speed" value={player.speed} onChange={(e) => player.setRate(Number(e.target.value))}>{[0.75, 1, 1.15, 1.25, 1.5].map((n) => <option key={n} value={n}>{n}×</option>)}</select></label>{player.cues.length > 0 && <label className="reader-inline reader-seek">Passage <select aria-label="Seek to passage" value={player.index} onChange={(e) => player.seek(Number(e.target.value))}>{player.cues.map((c, i) => <option key={c.id} value={i}>{i + 1}. {c.text.slice(0, 60)}</option>)}</select></label>}</div>
    {resumeLocation && <button className="button" disabled={player.active || !selected?.ready} onClick={() => read(true)}>Resume saved passage</button>}
    {errorNote}
    <details><summary>What to read aloud</summary><div className="reader-checks">
      {([['action','Read action'],['headings','Read scene headings'],['parentheticals','Read parentheticals'],['names','Announce character names']] as const).map(([key,label]) => <label key={key}><input type="checkbox" checked={options[key]} onChange={(e) => { player.stop(); setOptions({ ...options, [key]: e.target.checked }); }}/>{label}</label>)}
      <label><input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)}/>Follow the spoken passage</label>
      <div className="reader-options"><label>Pause between lines <select value={player.gapMs} onChange={(e) => player.setGap(Number(e.target.value))}>{[0, 180, 400, 800].map((n) => <option key={n} value={n}>{n ? `${n} ms` : "No pause"}</option>)}</select></label>
      <label>Dual dialogue <select aria-label="Dual dialogue playback" disabled={player.active} value={player.simultaneous ? "simultaneous" : "sequential"} onChange={(e) => { player.setSimultaneous(e.target.value === "simultaneous"); }}><option value="sequential">Sequential</option><option value="simultaneous">Simultaneous</option></select></label></div>
    </div></details>
    <div className="reader-cast-head"><h3>Voices</h3><button className="link-button" disabled={preparing || player.active} onClick={openSetup}>Manage voice packs…</button></div>
    {enginePicker}
    {selected?.ready && selected.note ? <p className="reader-note">{selected.note}</p> : null}
    {engine === "ming" && <p className="reader-note">Three English voices. Larger casts share them.</p>}
    <div className="reader-cast-head"><h3>Cast <span>{cast.cast.length}</span></h3><button className="button" disabled={controlsDisabled} onClick={() => void assignAll()}>{casting ? (aiReady ? `Casting with ${castingLabel(aiProvider)}…` : "Assigning voices…") : "Assign distinct voices"}</button></div>
    {accents.length > 1 && <label className="reader-accent">Accent <select aria-label="Accent for automatic casting" value={accent ?? "any"} disabled={controlsDisabled} onChange={(e) => setAccentChoice(e.target.value)}>
      {accents.map((language) => <option key={language} value={language}>{accentName(language)}</option>)}<option value="any">Any accent</option></select></label>}
    {casting && <button className="button" onClick={() => { stopCasting(); setCasting(false); }}>Cancel casting</button>}
    {castNote || aiSetup ? <p className="reader-note" role="status">{castNote}{aiSetup && <button className="button" onClick={openAiSetup}>Set up AI…</button>}</p> : null}
    <AliasList suggestions={registry.suggestions} names={names} ignored={stored.ignoredAliases} disabled={!writable || preparing || casting} onMerge={mergeAlias} onDifferent={differentAlias}/>
    <div className="reader-cast-row"><strong>Narrator</strong><select aria-label="Narrator voice" value={cast.narrator[engine] ?? ""} disabled={controlsDisabled} onChange={(e) => chooseNarrator(e.target.value)}><option value="">Choose voice</option>{selected?.voices.map((v) => <option key={v.id} value={v.id}>{v.label} · {accentName(v.language)}</option>)}</select><button className="icon-button" aria-label="Audition narrator" disabled={!canAudition || !cast.narrator[engine]} onClick={() => audition(NARRATOR, "Interior. A quiet kitchen. Someone has left the back door open.", cast.narrator[engine] ?? "")}>▶</button></div>
    {cast.cast.length > 6 && <input type="search" aria-label="Filter cast" placeholder="Find a character" value={query} onChange={(e) => setQuery(e.target.value)}/>}
    <div className="reader-cast-list">{visibleCast.map((c) => <CastRow key={c.id} binding={c} engine={engine} accent={accent} voices={selected?.voices ?? []} narratorVoice={cast.narrator[engine] ?? ""}
      subjects={subjects} current={currentVoicesByCharacter} shared={(counts.get(c.voices[engine] ?? "") ?? 0) > 1} disabled={controlsDisabled} canAudition={canAudition}
      designDisabled={!writable || preparing || player.active}
      onDesign={designInstalled ? () => { player.stop(); app.openModal("tableRead.voiceDesign", { session: session.id, character: c.id, name: c.name }); } : undefined}
      onVoice={(voice) => chooseVoice(c, voice)} onLock={(locked) => writeCharacter(c, { locked })} onRecast={() => recast(c)} onAudition={(voice) => auditionCharacter(c, voice)}/>)}</div>
    {!cast.cast.length && <p className="reader-note">Characters appear here once they have dialogue.</p>}
    {sessionState.format !== "screenplay" && <ReaderPersistence key={session.id} session={session} writable={writable} />}
    {sessionState.readOnly && <p className="reader-note">This script is read-only, so cast changes are not saved.</p>}
    <div className="reader-footer"><button className="button" onClick={() => handle(exportCast)}>Export cast…</button><button className="button" disabled={sessionState.readOnly || casting} onClick={() => handle(importCast)}>Import cast…</button></div>
    </>}
    {setupOnly && selected && !download.busy && !preparing && sessionState.format !== "screenplay" && <ReaderPersistence key={session.id} session={session} writable={writable} importOnly />}
    </fieldset>
    {/* Hidden, not removed: it holds pronunciations typed but not saved. */}
    <div hidden={setupOnly}><ReaderExtras player={player} engine={engine} voices={voiceMap(cast, engine)} options={effectiveOptions} scope={effectiveScope} ready={!!selected?.ready && !preparing} onExporting={setExporting}/></div>
  </section>;
}

export default ReaderPanel;
