// The AI section of Settings: provider, model, keys, the local endpoint, a connection test, sentence completion,
// and the Backlot project the assistant reads.
import { useCallback, useEffect, useRef, useState } from "react";

import {
  AI_CHANNELS, AI_SETTINGS, CHATGPT_USAGE_URL, DEFAULT_MODELS, DEFAULT_OLLAMA_ENDPOINT, KEYED_PROVIDERS, PROVIDERS, PROVIDER_LABELS,
  type AiModelList, type AiStatus, type AiTier, type AiTestResult, type BacklotInfo, type KeyedProvider, type ProviderId,
} from "../../../shared/channels/ai.ts";
import { CHANNELS } from "../../../shared/api.ts";
import { errorMessage } from "../../core/errors.ts";
import { useSetting } from "../../core/hooks.ts";
import { COMPLETE_SETTING, type CompleteMode } from "../autocomplete/complete.ts";
import { desktop, messageBox } from "../../core/platform.ts";
import logoBlack from "./brand/chatgpt-logo-black.svg";
import logoWhite from "./brand/chatgpt-logo-white.svg";
import { openAiSetup } from "./setup.ts";

function TextSetting({ label, name, placeholder, list, hint }: { label: string; name: string; placeholder?: string; list?: string; hint?: string }) {
  const [value, setValue] = useSetting<string>(name, "");
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = () => {
    if (draft.trim() !== value) setValue(draft.trim());
  };
  return (
    <label className="field">
      <span>{label}</span>
      <input value={draft} placeholder={placeholder} {...(list ? { list } : {})} onChange={(e) => setDraft(e.target.value)} onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && commit()} />
      {hint ? <small className="ai-settings-hint">{hint}</small> : null}
    </label>
  );
}

function KeyRow({ provider, keySet, encryption, onKeyChange, refresh }: { provider: KeyedProvider; keySet: boolean; encryption: boolean; onKeyChange: () => void; refresh: () => void }) {
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const save = async () => {
    try {
      await desktop.invoke(AI_CHANNELS.setKey, provider, draft);
      setDraft("");
      setError("");
      onKeyChange();
    } catch (e) {
      setError(errorMessage(e));
      refresh();
    }
  };
  return (
    <div className="field">
      <span>API key {keySet ? <strong className="ai-settings-ok">is set</strong> : "is not set"}</span>
      <div className="ai-settings-row">
        <input type="password" autoComplete="off" value={draft} placeholder={keySet ? "Paste a new key to replace it" : "Paste your key"} aria-label={`${PROVIDER_LABELS[provider]} API key`}
          onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => e.key === "Enter" && draft && void save()} />
        <button className="button" disabled={!draft} onClick={() => void save()}>Save</button>
        <button className="button" disabled={!keySet} onClick={async () => (await desktop.invoke(AI_CHANNELS.clearKey, provider), onKeyChange())}>Clear</button>
      </div>
      <small className="ai-settings-hint">
        {encryption ? "Stored encrypted on this Mac. The key is never shown again and never leaves this computer except to reach the provider." : "This Mac can't encrypt keys, so none can be saved."}
      </small>
      {error ? <small className="ai-settings-error">{error}</small> : null}
    </div>
  );
}

export function ChatgptRow({ status, refresh, setup = false, onSignIn }: { status: AiStatus["chatgpt"]; refresh: () => void; setup?: boolean; onSignIn?: () => void }) {
  const [error, setError] = useState("");
  const [welcomed, setWelcomed] = useSetting<boolean>("ai.chatgpt.welcomed", false);
  // OpenAI's guidelines: say once, on the first sign-in with plan usage, that eligible requests use the plan.
  useEffect(() => {
    if (!status.signedIn || !status.planUsageGranted || welcomed) return;
    setWelcomed(true);
    // OpenAI's wording for this notice, word for word.
    void messageBox({ type: "info", message: "You’re using your ChatGPT plan",
      detail: "Eligible usage in this app uses your ChatGPT plan. Manage usage in your ChatGPT settings.",
      buttons: ["Got it"], defaultId: 0, cancelId: 0 }).catch(() => undefined);
  }, [status.signedIn, status.planUsageGranted, welcomed, setWelcomed]);
  useEffect(() => {
    if (!status.pending) return;
    const timer = setInterval(refresh, 2000);
    return () => clearInterval(timer);
  }, [status.pending, refresh]);
  const run = async (channel: string, ...args: unknown[]) => {
    try {
      await desktop.invoke(channel, ...args);
      setError("");
    } catch (e) {
      setError(errorMessage(e));
    }
    refresh();
  };
  return (
    <div className="field">
      {!setup && <span>ChatGPT account</span>}
      {!setup && status.profiles?.length ? <label>Connection
        <select aria-label="ChatGPT connection" value={status.activeProfile ?? ""}
          disabled={status.pending} onChange={(e) => void run(AI_CHANNELS.chatgptSelect, e.target.value)}>
          {!status.activeProfile ? <option value="">Choose a connection</option> : null}
          {status.profiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.label}</option>)}
        </select>
      </label> : null}
      <div className="ai-settings-row">
        {status.signedIn ? (
          <>
            <span>Signed in{status.email ? ` as ${status.email}` : ""}{status.plan ? `, ${status.plan} plan` : ""}.</span>
            {!setup && <button className="button" onClick={() => void run(AI_CHANNELS.chatgptLogout)}>Sign out</button>}
          </>
        ) : (
          // OpenAI's approved button: black with the white logo, or white with the black logo in dark mode.
          <button className="siwc-button" data-oai-siwc-button="" disabled={status.pending || !status.available} onClick={() => { onSignIn?.(); void run(AI_CHANNELS.chatgptLogin); }}>
            <img className="siwc-logo-on-black" src={logoWhite} alt="" width={18} height={18} />
            <img className="siwc-logo-on-white" src={logoBlack} alt="" width={18} height={18} />
            <span>{status.pending ? "Waiting for your browser" : setup ? "Sign in with ChatGPT" : "Continue with ChatGPT"}</span>
          </button>
        )}
      </div>
      {status.signedIn ? <span>{status.planUsageGranted ? "Using ChatGPT plan" : "ChatGPT plan usage is not enabled"}</span> : null}
      <div className="ai-settings-row">
        {status.signedIn && !status.planUsageGranted ? <button className="button" disabled={status.pending}
          onClick={() => { onSignIn?.(); void run(AI_CHANNELS.chatgptLogin, { consent: true }); }}>Enable ChatGPT plan usage</button> : null}
        {!setup && (status.profiles?.length || status.signedIn) ? <button className="button" disabled={!status.available || status.pending}
          onClick={() => void run(AI_CHANNELS.chatgptLogin, { newProfile: true })}>Add ChatGPT account</button> : null}
        {!setup && <button className="button" onClick={() => void run(CHANNELS.openExternal, CHATGPT_USAGE_URL)}>Manage usage</button>}
        {status.paused ? <button className="button" onClick={() => void run(AI_CHANNELS.chatgptResume)}>Resume ChatGPT requests</button> : null}
        {status.pending ? <button className="button" onClick={() => void run(AI_CHANNELS.chatgptCancelLogin)}>Cancel sign-in</button> : null}
      </div>
      {!setup && <small className="ai-settings-hint">Cold Open is free and has no plan or charges of its own. With ChatGPT plan usage on, eligible requests use your ChatGPT plan. Casting and sentence completion each ask once before their first use.</small>}
      {status.note ? <small className="ai-settings-hint" role="status">{status.note}</small> : null}
      {error ? <small className="ai-settings-error">{error}</small> : null}
    </div>
  );
}

function CompleteSetting() {
  const [mode, setMode] = useSetting<CompleteMode>(COMPLETE_SETTING, "off");
  return (
    <label className="field">
      <span>Suggest the rest of a sentence</span>
      <select aria-label="Sentence completion" value={mode} onChange={(e) => setMode(e.target.value as CompleteMode)}>
        <option value="off">Off</option>
        <option value="shortcut">When I press ⌘Return</option>
        <option value="pause">When I pause while typing</option>
      </select>
      <small className="ai-settings-hint">
        {mode === "off" ? "Nothing is suggested." : "In action and dialogue, the suggestion appears in grey: → adds it, Esc or typing dismisses it. Uses the provider chosen at the top of these settings."}
      </small>
    </label>
  );
}

function BacklotRow() {
  const [info, setInfo] = useState<BacklotInfo>({ ok: false });
  // Set and cleared only through the main process: the assistant sends this project's contents to the provider.
  const [path] = useSetting<string>(AI_SETTINGS.backlotPath, "");
  useEffect(() => {
    let active = true;
    void desktop.invoke<BacklotInfo>(AI_CHANNELS.backlot).then(
      (next) => { if (active && next) setInfo(next); },
      (e) => { if (active) setInfo({ ok: false, error: errorMessage(e) }); },
    );
    return () => { active = false; };
  }, [path]);
  const pick = async () => {
    try {
      const next = await desktop.invoke<BacklotInfo>(AI_CHANNELS.pickBacklot);
      if (next) setInfo(next);
    } catch (e) {
      setInfo({ ok: false, error: errorMessage(e) });
    }
  };
  const clear = async () => {
    try {
      await desktop.invoke(AI_CHANNELS.clearBacklot);
      setInfo({ ok: false });
    } catch (e) {
      setInfo({ ok: false, error: errorMessage(e) });
    }
  };
  return (
    <div className="field">
      <span>Backlot project</span>
      <small className="ai-settings-hint">
        Choosing a project here lets the assistant send production details to your AI provider when you ask for help on any script. Each script’s Backlot link is separate.
      </small>
      <div className="ai-settings-row">
        <span className="ai-settings-path">{path ? path : "None chosen"}</span>
        <button className="button" onClick={() => void pick()}>Choose…</button>
        <button className="button" disabled={!path} onClick={() => void clear()}>Clear</button>
      </div>
      {info.ok ? (
        <small className="ai-settings-hint">
          {info.title}: {info.scenes} scenes. The assistant reads it, read-only, to answer questions like which scenes need a stunt coordinator.
        </small>
      ) : info.error ? (
        <small className="ai-settings-error" role="alert">{info.error}</small>
      ) : (
        <small className="ai-settings-hint">
          Choose a project.json from Backlot so the assistant can answer production questions.
        </small>
      )}
    </div>
  );
}

/** Whether the Ollama address is this Mac. An address that can't be read falls back to the default, which is. */
export function ollamaOnThisMac(endpoint: string): boolean {
  try { return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(endpoint.trim() || DEFAULT_OLLAMA_ENDPOINT).hostname); }
  catch { return true; }
}

export function AiSettings() {
  const [provider, setProvider] = useSetting<ProviderId>(AI_SETTINGS.provider, "ollama");
  const [endpoint] = useSetting<string>(AI_SETTINGS.ollamaEndpoint, DEFAULT_OLLAMA_ENDPOINT);
  const [wholeScript, setWholeScript] = useSetting<boolean>(AI_SETTINGS.wholeScript, true);
  const [status, setStatus] = useState<AiStatus | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [entries, setEntries] = useState<{ id: string; label: string }[]>([]);
  const [chatgptModel, setChatgptModel] = useSetting<string>(AI_SETTINGS.model("chatgpt"), "");
  const [suggested, setSuggested] = useState<string | undefined>();
  const [automatic, setAutomatic] = useState<Record<AiTier, string> | undefined>();
  const [keyRevision, setKeyRevision] = useState(0);
  const modelsGen = useRef(0);
  const [result, setResult] = useState<AiTestResult | null>(null);
  const [testing, setTesting] = useState(false);

  const refresh = useCallback(() => void desktop.invoke<AiStatus>(AI_CHANNELS.status).then(setStatus, () => undefined), []);
  const onKeyChange = useCallback(() => {
    modelsGen.current++;
    setAutomatic(undefined);
    setKeyRevision((n) => n + 1);
    refresh();
  }, [refresh]);
  useEffect(refresh, [refresh, provider, endpoint]);
  useEffect(() => desktop.on(AI_CHANNELS.statusChanged, onKeyChange), [onKeyChange]);
  const providerStatus = status?.providers.find((p) => p.provider === provider);
  const keySet = providerStatus?.keySet ?? false;
  useEffect(() => {
    setResult(null);
    setModels([]);
    setEntries([]);
    setAutomatic(undefined);
    let current = true;
    const gen = ++modelsGen.current;
    const needsKey = (KEYED_PROVIDERS as readonly string[]).includes(provider);
    if ((needsKey && !keySet) || (provider === "chatgpt" && (!status?.chatgpt.planUsageGranted || status.chatgpt.paused))) return;
    void desktop.invoke<AiModelList>(AI_CHANNELS.models, provider).then((r) => {
      if (current && gen === modelsGen.current) { setModels(r.models); setSuggested(r.suggested); setEntries(r.entries ?? []); setAutomatic(r.automatic); }
    }, () => undefined);
    return () => { current = false; };
  }, [provider, endpoint, keySet, keyRevision, status?.chatgpt.signedIn, status?.chatgpt.planUsageGranted, status?.chatgpt.activeProfile, status?.chatgpt.paused]);

  // What a blank Model field uses: the fresh list pick, else the runner's cached pick, else the built-in names.
  const auto = (KEYED_PROVIDERS as readonly string[]).includes(provider) ? automatic ?? providerStatus?.automatic ?? DEFAULT_MODELS[provider as KeyedProvider] : undefined;

  const test = async () => {
    setTesting(true);
    setResult(await desktop.invoke<AiTestResult>(AI_CHANNELS.test, provider).catch((e) => ({ ok: false, message: errorMessage(e) })));
    setTesting(false);
  };

  return (
    <div className="ai-settings">
      <p className="ai-settings-hint">Writing, saving, and exporting never need AI. Configure a provider below only if you want optional AI features.</p>
      <div><button className="button" onClick={openAiSetup}>Set up AI…</button></div>
      <label className="field">
        <span>Provider</span>
        <select aria-label="Provider" value={provider} onChange={(e) => setProvider(e.target.value as ProviderId)}>
          {PROVIDERS.map((id) => <option key={id} value={id}>{PROVIDER_LABELS[id]}</option>)}
        </select>
        <small className="ai-settings-hint">
          {provider === "ollama" ? (ollamaOnThisMac(endpoint) ? "Runs on this Mac. Nothing leaves it."
            : "Text you send goes to the Ollama server at the address under Advanced, not to a model on this Mac.") : "Text you send, such as a scene or a question, goes to this provider."}
        </small>
      </label>

      {provider === "ollama" ? <details><summary>Advanced</summary>
        <TextSetting label="Ollama address" name={AI_SETTINGS.ollamaEndpoint} placeholder={DEFAULT_OLLAMA_ENDPOINT} />
        <TextSetting label="Model" name={AI_SETTINGS.model(provider)} list="ai-models" placeholder={suggested ? `Automatic: ${suggested}` : "Automatic: an installed model"} />
      </details> : null}
      {(KEYED_PROVIDERS as readonly string[]).includes(provider) && status
        ? <KeyRow provider={provider as KeyedProvider} keySet={keySet} encryption={status.encryption} onKeyChange={onKeyChange} refresh={refresh} /> : null}
      {provider === "chatgpt" && status ? <ChatgptRow status={status.chatgpt} refresh={refresh} /> : null}

      <datalist id="ai-models">{models.map((m) => <option key={m} value={m} />)}</datalist>
      {provider === "chatgpt" ? <label className="field"><span>Model</span>
        <select aria-label="ChatGPT model" value={chatgptModel} onChange={(e) => setChatgptModel(e.target.value)}>
          <option value="">Automatic: first available model</option>
          {chatgptModel && !entries.some((model) => model.id === chatgptModel) ? <option value={chatgptModel}>{chatgptModel} (unavailable)</option> : null}
          {entries.map((model) => <option key={model.id} value={model.id}>{model.label}</option>)}
        </select>
      </label> : provider !== "ollama" ? <TextSetting label="Model" name={AI_SETTINGS.model(provider)} list="ai-models"
        placeholder={auto && auto.fast === auto.smart ? `Automatic: ${auto.fast}` : "Automatic"}
        hint={auto && auto.fast !== auto.smart ? `Blank means automatic: ${auto.fast} for proofreading, ${auto.smart} for questions.` : undefined} /> : null}

      <div className="ai-settings-row">
        <button className="button" disabled={testing} onClick={() => void test()}>{testing ? "Testing" : "Test connection"}</button>
        {result ? <span className={result.ok ? "ai-settings-ok" : "ai-settings-error"} role="status">{result.message}</span> : null}
      </div>

      <h3 className="ai-settings-heading">Assistant</h3>
      <label className="ai-settings-check"><input type="checkbox" checked={wholeScript} onChange={(e) => setWholeScript(e.target.checked)} />Let the assistant look up scenes as it needs them</label>
      <small className="ai-settings-hint">{wholeScript
        ? "It reads scenes, searches and looks up characters one step at a time. The note under each answer counts what it used."
        : "Each question sends the scene at the caret and as many nearby scenes as fit the model, plus a list of every scene. The note under each answer says how many."}</small>

      <h3 className="ai-settings-heading">Sentence completion</h3>
      <CompleteSetting />

      <h3 className="ai-settings-heading">Production data</h3>
      <BacklotRow />
    </div>
  );
}
