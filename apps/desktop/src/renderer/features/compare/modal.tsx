import { type Comparison, insertedRanges } from "@screenplay/engine";
import { useEffect, useState } from "react";

import { CHANNELS, NATIVE_EXTENSION, type OpenedFile } from "../../../shared/api.ts";
import { app } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useScript, useSession } from "../../core/hooks.ts";
import type { Decoration } from "../../core/editor-bridge.ts";
import { desktop } from "../../core/platform.ts";
import { ChangedScenes } from "./changes.tsx";
import { scriptFromFile } from "./load.ts";
import { against, compareWith, highlighted, lastResult, setHighlightedIn, type Result } from "./state.ts";

const FILTERS = [
  { name: "Screenplays", extensions: [NATIVE_EXTENSION, "fdx", "fountain", "spmd", "txt"] },
  { name: "All files", extensions: ["*"] },
];

export function decorationsFor(comparison: Comparison): Decoration[] {
  const out: Decoration[] = [];
  for (const change of comparison.changes) {
    const paragraphId = change.revisedId;
    if (!paragraphId) continue;
    if (change.kind === "added") out.push({ paragraphId, className: "compare-added", title: "Added" });
    else if (change.kind === "moved") out.push({ paragraphId, className: "compare-moved", title: "Moved" });
    else {
      const ranges = change.words ? insertedRanges(change.words) : [];
      if (ranges.length) for (const [from, to] of ranges) out.push({ paragraphId, from, to, className: "compare-changed", title: "Changed" });
      else out.push({ paragraphId, className: "compare-changed", title: "Changed" });
    }
  }
  return out;
}

function setHighlights(on: boolean, comparison?: Comparison): void {
  app.editor?.setDecorations("compare", on && comparison ? decorationsFor(comparison) : []);
  setHighlightedIn(on ? app.editor : null);
  app.refreshMenu();
  app.emit();
}

function Summary({ comparison }: { comparison: Comparison }) {
  const { scenes, paragraphs, wordsAdded, wordsDeleted } = comparison.counts;
  return (
    <dl className="compare-summary">
      <div><dt>Scenes</dt><dd>{scenes.added} added, {scenes.omitted} omitted, {scenes.changed} changed, {scenes.moved} moved</dd></div>
      <div><dt>Paragraphs</dt><dd>{paragraphs.added} added, {paragraphs.deleted} deleted, {paragraphs.changed} changed, {paragraphs.moved} moved</dd></div>
      <div><dt>Words</dt><dd>+{wordsAdded.toLocaleString()} −{wordsDeleted.toLocaleString()}</dd></div>
    </dl>
  );
}

export function CompareModal() {
  const session = useSession();
  // Re-render shortly after the script changes; the comparison below is then made against the script as it is now.
  useScript(300);
  const [found, setResult] = useState<Result | null>(() => lastResult(session));
  // A result belongs to the document it was made for; if the window opens another file, start over. Edits made
  // while the dialog is open (typing elsewhere, a co-writer) make it compare again, so the list and the
  // highlights never use offsets from an older version of the script.
  const current = found && found.sessionId === session.id ? found : null;
  const result = current ? against(current, session.script()) : null;
  useEffect(() => {
    if (result && result !== found) setResult(result);
  }, [result, found]);
  const [mode, setMode] = useState<"inline" | "side">(result?.layout ?? "inline");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const choose = async () => {
    setBusy(true);
    setError("");
    try {
      const [file] = await desktop.invoke<OpenedFile[]>(CHANNELS.openDialog, { title: "Compare with an Earlier Draft", filters: FILTERS });
      if (!file) return;
      const next = compareWith(session, file.name, scriptFromFile(file), mode);
      setResult(next);
      if (highlighted()) setHighlights(true, next.comparison);
    } catch (reason) {
      setError(`Couldn't read that file: ${errorMessage(reason)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={result ? "compare-view" : "compare-view compare-start"}>
      <div className="compare-bar">
        <button className={`button ${result ? "" : "primary"}`} disabled={busy} onClick={() => void choose()}>{result ? "Choose another draft…" : "Choose earlier draft…"}</button>
        {result ? <span className="compare-files">{result.fileName} (earlier) against {session.name} (this script)</span> : <span className="compare-files">Pick a .screenplay, .fdx or .fountain file.</span>}
        <span className="spacer" />
        {result ? (
          <>
            <div className="segmented" role="group" aria-label="Layout">
              <button className={mode === "inline" ? "on" : ""} aria-pressed={mode === "inline"} onClick={() => setMode("inline")}>Inline</button>
              <button className={mode === "side" ? "on" : ""} aria-pressed={mode === "side"} onClick={() => setMode("side")}>Side by side</button>
            </div>
            <button className="button" disabled={!app.editor} title={app.editor ? "" : "Open the Write view first"}
              onClick={() => (setHighlights(true, against(result, session.script()).comparison), app.closeModal())}>Highlight in script</button>
          </>
        ) : null}
      </div>
      {error ? <div className="empty-note" role="alert" style={{ color: "var(--error)" }}>{error}</div> : null}
      {result ? (
        <>
          {result.comparison.identical ? <div className="empty-note">The two drafts are identical.</div> : (
            <>
              <ChangedScenes key={result.id} comparison={result.comparison} mode={mode} summary={<Summary comparison={result.comparison} />} />
              <div className="compare-more">Deleted text is shown here but not in the script. Unchanged scenes are not listed.</div>
            </>
          )}
        </>
      ) : null}
    </div>
  );
}

export default CompareModal;
