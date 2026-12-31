// The scripts opened lately, pinned ones first: the Open Recent dialog, and the list a blank new script starts with.
import { paragraphText } from "@screenplay/engine";
import { useEffect, useRef, useState } from "react";
import { app } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useSetting } from "../../core/hooks.ts";
import { desktop } from "../../core/platform.ts";
import type { DocumentSession } from "../../core/session.ts";
import { CHANNELS } from "../../../shared/api.ts";
import { runFromButton, thenScript } from "../../shell/script-focus.ts";
import { openFailed, openPath } from "../file/index.tsx";
import "./recent.css";

function useRecent() {
  const [recent, setRecent] = useState<string[] | null>(null);
  const [error, setError] = useState("");
  const [stored, setPins] = useSetting<string[]>("workspace.pinnedScripts", []);
  useEffect(() => {
    let active = true;
    const read = () => void desktop.invoke<string[]>(CHANNELS.recentFiles).then(
      (files) => { if (active) setRecent(files); },
      (failure) => { if (active) { setRecent([]); setError(errorMessage(failure)); } });
    read();
    // Back from Finder, where a script may have been deleted.
    window.addEventListener("focus", read);
    return () => { active = false; window.removeEventListener("focus", read); };
  }, []);
  const pins = Array.isArray(stored) ? stored.filter((path) => typeof path === "string").slice(0, 20) : [];
  // Only offer entries still present in the main-process verified recent-file collection.
  const paths = [...recent ?? []].sort((a, b) => Number(pins.includes(b)) - Number(pins.includes(a)));
  return {
    paths, pins, error, loading: recent === null,
    togglePin: (path: string) => void setPins(pins.includes(path) ? pins.filter((p) => p !== path) : [...pins, path].slice(-20)),
  };
}

const fileOf = (path: string) => path.split("/").pop() ?? path;
const nameOf = (path: string) => fileOf(path).replace(/\.(screenplay|fdx|fountain|spmd|txt)$/i, "");
const folderOf = (path: string) => path.split("/").at(-2) ?? "";

function PinIcon({ on }: { on: boolean }) {
  return <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M5.5 1.5h5l-.8 5 2.3 2.3v1.4H4V8.8l2.3-2.3-.8-5zM8 10.2v4.3" fill={on ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" strokeLinecap="round" />
  </svg>;
}

/** File > Open Recent. */
export function RecentScripts() {
  const { paths, pins, error, loading, togglePin } = useRecent();
  const [failed, setFailed] = useState("");
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => { if (!loading) root.current?.querySelector<HTMLElement>(".recent-open")?.focus(); }, [loading]);
  const open = (path: string) => void openPath(path).then(() => {
    // Opening can put up its own dialog, such as restoring a saved cast. Close only this one.
    if (app.ui.modal?.id === "file.recent") app.closeModal();
  }, (reason) => setFailed(openFailed(path, reason)));
  return <div className="recent-scripts" ref={root}>
    {(failed || error) && <p role="alert">{failed || error}</p>}
    {paths.length ? <ul>{paths.map((path) => {
      const pinned = pins.includes(path);
      return <li key={path}>
        <button type="button" className="recent-open" title={path} onClick={() => open(path)}><strong>{fileOf(path)}</strong><small>{path}</small></button>
        <button type="button" className={`icon-button recent-pin ${pinned ? "on" : ""}`} aria-pressed={pinned}
          aria-label={`${pinned ? "Unpin" : "Pin"} ${fileOf(path)}`} title={pinned ? "Unpin" : "Keep at the top"} onClick={() => togglePin(path)}><PinIcon on={pinned} /></button>
      </li>;
    })}</ul> : <p className="empty-note">{loading ? "Loading…" : "No recent scripts."}</p>}
    <div className="modal-actions">
      <button className="button" onClick={() => { app.closeModal(); void app.runCommand("file.open"); }}>Open another script…</button>
    </div>
  </div>;
}

const SHOWN = 8;
/** A new script nobody has written in. A template that brings its own scenes is past this. */
export const atStart = (session: DocumentSession) => session.pristine
  && !session.script().paragraphs.some((paragraph) => paragraph.type === "sceneHeading" && paragraphText(paragraph).trim());

/** What stands in for the left sidebar's tabs before there are any scenes: the way back to work already begun. */
export function StartList() {
  const { paths, loading } = useRecent();
  if (loading) return null;
  return <div className="start-list">
    {paths.length ? <section aria-labelledby="start-recent">
      <h3 id="start-recent">Recent scripts</h3>
      {paths.slice(0, SHOWN).map((path) => <button type="button" key={path} title={path}
        onClick={(event) => void thenScript(event.currentTarget, openPath(path).catch((reason) => app.toast(openFailed(path, reason), "error")))}>
        <strong>{nameOf(path)}</strong><small>{folderOf(path)}</small></button>)}
      {paths.length > SHOWN ? <button type="button" className="start-all" onClick={() => void app.runCommand("file.recent")}>Show all {paths.length}…</button> : null}
    </section> : null}
    <div className="start-actions">
      <button type="button" className="button" onClick={(event) => void runFromButton(event.currentTarget, "file.open")}>Open…</button>
      <button type="button" className="button" onClick={() => void app.runCommand("template.new")}>New from template…</button>
    </div>
  </div>;
}
