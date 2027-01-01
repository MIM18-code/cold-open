import { useCallback, useEffect, useRef, useState } from "react";
import { AI_CHANNELS, AI_SETTINGS, DEFAULT_OLLAMA_ENDPOINT, sameOllamaModel, type AiStatus, type LocalAiSetup } from "../../../shared/channels/ai.ts";
import type { ModelProgress } from "../../../main/models/ollama.ts";
import { app, type ModalProps } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { desktop } from "../../core/platform.ts";
import { ChatgptRow } from "./Settings.tsx";
import { destinationName, isLoopbackAddress } from "./provider.ts";
import { aiSetupReady, setUpInSettings } from "./setup.ts";
import { chatgptReady, setupStep } from "./setup-state.ts";

export function AiSetup({ close, props: purpose }: ModalProps) {
  const endpoint = app.setting<string>(AI_SETTINGS.ollamaEndpoint, DEFAULT_OLLAMA_ENDPOINT);
  const localName = isLoopbackAddress(endpoint) ? "AI on this Mac" : destinationName("ollama", endpoint);
  const [local, setLocal] = useState<LocalAiSetup | null>(null), [status, setStatus] = useState<AiStatus | null>(null);
  const [progress, setProgress] = useState<ModelProgress | null>(null), [busy, setBusy] = useState(false);
  const [canPause, setCanPause] = useState(false), [error, setError] = useState("");
  const mounted = useRef(true), notified = useRef<string | null>(null), polling = useRef(false), pulling = useRef(false);
  const refresh = useCallback(async () => {
    if (polling.current) return;
    polling.current = true;
    try {
      const [readiness, ai, download] = await Promise.all([
        desktop.invoke<LocalAiSetup>(AI_CHANNELS.localSetup), desktop.invoke<AiStatus>(AI_CHANNELS.status),
        desktop.invoke<{ progress: ModelProgress | null; downloading: boolean; canCancel: boolean }>("models:status", { fromAiSetup: true }),
      ]);
      if (!mounted.current) return;
      setLocal(readiness); setStatus(ai); setBusy(download.downloading || pulling.current); setCanPause(download.canCancel || pulling.current);
      setProgress(download.progress);
    } catch { if (mounted.current) setError("Could not check AI setup. Close this sheet and try again."); }
    finally { polling.current = false; }
  }, []);
  useEffect(() => {
    mounted.current = true;
    void refresh();
    const timer = setInterval(() => void refresh(), 2000);
    const off = desktop.on("models:progress", (value) => setProgress(value as ModelProgress));
    return () => { mounted.current = false; clearInterval(timer); off(); };
  }, [refresh]);
  // A provider changes only on the writer's choice in this sheet: "Use ChatGPT", a sign-in started here, or a step of
  // "Run on this Mac". Being signed in already, a sign-in in another window, or a local model that happens to be ready
  // isn't a choice.
  const signedIn = !!status && chatgptReady(status), [useChatgpt, setUseChatgpt] = useState(false);
  const signingIn = useRef(false), [localChosen, setLocalChosen] = useState(() => app.setting<string>(AI_SETTINGS.provider, "ollama") === "ollama");
  // The sign-in started here is used once; cancelling or failing it ends it, so a later sign-in elsewhere changes nothing.
  // A poll that began before the click can still report "not pending"; only the end of a sign-in seen pending counts.
  const pending = !!status?.chatgpt.pending, sawPending = useRef(false);
  useEffect(() => {
    if (!signingIn.current) return;
    if (signedIn) { signingIn.current = sawPending.current = false; setUseChatgpt(true); }
    else if (pending) sawPending.current = true;
    else if (sawPending.current) signingIn.current = sawPending.current = false;
  }, [signedIn, pending, status]);
  const local_ = () => {
    setLocalChosen(true); setUseChatgpt(false);
    // A local model chosen in Settings and since deleted would hold every step at Download; let the default take over.
    const chosen = app.setting<string>(AI_SETTINGS.model("ollama"), "");
    if (chosen) void desktop.invoke<{ models: string[] }>(AI_CHANNELS.models, "ollama")
      .then(({ models }) => models.some((m) => sameOllamaModel(m, chosen)) ? undefined : app.setSetting(AI_SETTINGS.model("ollama"), "")).then(() => refresh(), () => undefined);
  };
  const activeProgress: ModelProgress | null = busy
    ? progress ?? { state: "downloading", status: "" }
    : progress?.state === "paused" ? progress : null;
  const step = setupStep(local, useChatgpt, activeProgress);
  useEffect(() => {
    if ((step !== "ready" && step !== "chatgpt-ready") || (step === "ready" && !localChosen) || notified.current === step) return;
    notified.current = step;
    const finish = async () => {
      if (step === "ready") {
        const chosen = app.setting<string>(AI_SETTINGS.model("ollama"), "");
        if (chosen) {
          const models = await desktop.invoke<{ models: string[] }>(AI_CHANNELS.models, "ollama");
          if (!models.models.some((m) => sameOllamaModel(m, chosen))) await app.setSetting(AI_SETTINGS.model("ollama"), "");
        }
      }
      if (!mounted.current || notified.current !== step) return;
      await app.setSetting(AI_SETTINGS.provider, step === "chatgpt-ready" ? "chatgpt" : "ollama");
      setError("");
      aiSetupReady();
    };
    void finish().catch(() => { notified.current = null; setError("Could not select AI. Close this sheet and try again."); });
  }, [step, localChosen]);
  const pull = async (setupOnMac = false) => {
    if (pulling.current) return;
    local_();
    pulling.current = true;
    setBusy(true); setCanPause(true); setProgress(setupOnMac ? { state: "preparing", status: "Checking this Mac…" } : { state: "downloading", status: "" }); setError("");
    try { await desktop.invoke("models:pull", { fromAiSetup: true, setupOnMac }); }
    catch (e) {
      // Pausing rejects the pull too; its progress event carries the paused state.
      if (mounted.current && !pausing.current) setError(setupOnMac && e instanceof Error ? errorMessage(e) : "The model download stopped. Check your internet connection and free space, then try again.");
    } finally { pulling.current = false; pausing.current = false; if (mounted.current) { setBusy(false); await refresh(); } }
  };
  const pausing = useRef(false);
  const percent = progress?.total && progress.completed !== undefined ? Math.min(100, Math.round(progress.completed / progress.total * 100)) : undefined;
  // The sheet opens with only the API key button to focus. Once the choices are there, start at the first one.
  const sheet = useRef<HTMLDivElement>(null), apiKey = useRef<HTMLButtonElement>(null), loaded = !!status;
  useEffect(() => {
    if (loaded && (document.activeElement === apiKey.current || document.activeElement === document.body)) sheet.current?.querySelector<HTMLElement>("button:not([disabled])")?.focus();
  }, [loaded]);
  // Setting it up here always uses this Mac, whatever address is in Settings.
  const installs = step === "not-installed" || step === "not-running";
  const done = (step === "ready" && localChosen) || step === "chatgpt-ready";
  return <div className="ai-setup" ref={sheet}>
    {!done && (status?.active.provider === "chatgpt" && !status.chatgpt.signedIn ? <p>You aren't signed in to ChatGPT. Sign in, or choose another option.</p>
      : !purpose && <p>Spelling and grammar are already checked as you type. AI catches more mistakes and answers questions about your script.</p>)}
    <section className="rewrite-item" aria-label="Use your ChatGPT plan">
      {!done && <p>Uses your own ChatGPT plan. {!purpose && "Checks spelling, grammar and continuity. "}Your script goes to OpenAI.</p>}
      {!status ? <p role="status">Checking ChatGPT sign-in…</p>
        : signedIn ? step !== "chatgpt-ready" && <button className="button" onClick={() => setUseChatgpt(true)}>Use ChatGPT</button>
        : <ChatgptRow status={status.chatgpt} refresh={() => void refresh()} setup onSignIn={() => { signingIn.current = true; sawPending.current = false; }} />}
      {step === "chatgpt-ready" && <p role="status">ChatGPT is ready.</p>}
    </section>
    <section className="rewrite-item" aria-label="Run on this Mac">
      <div role="status" aria-live="polite">
        {step === "checking" && <p>Checking {localName}…</p>}
        {!done && step !== "checking" && <p>Free. {!purpose && "Checks spelling and grammar, not continuity. "}{(installs || isLoopbackAddress(endpoint)) && "Your script stays on this Mac."}</p>}
        {installs && <>
          <p>{step === "not-installed"
            ? "Cold Open will install Ollama and a writing model (about 4 GB)."
            : "Cold Open will start Ollama and download a writing model if needed (about 4 GB)."}</p>
          {app.setting<string>(AI_SETTINGS.ollamaEndpoint, DEFAULT_OLLAMA_ENDPOINT).trim().replace(/\/+$/, "") !== DEFAULT_OLLAMA_ENDPOINT &&
            <p>This switches AI from the server in Settings to this Mac.</p>}
          <button className="button" disabled={busy} onClick={() => void pull(true)}>Set up local AI</button></>}
        {(step === "no-model" || step === "paused") && <><p>{step === "paused" ? "Download paused. Completed files are saved." : `${isLoopbackAddress(endpoint) ? "Ollama" : localName} needs a writing model (about 4 GB).`}</p>
          <button className={`button${step === "paused" ? " primary" : ""}`} disabled={busy} onClick={() => void pull()}>{step === "paused" ? "Resume model download" : error ? "Retry model download" : "Download writing model"}</button></>}
        {(step === "preparing" || step === "downloading") && <><progress aria-label="AI download" value={percent} max={100} />
          <p>{progress?.state === "preparing" ? progress.status : progress?.state === "verifying" ? "Checking the download…" : percent === undefined ? "Preparing download…" : `Downloading: ${percent}%`}</p>
          <button className="button" disabled={!canPause || pausing.current} onClick={() => {
            pausing.current = true;
            void desktop.invoke("models:cancel").catch(() => { pausing.current = false; setError("Could not pause the download. Try again."); });
          }}>Pause</button><p className="ai-settings-hint">{canPause ? "Pausing keeps completed files." : "Pause this download in the window where it started."} The download continues if you close setup.</p></>}
        {step === "ready" && (localChosen ? <p>{localName} is ready.</p>
          : <button className="button" onClick={local_}>Use {localName}</button>)}
      </div>
    </section>
    <div><button ref={apiKey} className="button" onClick={setUpInSettings}>Add an API key in Settings…</button></div>
    {error && <p className="ai-settings-error" role="alert">{error}</p>}
    <div className="ai-setup-actions">{done ? <button className="button primary" onClick={close}>Done</button>
      : <button className="button" onClick={close}>{busy ? "Close setup" : "Not now"}</button>}</div>
  </div>;
}
