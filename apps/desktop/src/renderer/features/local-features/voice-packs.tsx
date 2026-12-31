import { useEffect, useState } from "react";
import { CHANNELS } from "../../../shared/api.ts";
import { TABLE_READ, type ReadEngine, type ReaderStatus, type VoicePackState } from "../../../shared/channels/table-read.ts";
import { errorMessage } from "../../core/errors.ts";
import { app } from "../../core/app.ts";
import { desktop, messageBox } from "../../core/platform.ts";
import { cancelVoiceDownload, downloadVoice, forgetVoiceDownload, useShowsVoiceDownload, useVoiceDownload } from "../table-read/voice-download.ts";
import { downloadSize, memoryWarning, packPurpose, playbackPack, VOICES_CHANGED } from "../table-read/voice-setup.ts";

export function VoicePacks() {
  const [packs, setPacks] = useState<VoicePackState[]>([]), [status, setStatus] = useState<ReaderStatus>();
  const [confirm, setConfirm] = useState<string>(), [allow, setAllow] = useState(false);
  const download = useVoiceDownload(), [removing, setRemoving] = useState(false), busy = download.busy || removing;
  const [error, setError] = useState(""), [removeError, setRemoveError] = useState<{ id: string; message: string }>();
  useShowsVoiceDownload(true);
  const refresh = async () => {
    const [models, reader] = await Promise.all([desktop.invoke<VoicePackState[]>(TABLE_READ.models), desktop.invoke<ReaderStatus>(TABLE_READ.status)]);
    setPacks(models); setStatus(reader);
  };
  useEffect(() => {
    void refresh().catch((e) => setError(errorMessage(e)));
    return desktop.on(TABLE_READ.modelsChanged, () => { void refresh().catch((e) => setError(errorMessage(e))); });
  }, []);
  const changed = async () => { await refresh(); window.dispatchEvent(new Event(VOICES_CHANGED)); };
  const install = async (pack: VoicePackState) => {
    setConfirm(undefined);
    await downloadVoice(pack.id, allow);
    await changed().catch((e) => setError(errorMessage(e)));
  };
  const remove = async (pack: VoicePackState) => {
    setRemoving(true); setRemoveError(undefined);
    try { await desktop.invoke(TABLE_READ.remove, pack.id); forgetVoiceDownload(pack.id); await changed(); }
    catch (e) { setRemoveError({ id: pack.id, message: errorMessage(e) }); }
    finally { setRemoving(false); }
  };
  const [moreOpen, setMoreOpen] = useState(false);
  // The engine chosen in Table Read, or the default voice, comes first; the rest wait under More voices.
  const main = playbackPack(packs, app.setting<ReadEngine | "">("tableRead.engine", "") || "phonon", status?.memoryGB) ?? packs[0];
  const others = packs.filter((pack) => pack !== main);
  const card = (pack: VoicePackState) => {
    const warning = memoryWarning(pack, status?.memoryGB), own = download.packId === pack.id && !pack.installed, running = own && download.busy, message = own ? download.message : "";
    return <section className="rewrite-item" key={pack.id} aria-label={pack.label} style={{ marginBottom: 12 }}>
      <h4>{pack.label} <span className="voice-pack-state">{pack.installed ? "Installed" : pack.diskBytes && !running ? "Incomplete" : ""}</span></h4>
      <p>{packPurpose(pack)}</p>
      <p className="voice-pack-meta">{pack.unresolved ? "Download unavailable" : downloadSize(pack.installed ? pack.diskBytes : pack.sizeBytes)} · needs {pack.memoryGB} GB memory · {(pack.licenseUrls ?? []).length
        ? (pack.licenseUrls ?? []).map((url, i) => <span key={url}>{i > 0 && " · "}<button className="voice-pack-license" onClick={() => void desktop.invoke(CHANNELS.openExternal, url).catch((e) => setError(errorMessage(e)))}>{i === 0 ? pack.license : `notice ${i + 1}`}</button></span>)
        : pack.license}</p>
      {warning && <p role="note">{warning}</p>}
      {pack.unresolved && <p role="alert">{pack.unresolved}</p>}
      {message && <p role={download.failed ? "alert" : "status"}>{message}</p>}
      {removeError?.id === pack.id && <p role="alert">{removeError.message}</p>}
      {!pack.installed && !running && confirm !== pack.id && <button className={`button${pack === main ? " primary" : ""}`} disabled={busy || !!pack.unresolved} onClick={() => { setConfirm(pack.id); setAllow(false); }}>{pack.diskBytes ? "Resume install…" : message ? "Retry…" : "Install…"}</button>}
      {pack.diskBytes > 0 && !running && confirm !== pack.id && <button className="button" disabled={busy} onClick={async () => {
        const response = await messageBox({ type: "warning", message: `Remove ${pack.label}?`, detail: `This deletes ${downloadSize(pack.diskBytes)} of downloaded voice model from this Mac. You can download it again later.`, buttons: ["Keep", "Remove"], defaultId: 0, cancelId: 0 });
        if (response === 1) await remove(pack);
      }}>Remove…</button>}
      {confirm === pack.id && <div role="group" aria-label={`Confirm ${pack.label} download`}>
        <p>Download {downloadSize(pack.sizeBytes)} ({pack.license})? Only the voice model downloads. Your script stays on this Mac.</p>
        <details className="voice-pack-details"><summary>Details</summary><p>{pack.provenance}</p></details>
        {warning && <label><input type="checkbox" checked={allow} onChange={(e) => setAllow(e.target.checked)}/>Install anyway with less memory</label>}
        <div className="preference-actions"><button className="button primary" disabled={busy || (!!warning && !allow)} onClick={() => void install(pack)}>Confirm download</button>
        <button className="button" onClick={() => setConfirm(undefined)}>Back</button></div>
      </div>}
      {running && <div role="status"><progress aria-label={`Download ${pack.label}`} value={download.progress?.completedBytes ?? 0} max={download.progress?.totalBytes || pack.sizeBytes || 1}/>
        <span>{download.progress ? `${downloadSize(download.progress.completedBytes)} / ${downloadSize(download.progress.totalBytes)}` : "Preparing…"}</span>
        <button className="button" onClick={() => void cancelVoiceDownload().catch((e) => setError(errorMessage(e)))}>Cancel download</button>
      </div>}
    </section>;
  };
  return <div aria-label="Voice packs">
    <p>Voice packs require Apple silicon and macOS 15+. Apple Premium voices are added in System Settings &gt; Accessibility &gt; Spoken Content.</p>
    {main && card(main)}
    {others.length > 0 && <details className="voice-pack-more" open={moreOpen || others.some((pack) => pack.diskBytes > 0 || pack.id === download.packId || pack.id === confirm)}
      onToggle={(event) => setMoreOpen(event.currentTarget.open)}><summary>More voices</summary>{others.map(card)}</details>}
    {error && <p role="alert">{error}</p>}
    <button className="button" disabled={busy} onClick={() => void refresh().catch((e) => setError(errorMessage(e)))}>Refresh voice packs</button>
  </div>;
}
