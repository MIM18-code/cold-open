// Settings > Dictation: the speech engine and helper, which model formats (the writer's selected AI model or only this
// Mac), the local formatting model, and buttons to warm the speech model and test the model server.
import { useEffect, useState } from "react";

import { CHANNELS } from "../../../shared/api.ts";
import { AI_CHANNELS, AI_SETTINGS, CHATGPT_USAGE_URL } from "../../../shared/channels/ai.ts";
import {
  DICTATION, SETTING_DEFAULTS, SETTING_KEYS, SPEECH_ENGINES, type CheckResult, type FormattedBy, type FormatWith, type SpeechEngineName,
} from "../../../shared/channels/dictation.ts";
import { app } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useSetting } from "../../core/hooks.ts";
import { desktop, messageBox } from "../../core/platform.ts";
import { openAiSetup } from "../assistant/setup.ts";
import { cancelSpeechModelDownload, downloadSpeechModel, prepareEngine, refreshSpeechModel, removeSpeechModel } from "./controller.ts";
import { formatDownloadSize, useDictation } from "./store.ts";

/** A text setting that is saved when the field loses focus, not on every keystroke. */
function TextSetting({ label, settingKey, fallback, placeholder, hint }: {
  label: string; settingKey: string; fallback: string; placeholder?: string; hint?: string;
}) {
  const [value, setValue] = useSetting(settingKey, fallback);
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  return (
    <label className="field">
      <span>{label}</span>
      <input value={text} placeholder={placeholder} spellCheck={false} onChange={(event) => setText(event.target.value)}
        onBlur={() => text.trim() !== value && setValue(text.trim())} />
      {hint ? <small className="dictation-hint">{hint}</small> : null}
    </label>
  );
}

function HelperPath() {
  const [path] = useSetting(SETTING_KEYS.helperPath, SETTING_DEFAULTS.helperPath);
  const [status, setStatus] = useState<{ helperPath: string; exists: boolean } | null>(null);
  const refresh = () => void desktop.invoke<{ helperPath: string; exists: boolean }>(DICTATION.status).then(setStatus, () => setStatus(null));
  useEffect(refresh, [path]);
  const shown = status ? `${status.helperPath}${status.exists ? "" : " (not found)"}` : path;
  const [error, setError] = useState("");
  // The app runs this program, so only the Choose dialog sets it; a typed path is not accepted. The main process's
  // answer is what counts, so the shown path is read back from it after every change.
  const run = (channel: string) => {
    setError("");
    desktop.invoke(channel).then(refresh, (reason: unknown) => setError(errorMessage(reason)));
  };
  return (
    <div className="dictation-helper">
      <div className="field">
        <span>Speech helper</span>
        <span className="dictation-helper-path">{shown || "Not found"}</span>
        <small className="dictation-hint">{path ? "You chose this helper." : "Found automatically."}</small>
      </div>
      <button type="button" className="button" onClick={() => run(DICTATION.chooseHelper)}>Choose…</button>
      {path ? <button type="button" className="button" onClick={() => run(DICTATION.clearHelper)}>Find Automatically</button> : null}
      {error ? <p className="dictation-note-error">{error}</p> : null}
    </div>
  );
}

function Results({ result }: { result: CheckResult }) {
  return (
    <ul className="dictation-notes">
      <li className={result.helper.ok ? "dictation-note-ok" : "dictation-note-error"}>{result.helper.message}</li>
      <li className={result.server.ok ? "dictation-note-ok" : "dictation-note-error"}>{result.server.message}</li>
    </ul>
  );
}

/** Which model formats, the choice that decides it, and what that means for where the text goes. */
function FormatWithSetting() {
  const [formatWith, setFormatWith] = useSetting<FormatWith>(SETTING_KEYS.formatWith, SETTING_DEFAULTS.formatWith);
  const [aiProvider] = useSetting(AI_SETTINGS.provider, "");
  const [localModel] = useSetting(SETTING_KEYS.model, SETTING_DEFAULTS.model);
  const [localEndpoint] = useSetting(SETTING_KEYS.endpoint, SETTING_DEFAULTS.endpoint);
  const [localProvider] = useSetting(SETTING_KEYS.provider, SETTING_DEFAULTS.provider);
  const [localConfirmed] = useSetting(SETTING_KEYS.localConfirmed, SETTING_DEFAULTS.localConfirmed);
  const [current, setCurrent] = useState<FormattedBy | null>(null);
  const [localCheck, setLocalCheck] = useState<"checking" | "ready" | "missing-model" | "not-set-up">("checking");
  useEffect(() => {
    let active = true;
    const refresh = () => {
      void desktop.invoke<FormattedBy>(DICTATION.formatter).then(
        (next) => {
          if (!active) return;
          setCurrent(next);
          if (next.where === "cloud") {
            setLocalCheck("ready");
            return;
          }
          setLocalCheck("checking");
          void desktop.invoke<CheckResult>(DICTATION.check).then(
            (checked) => {
              if (!active) return;
              if (checked?.server.ok) setLocalCheck("ready");
              else if (checked?.server.models.length) setLocalCheck("missing-model");
              else setLocalCheck("not-set-up");
            },
            () => { if (active) setLocalCheck("not-set-up"); },
          );
        },
        () => { if (active) setCurrent(null); },
      );
    };
    refresh();
    // Signing in or out, or adding a key, changes the answer without changing a setting.
    const off = desktop.on(AI_CHANNELS.statusChanged, refresh);
    return () => { active = false; off(); };
  }, [formatWith, aiProvider, localModel, localEndpoint, localProvider, localConfirmed]);
  return (
    <>
      <label className="field">
        <span>Format with</span>
        <select value={formatWith} onChange={(event) => setFormatWith(event.target.value as FormatWith)}>
          <option value="selected">My selected AI model</option>
          <option value="local">Only a model on this Mac</option>
        </select>
        <small className="dictation-hint">With &quot;My selected AI model&quot; chosen and a ready cloud provider in Settings &gt; AI, the text you dictate is sent to that provider to be formatted. This applies to Dictate, Format Draft, Auto-format, and iPhone dictation. Pick &quot;Only a model on this Mac&quot; to keep formatting local. Speech-to-text stays on-device (on this Mac, or on your iPhone before it sends text here for formatting).</small>
      </label>
      {current ? (
        <p className="dictation-hint dictation-formatter" role="status">
          {current.where === "cloud" ? (
            <>
              Formatting uses {current.name}.
              {current.provider === "chatgpt" ? (
                <> Using ChatGPT plan. <button type="button" className="link-button" onClick={() => void desktop.invoke(CHANNELS.openExternal, CHATGPT_USAGE_URL)}>Manage usage</button></>
              ) : null}
            </>
          ) : localCheck === "checking" ? (
            "Checking local formatting model…"
          ) : localCheck === "ready" ? (
            `Formatting uses ${current.model} on this Mac.`
          ) : (
            <>
              {localCheck === "missing-model"
                ? `Local formatting model (${current.model}) is not installed yet.`
                : "Local formatting is not set up yet."}
              {" "}
              <button type="button" className="link-button" onClick={openAiSetup}>Set up AI</button>
              {" or open "}
              <button type="button" className="link-button" onClick={() => app.openModal("workspace.settings", { section: "modelManager" })}>Formatting models</button>.
            </>
          )}
        </p>
      ) : null}
    </>
  );
}

function ParakeetModelSetting() {
  const { speechModel, modelDownload } = useDictation();
  const [removeError, setRemoveError] = useState("");
  useEffect(() => { void refreshSpeechModel(); }, []);
  if (!speechModel) return null;
  const downloading = modelDownload.state === "busy" || speechModel.downloading;
  const completedBytes = modelDownload.progress?.completedBytes ?? speechModel.progress?.completedBytes ?? 0;
  const remove = async () => {
    const response = await messageBox({
      type: "warning",
      message: "Remove offline speech engine?",
      detail: `This deletes ${formatDownloadSize(speechModel.diskBytes)} of downloaded speech files from this Mac; you can download them again later.`,
      buttons: ["Keep", "Remove"],
      defaultId: 0,
      cancelId: 0,
    });
    if (response !== 1) return;
    setRemoveError("");
    try { await removeSpeechModel(); }
    catch (error) { setRemoveError(errorMessage(error)); }
  };
  return (
    <div className="dictation-model-card">
      <div className="dictation-model-title">
        Offline speech model · {speechModel.installed ? "Installed" : speechModel.diskBytes > 0 ? "Incomplete" : "Not downloaded"}
      </div>
      <p className="dictation-hint" title={speechModel.provenance}>
        Parakeet offline speech · {formatDownloadSize(speechModel.installed && speechModel.diskBytes ? speechModel.diskBytes : speechModel.totalBytes)} ·{" "}
        <button type="button" className="link-button" onClick={() => void desktop.invoke(CHANNELS.openExternal, speechModel.licenseUrl)}>CC BY 4.0</button>
      </p>
      {downloading ? (
        <div className="dictation-model-progress" role="status">
          <progress aria-label="Offline speech engine download" value={completedBytes} max={speechModel.totalBytes || 1} />
          <div className="dictation-row">
            <span className="dictation-hint">{formatDownloadSize(completedBytes)} / {formatDownloadSize(speechModel.totalBytes)}</span>
            <button type="button" className="button" onClick={() => void cancelSpeechModelDownload()}>Cancel</button>
          </div>
        </div>
      ) : (
        <div className="dictation-row">
          {!speechModel.installed ? (
            <button type="button" className="button primary" onClick={() => void downloadSpeechModel()}>
              {speechModel.diskBytes > 0 ? "Resume download" : "Download offline speech engine"}
            </button>
          ) : null}
          {speechModel.diskBytes > 0 && !speechModel.bundled ? (
            <button type="button" className="button" onClick={() => void remove()}>Remove</button>
          ) : null}
        </div>
      )}
      {modelDownload.message ? (
        <p className={modelDownload.state === "error" ? "dictation-note-error" : "dictation-hint"} role={modelDownload.state === "error" ? "alert" : "status"}>
          {modelDownload.message}
        </p>
      ) : null}
      {removeError ? <p className="dictation-note-error" role="alert">{removeError}</p> : null}
    </div>
  );
}

export function DictationSettings() {
  const [engine, setEngine] = useSetting<SpeechEngineName>(SETTING_KEYS.engine, SETTING_DEFAULTS.engine);
  const [mode, setMode] = useSetting(SETTING_KEYS.mode, SETTING_DEFAULTS.mode);
  const [provider, setProvider] = useSetting(SETTING_KEYS.provider, SETTING_DEFAULTS.provider);
  const [confirmed, setConfirmed] = useSetting(SETTING_KEYS.localConfirmed, SETTING_DEFAULTS.localConfirmed);
  const { prepare, speechModel } = useDictation();
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<CheckResult | null>(null);
  const [checkError, setCheckError] = useState("");

  const check = async () => {
    setChecking(true);
    setCheckError("");
    try {
      setResult(await desktop.invoke<CheckResult>(DICTATION.check));
    } catch (error) {
      setResult(null);
      setCheckError(errorMessage(error));
    }
    setChecking(false);
  };

  return (
    <div className="dictation-settings">
      <label className="field">
        <span>Speech engine</span>
        <select value={engine} onChange={(event) => setEngine(event.target.value as SpeechEngineName)}>
          {SPEECH_ENGINES.map((e) => <option key={e.id} value={e.id}>{e.label}</option>)}
        </select>
      </label>
      {engine === "parakeet" ? <ParakeetModelSetting /> : null}
      <HelperPath />
      {engine === "whisper" ? (
        <TextSetting label="Whisper model file" settingKey={SETTING_KEYS.whisperModel} fallback="" placeholder="Path to a ggml model" />
      ) : null}
      <label className="field">
        <span>Dictation button</span>
        <select value={mode} onChange={(event) => setMode(event.target.value as "toggle" | "push")}>
          <option value="toggle">Click to start, click to stop</option>
          <option value="push">Hold to talk</option>
        </select>
      </label>
      <div className="dictation-row">
        <button className="button" disabled={prepare.state === "busy" || (engine === "parakeet" && !!speechModel?.required)} onClick={() => void prepareEngine()}>Prepare engine</button>
        {prepare.message ? <span className={`dictation-hint ${prepare.state === "error" ? "dictation-note-error" : ""}`} role="status">{prepare.message}</span> : null}
      </div>

      <h3 className="dictation-heading">Formatting model</h3>
      <FormatWithSetting />
      <div className="dictation-row">
        <button className="button" onClick={openAiSetup}>Set up AI…</button>
        <button className="button" onClick={() => app.openModal("workspace.settings", { section: "modelManager" })}>Set up formatting on this Mac…</button>
      </div>
      <details>
        <summary>Advanced local server settings</summary>
        <label className="field">
          <span>Model server</span>
          <select value={provider} onChange={(event) => setProvider(event.target.value as "ollama" | "compatible")}>
            <option value="ollama">Ollama</option>
            <option value="compatible">OpenAI-compatible server (LM Studio, llama.cpp)</option>
          </select>
        </label>
        <TextSetting label="Endpoint" settingKey={SETTING_KEYS.endpoint} fallback={SETTING_DEFAULTS.endpoint}
          hint="Only this computer is allowed: 127.0.0.1, localhost or ::1." />
        <TextSetting label="Model" settingKey={SETTING_KEYS.model} fallback={SETTING_DEFAULTS.model} />
        <label className="dictation-inline">
          <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
          <span>This server runs the model on this computer</span>
        </label>
      </details>
      <div className="dictation-row">
        <button className="button" disabled={checking} onClick={() => void check()}>{checking ? "Checking…" : "Check model server"}</button>
      </div>
      {result ? <Results result={result} /> : null}
      {checkError ? <div className="dictation-error" role="alert">{checkError}</div> : null}
    </div>
  );
}
