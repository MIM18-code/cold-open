import { useEffect, useRef, useState } from "react";
import { app, type Feature } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { desktop } from "../../core/platform.ts";
import { CHANNELS } from "../../../shared/api.ts";
import "./project-search.css";
import type { ScriptHit } from "../../../main/workspace/search.ts";
interface Result {
    path: string;
    name: string;
    hash: string;
    hits: ScriptHit[];
    truncated: boolean;
}
// The main process keeps the chosen files granted for this window, so the dialog can offer them again on reopen.
let rememberedFiles: { path: string; name: string }[] = [];
let rememberedQuery = "";
function SearchDialog() {
    const [files, setFilesState] = useState(rememberedFiles), [query, setQueryState] = useState(rememberedQuery), [matchCase, setMatchCase] = useState(false), [busy, setBusy] = useState(false), [results, setResults] = useState<Result[]>([]), [searched, setSearched] = useState(""), [error, setError] = useState("");
    const setFiles = (next: typeof files) => { rememberedFiles = next; setFilesState(next); };
    const setQuery = (next: string) => { rememberedQuery = next; setQueryState(next); };
    const epoch = useRef(0);
    useEffect(() => () => { epoch.current++; void desktop.invoke("project-search:cancel"); }, []);
    const choose = async () => { try {
        const next = await desktop.invoke<typeof files | null>("project-search:choose");
        if (next) {
            setFiles(next);
            setResults([]);
            setError("");
        }
    }
    catch (e) {
        setError(errorMessage(e));
    } };
    const search = async () => { const id = ++epoch.current; setBusy(true); setError(""); try {
        const value = await desktop.invoke<{
            results: Result[];
            errors: string[];
        }>("project-search:run", query, matchCase);
        if (id === epoch.current) {
            setResults(value.results);
            setSearched(query);
            setError(value.errors.join("\n"));
        }
    }
    catch (e) {
        if (id === epoch.current)
            setError(errorMessage(e));
    }
    finally {
        if (id === epoch.current)
            setBusy(false);
    } };
    const matched = results.filter((r) => r.hits.length > 0);
    const totalHits = matched.reduce((n, r) => n + r.hits.length, 0);
    const show = (result: Result, hit: ScriptHit) => {
        if (app.session.path !== result.path) return void desktop.invoke(CHANNELS.newWindow, result.path).catch((e) => setError(errorMessage(e)));
        const paragraph = app.session.script().paragraphs[hit.paragraphIndex];
        if (app.session.dirty || app.session.fileHash !== result.hash || !paragraph) return setError("This script has changed since it was saved. Use Find in its own window.");
        app.closeModal();
        app.setView("script");
        setTimeout(() => { app.editor?.revealParagraph(paragraph.id); app.editor?.setSelection({ paragraphId: paragraph.id, offset: hit.offset }); }, 0);
    };
    const mark = (hit: ScriptHit) => {
        const at = matchCase ? hit.text.indexOf(searched) : hit.text.toLowerCase().indexOf(searched.toLowerCase());
        return at < 0 ? hit.text : <>{hit.text.slice(0, at)}<mark>{hit.text.slice(at, at + searched.length)}</mark>{hit.text.slice(at + searched.length)}</>;
    };
    return <div className="project-search">
    <form onSubmit={(e) => { e.preventDefault(); void search(); }}>
      <input type="search" autoFocus={files.length > 0} aria-label="Search across scripts" placeholder="Find in scripts" maxLength={300} value={query} onChange={(e) => setQuery(e.target.value)} />
      <label className="check"><input type="checkbox" checked={matchCase} onChange={(e) => setMatchCase(e.target.checked)} /><span>Match case</span></label>
      {busy ? <button type="button" className="button" onClick={() => { epoch.current++; setBusy(false); void desktop.invoke("project-search:cancel"); }}>Stop</button>
        : <button className="button primary" disabled={!files.length || !query.trim()}>Search</button>}
    </form>
    <div className="project-search-files"><span title={files.map((f) => f.path).join("\n")}>{files.length ? `In ${files.map((f) => f.name).join(", ")}` : "No scripts chosen"}</span>
      <button className="button" disabled={busy} onClick={() => void choose()}>{files.length ? "Change scripts…" : "Choose scripts…"}</button></div>
    {error && <p role="alert" style={{ whiteSpace: "pre-wrap" }}>{error}</p>}
    <p className="project-search-count" role="status">{results.length > 0 ? totalHits > 0 ? `${totalHits} matching ${totalHits === 1 ? "paragraph" : "paragraphs"}` : "No matches in these scripts." : "Searches the last saved version of each script."}</p>
    {matched.length ? <div className="project-search-results">{matched.map((result) => <section key={result.path} aria-label={result.name}><h3 title={result.path}>{result.name}</h3>
      {result.hits.map((hit) => <button type="button" key={hit.paragraphId} title={app.session.path === result.path ? "Show in this window" : "Open this script"} onClick={() => show(result, hit)}>
        <small>{hit.heading}</small><span>{mark(hit)}</span></button>)}
      {result.truncated && <p className="empty-note">Only the first 100 are listed.</p>}
    </section>)}</div> : null}
  </div>;
}
const feature: Feature = { id: "project-search", commands: [{ id: "search.projects", label: "Search Across Scripts…", menu: "Edit", group: "find", run: () => app.openModal("search.projects") }], modals: [{ id: "search.projects", title: "Search Across Scripts", width: 720, component: SearchDialog }] };
export default feature;
