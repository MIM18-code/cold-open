// File > Draft History: the versions kept for this script, and what changed since the selected one.
import { plainText, scenesOf, type Script } from "@screenplay/engine";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";

import { HISTORY, type HistoryEntry } from "../../../shared/channels/history.ts";
import { app } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { decodeNative } from "../../core/fileformat.ts";
import { useScript, useSession } from "../../core/hooks.ts";
import { desktop, messageBox } from "../../core/platform.ts";
import type { DocumentSession } from "../../core/session.ts";
import { MenuButton } from "../../shell/MenuButton.tsx";
import { ChangedScenes, sceneCounts } from "../compare/changes.tsx";
import { nativeDraft } from "../compare/load.ts";
import { against, compareDraft, openComparison, type Result } from "../compare/state.ts";
import { historyId } from "./identity.ts";
import { snapshot } from "./index.tsx";
import { keepThen, restoreDraft, restoreScene } from "./restore.ts";
import { draftName, isAutomatic, openAsNewDraft, versionDate, versionTitle } from "./versions.ts";
import "./history.css";

const PREVIEW_CHARACTERS = 30_000;

const readVersion = (session: DocumentSession, id: string) => desktop.invoke<Uint8Array>(HISTORY.read, historyId(session), id);

/** Put a version, or one scene of it, into the open script as one undoable edit, after keeping the current draft. */
async function restore(session: DocumentSession, entry: HistoryEntry, scene: string): Promise<boolean> {
  const response = await messageBox({ type: "warning", message: scene ? "Restore this scene?" : "Restore this version?",
    detail: "Draft History keeps your current draft first. You can undo the restore.", buttons: ["Restore", "Cancel"], defaultId: 1, cancelId: 1 });
  if (response !== 0) return false;
  const data = await readVersion(session, entry.id);
  await keepThen(session, () => snapshot(session, "Before restoring a version"), () => {
    if (app.session !== session) throw new Error("Another script is open now.");
    const restored = decodeNative(data);
    try {
      if (!scene) restoreDraft(session, restored.doc);
      else restoreScene(session, restored.doc, scene);
    } finally { restored.doc.ydoc.destroy(); }
  });
  app.toast(scene ? "Scene restored." : "Draft restored.", "success");
  return true;
}

function VersionText({ script, scene }: { script: Script; scene: string }) {
  const [open, setOpen] = useState(false);
  const text = useMemo(() => {
    if (!open) return "";
    const found = scene ? scenesOf(script.paragraphs).find((s) => s.sceneId === scene) : undefined;
    return (found ? script.paragraphs.slice(found.start, found.end) : script.paragraphs).map((p) => plainText(p.runs)).join("\n\n");
  }, [open, script, scene]);
  return <details className="history-text" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
    <summary>{scene ? "Scene text" : "Full text"}</summary>
    {open ? <pre tabIndex={0}>{text.slice(0, PREVIEW_CHARACTERS)}</pre> : null}
    {text.length > PREVIEW_CHARACTERS ? <p role="status">Only the start is shown. Open the version as a new draft to read all of it.</p> : null}
  </details>;
}

function Preview({ entry, newer, held, busy, onCompare, onOpen, onRestore }: {
  entry: HistoryEntry; newer: HistoryEntry[]; held: Result; busy: boolean; onCompare(later?: HistoryEntry): void; onOpen(): void; onRestore(scene: string): void;
}) {
  const session = useSession();
  const [scene, setScene] = useState("");
  const { comparison, earlier: { script: base } } = against(held, session.script());
  const scenes = useMemo(() => scenesOf(base.paragraphs).map((s) => ({ id: s.sceneId, title: plainText(base.paragraphs[s.start]!.runs) || "(empty heading)" })), [base]);
  const { wordsAdded, wordsDeleted } = comparison.counts;
  return <>
    <header className="history-head">
      <div className="history-title"><strong>{versionTitle(entry)}</strong><time dateTime={entry.at}>{versionDate(entry.at)}</time></div>
      {entry.exports?.map((e) => <div key={e.at + e.name} className="history-export">Exported as {e.name}, {versionDate(e.at)}</div>)}
      <div className="history-actions">
        <button className="button" disabled={busy} onClick={() => onCompare()}>Compare with current</button>
        {newer.length > 0 && <MenuButton className="button" menuLabel="Later versions" align="right" disabled={busy}
          groups={[{ label: "Compare with a later version", items: newer.map(later => ({
            id: later.id, label: versionTitle(later), hint: versionDate(later.at), run: () => onCompare(later),
          })) }]}>Compare saved versions…</MenuButton>}
        <button className="button" disabled={busy} onClick={onOpen}>Open as new draft</button>
      </div>
    </header>
    <div className="history-changes">
      {comparison.identical ? <p>The script text hasn’t changed since this version.</p> : <>
        <p>Since this version: {sceneCounts(comparison)}, +{wordsAdded.toLocaleString()} −{wordsDeleted.toLocaleString()} words</p>
        <ChangedScenes key={held.id} comparison={comparison} />
      </>}
      <VersionText script={base} scene={scene} />
    </div>
    <footer className="history-restore">
      <select aria-label="Version restore scope" value={scene} disabled={session.readOnly} onChange={(e) => setScene(e.target.value)}>
        <option value="">Whole draft</option>{scenes.map((s) => <option key={s.id} value={s.id}>{s.title}</option>)}
      </select>
      <button className="button" disabled={busy || session.readOnly} onClick={() => onRestore(scene)}>Restore…</button>
    </footer>
  </>;
}

export function HistoryModal() {
  const session = useSession();
  // The preview is compared with the script as it is now, so follow a co-writer's edits.
  useScript(300);
  const [entries, setEntries] = useState<HistoryEntry[] | null>(null);
  const [selected, setSelected] = useState("");
  const [held, setHeld] = useState<{ id: string; data: Uint8Array; result: Result } | null>(null);
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const list = useRef<HTMLUListElement>(null), focusRow = useRef(false);

  /** List the versions again, keeping the selection if it is still there, or moving it to `prefer`. */
  const refresh = async (prefer?: string) => {
    const key = historyId(session);
    const next = key ? await desktop.invoke<HistoryEntry[]>(HISTORY.list, key) : [];
    if (app.session !== session) return;
    setEntries(next);
    setSelected((current) => [prefer, current].find((id) => id && next.some((e) => e.id === id)) ?? next[0]?.id ?? "");
  };
  useEffect(() => {
    setEntries(null); setHeld(null); setSelected("");
    void refresh().catch((e) => setError(errorMessage(e)));
  }, [session]);

  const load = async (id: string) => {
    const data = await readVersion(session, id);
    if (app.session !== session) throw new Error("Another script is open now.");
    return { data, draft: nativeDraft(data, "") };
  };
  useEffect(() => {
    if (!selected) { setHeld(null); return; }
    let stale = false;
    void load(selected).then(({ data, draft }) => {
      if (!stale) { setHeld({ id: selected, data, result: compareDraft(session, draft, "inline") }); setError(""); }
    }).catch((e) => { if (!stale) { setHeld(null); setError(errorMessage(e)); } });
    return () => { stale = true; };
  }, [selected, session]);

  // One row is in the tab order, with its menu; the arrow keys move between rows.
  useEffect(() => {
    for (const row of list.current?.children ?? []) {
      const current = (row as HTMLElement).dataset.id === selected;
      row.querySelector<HTMLElement>(".history-more")!.tabIndex = current ? 0 : -1;
      if (current && focusRow.current) row.querySelector<HTMLElement>(".history-row")!.focus();
    }
    focusRow.current = false;
  }, [entries, selected]);
  const onListKey = (event: KeyboardEvent<HTMLUListElement>) => {
    if (!entries || !(event.target as HTMLElement).classList.contains("history-row")) return;
    const at = entries.findIndex((e) => e.id === selected);
    const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: entries.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    if (!entries[next] || next === at) return;
    focusRow.current = true;
    setSelected(entries[next]!.id);
  };

  const perform = (task: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setError("");
    void task().catch((e) => setError(errorMessage(e))).finally(() => setBusy(false));
  };
  const draftFor = async (entry: HistoryEntry) => {
    const draft = held?.id === entry.id ? held.result.earlier : (await load(entry.id)).draft;
    return { ...draft, name: `${versionTitle(entry)}, ${versionDate(entry.at)}` };
  };
  const compare = (entry: HistoryEntry, later?: HistoryEntry) => perform(async () => {
    const modal = app.ui.modal;
    const base = await draftFor(entry), target = later && await draftFor(later);
    if (app.session === session && app.ui.modal === modal) openComparison(session, base, target);
  });
  const openDraft = (entry: HistoryEntry) => perform(async () => {
    await openAsNewDraft(held?.id === entry.id ? held.data : (await load(entry.id)).data, draftName(session.name, entry));
    app.closeModal();
  });
  const remove = (entry: HistoryEntry) => perform(async () => {
    const response = await messageBox({ type: "warning", message: `Remove “${versionTitle(entry)}” from Draft History?`,
      detail: "You can’t undo this. The open script stays as it is.", buttons: ["Keep", "Remove"], defaultId: 0, cancelId: 0 });
    if (response !== 1) return;
    await desktop.invoke(HISTORY.remove, historyId(session), entry.id);
    const at = entries!.findIndex((e) => e.id === entry.id);
    focusRow.current = true;
    await refresh(selected === entry.id ? (entries![at + 1] ?? entries![at - 1])?.id : undefined);
  });

  const entry = entries?.find((e) => e.id === selected);
  return <div className="history-browser">
    <div className="history-side">
      <form className="history-create" onSubmit={(e) => { e.preventDefault(); perform(async () => {
        app.flushPending();
        const made = await snapshot(session, label, true);
        // Saving empties the name, which switches its button off.
        focusRow.current = !(document.activeElement instanceof HTMLInputElement);
        setLabel("");
        await refresh(made.id);
      }); }}>
        <input aria-label="Version name" placeholder="Name this draft" value={label} maxLength={160} disabled={session.readOnly} onChange={(e) => setLabel(e.target.value)} />
        <button className="button" disabled={busy || session.readOnly || !label.trim()}>Save version</button>
      </form>
      {session.readOnly ? <p role="status">This script is read-only.</p>
        : session.format !== "screenplay" ? <p role="status">Save this script as a Cold Open file to keep its history after you close it.</p> : null}
      {entries?.length ? <ul className="history-list" ref={list} aria-label="Versions" onKeyDown={onListKey}>
        {entries.map((e) => <li key={e.id} data-id={e.id} className={e.id === selected ? "on" : ""}>
          <button type="button" className="history-row" aria-current={e.id === selected || undefined} tabIndex={e.id === selected ? 0 : -1} title={versionTitle(e)} onClick={() => setSelected(e.id)}>
            <span className={`history-name ${isAutomatic(e) && !e.exports?.length ? "quiet" : ""}`}>{versionTitle(e)}</span>
            <time dateTime={e.at}>{versionDate(e.at)}</time>
          </button>
          <MenuButton className="history-more" align="right" label={`Actions for ${versionTitle(e)}, ${versionDate(e.at)}`} menuLabel="Version actions" groups={[
            { items: [{ id: "compare", label: "Compare with Current", run: () => compare(e) }, { id: "open", label: "Open as New Draft", run: () => openDraft(e) }] },
            { items: [{ id: "remove", label: "Remove…", disabled: session.readOnly, run: () => remove(e) }] },
          ]}><svg width="14" height="4" viewBox="0 0 14 4" aria-hidden="true"><g fill="currentColor"><circle cx="2" cy="2" r="1.3" /><circle cx="7" cy="2" r="1.3" /><circle cx="12" cy="2" r="1.3" /></g></svg></MenuButton>
        </li>)}
      </ul> : entries ? <p>No versions yet.</p> : null}
    </div>
    <section className="history-preview" aria-label="Selected version">
      {error ? <p role="alert">{error}</p> : null}
      {entry && held?.id === entry.id ? <Preview key={entry.id} entry={entry} newer={entries!.slice(0, entries!.indexOf(entry))} held={held.result} busy={busy}
        onCompare={later => compare(entry, later)} onOpen={() => openDraft(entry)}
        onRestore={(scene) => perform(async () => { if (await restore(session, entry, scene)) await refresh(); })} /> : null}
    </section>
  </div>;
}
