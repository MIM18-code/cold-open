import { formatEighths } from "@screenplay/engine";
import { useMemo } from "react";
import { errorMessage } from "../../core/errors.ts";
import { useKept, type Structure } from "../navigator/structure-data.ts";
import { destinations, planningOutline, previewSceneMove, targetEighths, type Placement } from "./plan.ts";
import { useScenePlan, type Lengths } from "./preview.ts";

const rootEnd: Placement = { sectionId: null, beforeSceneId: null };

function ActTargets({ current, after }: { current: Lengths; after?: Lengths }) {
  const [targets, setTargets] = useKept<ReadonlyMap<string | null, string>>("outline.targets", new Map());
  return <div className="outline-acts" role="group" aria-label="Section page targets" tabIndex={0}>
    {current.map(({ sectionId, title, eighths }) => {
      const next = after && (after.find(row => row.sectionId === sectionId)?.eighths ?? 0);
      const value = targets.get(sectionId) ?? "";
      if (sectionId === null && current.length > 1 && !eighths && !next && !value) return null;
      const target = targetEighths(value);
      const invalid = !!value && target === undefined;
      const difference = (next ?? eighths) - (target ?? 0);
      function setTarget(text: string) {
        const updated = new Map(targets);
        if (text) updated.set(sectionId, text);
        else updated.delete(sectionId);
        setTargets(updated);
      }
      return <div key={sectionId === null ? "top" : "section-" + sectionId} className="outline-act">
        <div className="outline-act-name" title={title}>{title}</div>
        <div className="outline-pages">
          <span className="visually-hidden">Current </span>{formatEighths(eighths)}
          {next !== undefined && <><span aria-hidden="true"> → </span><span className="visually-hidden">After move </span>
            <strong>{formatEighths(next)}</strong></>} pp.
        </div>
        <label>Target <input aria-label={`Page target for ${title}`} placeholder="—"
          title="Enter pages, such as 24 3/8. Up and Down adjust by 1/8 page."
          aria-invalid={invalid || undefined} value={value} onChange={event => setTarget(event.target.value)}
          onKeyDown={event => {
            if (invalid || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
            if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
            event.preventDefault();
            const adjusted = Math.max(0, (target ?? 0) + (event.key === "ArrowUp" ? 1 : -1));
            if (Number.isSafeInteger(adjusted)) setTarget(formatEighths(adjusted));
          }} /></label>
        {value && <span className={invalid || difference > 0 ? "over" : ""}>{invalid ? "Try 24 3/8" : difference === 0 ? "On target"
          : `${formatEighths(Math.abs(difference))} ${difference > 0 ? "over" : "under"}`}</span>}
      </div>;
    })}
  </div>;
}

export function Planner({ structure, selected, visible, clear, onMoved }: {
  structure: Structure; selected: ReadonlySet<string>; visible: readonly string[];
  clear(): void; onMoved(id: string): void;
}) {
  const { script, scenes } = structure;
  const [choice, setChoice] = useKept<Placement | null>("outline.destination", null);
  const options = useMemo(() => destinations(planningOutline(script)), [script]);
  const where = choice ?? (options.length === 1 ? rootEnd : null);
  const index = options.findIndex(option => option.sectionId === where?.sectionId);
  const destination = options[index];
  const anchor = where?.beforeSceneId;
  const invalidAnchor = anchor != null && (!destination?.sceneIds.includes(anchor) || selected.has(anchor));
  const { move, reason } = useMemo(() => {
    if (!selected.size || !where) return {};
    try { return { move: previewSceneMove(script, [...selected], where) }; }
    catch (e) { return { reason: errorMessage(e) }; }
  }, [script, selected, where]);
  const { current, after, error, block, apply } = useScenePlan(script, move);
  const hidden = selected.size - visible.filter(id => selected.has(id)).length;
  const status = block || reason || error || (!selected.size ? "Select scenes below. Shift-click to select a range."
    : !destination ? "Choose a destination." : move?.script === script ? "These scenes are already there."
    : !current || !after ? "Checking page counts…" : "Current → after move, in pages.");

  return <section className="outline-planner" aria-label="Plan scene moves">
    <div className="outline-move">
      <span>{selected.size} selected{hidden > 0 && ` (${hidden} hidden)`}</span>
      <button className="button" disabled={!selected.size} onClick={clear}>Clear selection</button>
      <select aria-label="Destination section" value={index} onChange={event => {
        const option = options[Number(event.target.value)];
        if (option) setChoice({ sectionId: option.sectionId, beforeSceneId: null });
      }}>
        <option disabled value={-1}>Choose a section…</option>
        {options.map((option, i) => <option key={i} value={i}>{option.title}</option>)}
      </select>
      <select aria-label="Position in section" value={anchor ?? ""} disabled={!destination} onChange={event => {
        if (destination) setChoice({ sectionId: destination.sectionId, beforeSceneId: event.target.value || null });
      }}>
        {invalidAnchor && <option disabled value={anchor!}>Choose another position…</option>}
        <option value="">{destination?.endsIn ? `End of section (in ${destination.endsIn})`
          : options.length === 1 ? "End of script" : destination?.sectionId === null ? "Just before first section" : "End of section"}</option>
        {destination?.sceneIds.map(id => {
          const scene = scenes.get(id);
          return scene && !selected.has(id) && <option key={id} value={id}>Before {scene.number ?? scene.index + 1} · {scene.heading || "Untitled scene"}</option>;
        })}
      </select>
      <button className="button primary" disabled={!!block || !move || !current || !after} onClick={() => { if (move && apply()) onMoved(move.sceneIds[0]!); }}>Move scenes</button>
    </div>
    {current && <ActTargets current={current} after={after} />}
    <div className="outline-plan-note">
      <span role="status">{status}</span>
      <span>Targets stay in this window until you close the script.</span>
    </div>
  </section>;
}
