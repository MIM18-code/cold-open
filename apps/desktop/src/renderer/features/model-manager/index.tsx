import { useEffect, useRef, useState } from "react";
import { app, type Feature } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useApp, useSetting } from "../../core/hooks.ts";
import { desktop } from "../../core/platform.ts";
import { SETTING_DEFAULTS, SETTING_KEYS, type FormatWith } from "../../../shared/channels/dictation.ts";
import { LocalServerSettings } from "../dictation/Settings.tsx";
import "./model-manager.css";
import type { InstalledModel, ModelPin, ModelProgress } from "../../../main/models/ollama.ts";
interface Status {
    installed: InstalledModel[];
    pins: ModelPin[];
    progress: ModelProgress | null;
    downloading: boolean;
    source: string;
}
function ModelManager() {
    const [status, setStatus] = useState<Status | null>(null), [progress, setProgress] = useState<ModelProgress | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState(""), [notice, setNotice] = useState("");
    const [provider] = useSetting(SETTING_KEYS.provider, SETTING_DEFAULTS.provider), [model] = useSetting(SETTING_KEYS.model, SETTING_DEFAULTS.model);
    const inUse = (name: string) => provider === "ollama" && model === name;
    const [formatWith] = useSetting<FormatWith>(SETTING_KEYS.formatWith, SETTING_DEFAULTS.formatWith);
    const pausing = useRef(false);
    const refresh = async (explicit = false) => { try {
        const s = await desktop.invoke<Status>("models:status");
        setStatus(s);
        setProgress(s.progress);
        setError("");
        setNotice("");
    }
    catch {
        if (explicit) {
            setNotice("");
            setError("Could not reach Ollama. Start Ollama and check again.");
        } else {
            setError("");
            setNotice("Ollama is not running.");
        }
    } };
    useEffect(() => { void refresh(false); return desktop.on("models:progress", (value) => setProgress(value as ModelProgress)); }, []);
    const run = async (channel: string, ...args: unknown[]) => { pausing.current = false; setBusy(true); setError(""); setNotice(""); try {
        await desktop.invoke(channel, ...args);
        await refresh(true);
    }
    catch (e) {
        if (!pausing.current) setError(errorMessage(e));
    }
    finally {
        setBusy(false);
    } };
    const source = status?.installed.find((m) => m.name === status.source), percent = progress?.total && progress.completed !== undefined ? Math.min(100, Math.round(progress.completed / progress.total * 100)) : null;
    const size = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
    const versions = status?.pins ?? [];
    // With no model on this Mac and nothing asking for one here, Set up AI in the AI section is the only setup. The
    // server fold then belongs to Format with, just above, and this section has no title of its own.
    const asked = useApp((a) => (a.ui.modal?.props as { section?: string } | undefined)?.section === "modelManager");
    const offered = asked || formatWith === "local" || !!status?.installed.length || !!status?.downloading || busy || !!progress;
    return <div className={`model-manager${offered || versions.length || error ? "" : " model-manager-untitled"}`}>
    {offered && <>{source ? <p className="model-manager-installed">Installed · {source.name} · {size(source.size)}</p>
      : <p>Local formatting uses Ollama and a model download of about 4 GB. Your text stays on this Mac.</p>}
    <div className="preference-actions">
      <button className="button" disabled={busy || !!status?.downloading} onClick={() => void run("models:pull")}>{source ? "Repair or update…" : "Set up formatting on this Mac…"}</button>
      {(busy || status?.downloading) ? <button className="button" onClick={() => { pausing.current = true; void desktop.invoke("models:cancel"); }}>Pause download</button>
        : <button className="button" onClick={() => void refresh(true)}>Check again</button>}
    </div>
    {notice && !error && <p role="status">{notice}</p>}</>}
    {progress && !(progress.state === "error" && error) && <div role="status"><p>{progress.status}{percent !== null ? ` · ${percent}%` : ""}</p>{percent !== null && <progress aria-label="Model download progress" max={100} value={percent}/>}</div>}
    {error && <p role="alert">{error}</p>}
    {source || versions.length ? <details><summary>Versions</summary>
      <p>Format Draft keeps using the version chosen here, even after a newer one is downloaded.</p>
      {source ? <div className="model-manager-version"><span><strong>{source.name}</strong><small title={source.digest}>{size(source.size)} · {source.digest.replace(/^sha256:/, "").slice(0, 12)}</small></span>
        {inUse(source.name) && <small>In use</small>}
        <button className="button" disabled={busy} onClick={() => void run("models:use", source.digest)}>Keep and use</button></div> : null}
      {versions.map((pin) => <div className="model-manager-version" key={pin.name}><span><strong>{pin.name}</strong><small title={pin.digest}>{size(pin.size)} · {pin.digest.replace(/^sha256:/, "").slice(0, 12)}</small></span>
        <button className="button" disabled={busy || inUse(pin.name)} onClick={() => void run("models:select-pin", pin.name)}>{inUse(pin.name) ? "In use" : "Use"}</button>
        <button className="button" disabled={busy} onClick={() => void run("models:remove", pin.name)}>Remove…</button></div>)}
    </details> : null}
    <LocalServerSettings />
  </div>;
}
const feature: Feature = { id: "model-manager", settings: [{ id: "modelManager", title: "Formatting on this Mac", order: 21, component: ModelManager }], commands: [{ id: "models.open", label: "Local Formatting Model…", run: () => app.openModal("workspace.settings", { section: "modelManager" }) }] };
export default feature;
