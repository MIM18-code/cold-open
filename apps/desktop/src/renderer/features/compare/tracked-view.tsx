import { useMemo, useState } from "react";
import { app } from "../../core/app.ts";
import { useSession } from "../../core/hooks.ts";
import { revealScene } from "../../core/reveal-scene.ts";
import { selectForReview } from "../track-changes/index.tsx";
import { wording } from "../track-changes/marks.ts";
import type { Result } from "./state.ts";
import { compareProposals, filterEdits, moveDescription, proposals, type ComparedEdit, type EditFilter } from "./tracked.ts";

const DATE = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const CLEAR: EditFilter = { author: undefined, from: "", through: "", includeShared: false };
const PAGE_SIZE = 100;

const writer = (name: string) => name.trim() || "Name not recorded";

function EditRow({ edit, result }: { edit: ComparedEdit; result: Result }) {
  const { inDraft, author, time, removed, added, move, scene, at } = edit;
  const label = inDraft === "both" ? "Both drafts" : inDraft === "earlier" ? "Earlier draft" : result.later ? "Later draft" : "Current script";
  const go = !result.later && inDraft !== "earlier" && at ? () => {
    // A co-writer may have moved the line before the delayed comparison refreshed.
    if (app.session.id !== result.sessionId || app.session.script() !== result.revised) {
      app.toast("The script changed. Wait for the comparison to refresh and try again.");
      return;
    }
    app.closeModal();
    selectForReview(edit.id);
    revealScene(at.paragraphId, at.offset);
  } : undefined;
  return <li className="compare-edit">
    <header>
      <strong>{move?.proposedBy === "ai-apps" && "Approved by "}<bdi>{writer(author)}</bdi></strong>
      {move?.proposedBy === "ai-apps" && <span>Suggested via AI Apps</span>}
      {edit.day ? <time dateTime={new Date(time).toISOString()}>{DATE.format(time)}</time> : "Date not recorded"}
      <span>{label}</span>
      {go && <button className="button" onClick={go}>Go to edit</button>}
    </header>
    {scene && !move && <div className="compare-edit-scene">{scene}</div>}
    <div className="compare-text">
      {move && <>Moved {move.headings.join(", ")}<div className="compare-edit-scene">{moveDescription(move)}</div></>}
      {removed && <del>{wording(removed)}</del>}
      {added && <ins>{wording(added)}</ins>}
    </div>
  </li>;
}

export function TrackedEdits({ result, active }: { result: Result; active: boolean }) {
  const session = useSession();
  const rows = useMemo(() => {
    if (!active) return [];
    const pending = result.later ? result.later.pending ?? [] : proposals(session.doc);
    return compareProposals(result.earlier.pending ?? [], pending);
  }, [active, result, session]);
  const [filter, setFilter] = useState<EditFilter>(CLEAR);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const update = (value: Partial<EditFilter>) => { setFilter({ ...filter, ...value }); setLimit(PAGE_SIZE); };
  if (!active) return null;
  if (!rows.length) return <div className="empty-note" role="status">
    No pending tracked edits. Inline and Side by side show text changes without assigning them to a writer.
  </div>;
  const shared = rows.filter(row => row.inDraft === "both").length;
  const authors = new Set(rows.map(row => row.author));
  // An accept on another Mac mustn't silently widen an active writer filter.
  if (filter.author !== undefined) authors.add(filter.author);
  const names = [...authors].sort((a, b) => writer(a).localeCompare(writer(b)));
  const invalid = filter.from && filter.through && filter.through < filter.from;
  const shown = filterEdits(rows, filter);
  return <>
    <div className="compare-edit-note">
      {result.earlier.pending
        ? "Each edit shows which draft had it pending. Dates come from Track Changes, even if the draft was saved later."
        : "The earlier file has no Track Changes data. These edits are pending in the current script and may predate that file."}
    </div>
    <div className="compare-edit-filter" role="group" aria-label="Filter tracked edits">
      <label>Writer<select value={filter.author === undefined ? "" : names.indexOf(filter.author)} onChange={e =>
        update({ author: e.target.value === "" ? undefined : names[Number(e.target.value)] })}>
        <option value="">All writers</option>
        {names.map((name, i) => <option key={name} value={i}>{writer(name)}</option>)}
      </select></label>
      <label>From<input type="date" value={filter.from} onChange={e => update({ from: e.target.value })} /></label>
      <label>Through<input type="date" value={filter.through} onChange={e => update({ through: e.target.value })} /></label>
      <button className="button" onClick={() => update(CLEAR)}>Clear filters</button>
    </div>
    <div className="compare-bar">
      {shared > 0 && <label className="compare-shared"><input type="checkbox" checked={filter.includeShared}
        onChange={e => update({ includeShared: e.target.checked })} />Include edits in both drafts ({shared})</label>}
      <span className="spacer" />
      <span role="status">{invalid ? "The end date must be on or after the start date." :
        shown.length ? `${shown.length} tracked ${shown.length === 1 ? "edit" : "edits"}` : "No matching edits"}</span>
    </div>
    {shown.length > 0 && <ol className="compare-list compare-edits" aria-label="Tracked edits">
      {shown.slice(0, limit).map(edit => <EditRow key={edit.inDraft + edit.id} edit={edit} result={result} />)}
      {shown.length > limit && <li><button className="button" onClick={() => setLimit(limit + PAGE_SIZE)}>
        Show {Math.min(PAGE_SIZE, shown.length - limit)} more</button></li>}
    </ol>}
  </>;
}
