// The changed scenes of a comparison, each with its changed lines. Compare Drafts and Draft History both show it.
import type { Comparison, ParagraphChange, SceneChange, WordDiffPart } from "@screenplay/engine";
import { useState, type KeyboardEvent, type ReactNode } from "react";

import { app } from "../../core/app.ts";
import { revealScene } from "../../core/reveal-scene.ts";
import "./compare.css";

const TYPE_LABEL: Record<string, string> = {
  sceneHeading: "Scene Heading", action: "Action", character: "Character", parenthetical: "Parenthetical", dialogue: "Dialogue", transition: "Transition",
  shot: "Shot", general: "General", lyrics: "Lyrics", castList: "Cast list", newAct: "New act", endOfAct: "End of act",
};

function sceneTitle(scene: SceneChange): string {
  const heading = scene.status === "omitted" ? scene.baseHeading : scene.revisedHeading;
  const number = scene.status === "omitted" ? scene.baseNumber : scene.revisedNumber;
  if (heading === undefined) return "Before the first scene";
  return [number, heading || "(empty heading)"].filter(Boolean).join("  ");
}

function Words({ parts, side }: { parts: WordDiffPart[]; side: "base" | "revised" | "both" }) {
  return (
    <>
      {parts.map((part, i) => {
        if (part.op === "equal") return <span key={i}>{part.text}</span>;
        if (part.op === "insert" && side !== "base") return <ins key={i}>{part.text}</ins>;
        if (part.op === "delete" && side !== "revised") return <del key={i}>{part.text}</del>;
        return null;
      })}
    </>
  );
}

function tagFor(change: ParagraphChange): ReactNode {
  const tags: string[] = [];
  if (change.kind === "moved") tags.push("moved");
  if (change.baseType) tags.push(`${TYPE_LABEL[change.baseType] ?? change.baseType} to ${TYPE_LABEL[change.type] ?? change.type}`);
  return tags.length ? <span className="compare-tag">{tags.join(", ")}</span> : null;
}

function inlineBody(change: ParagraphChange): ReactNode {
  if (change.kind === "added") return <ins>{change.revisedText}</ins>;
  if (change.kind === "deleted") return <del>{change.baseText}</del>;
  return change.words ? <Words parts={change.words} side="both" /> : change.revisedText;
}

function ChangeRow({ change, mode, live }: { change: ParagraphChange; mode: "inline" | "side"; live: boolean }) {
  const reveal = live && change.revisedId
    ? () => {
        const id = change.revisedId!;
        app.closeModal();
        revealScene(id);
      }
    : undefined;
  const props = { className: `compare-row ${mode === "side" ? "side" : ""} ${reveal ? "click" : ""}`,
    onClick: reveal, "data-kind": change.kind,
    ...(reveal ? { role: "button" as const, tabIndex: 0, title: "Go to this line in the script",
      onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
        if (event.key === "Enter" || event.key === " ") { event.preventDefault(); reveal(); }
      } } : {}),
  };
  const label = <div className="compare-type">{TYPE_LABEL[change.type] ?? change.type}</div>;
  if (mode === "inline") {
    return <div {...props}>{label}<div className="compare-text">{inlineBody(change)}{tagFor(change)}</div></div>;
  }
  const left = change.kind === "added" ? null : change.words ? <Words parts={change.words} side="base" /> : change.kind === "deleted" ? <del>{change.baseText}</del> : change.baseText;
  const right = change.kind === "deleted" ? null : change.words ? <Words parts={change.words} side="revised" /> : change.kind === "added" ? <ins>{change.revisedText}</ins> : change.revisedText;
  return (
    <div {...props}>
      {label}
      <div className={`compare-text ${left === null ? "blank" : ""}`}>{left ?? "Not in the earlier draft"}</div>
      <div className={`compare-text ${right === null ? "blank" : ""}`}>{right ?? (live ? "Not in this draft" : "Not in the later draft")}{tagFor(change)}</div>
    </div>
  );
}

/** "3 scenes changed, 1 added": only the kinds there are. */
export function sceneCounts({ counts: { scenes } }: Comparison): string {
  const parts = ([["changed", scenes.changed], ["added", scenes.added], ["omitted", scenes.omitted], ["moved", scenes.moved]] as const).filter(([, n]) => n);
  return parts.map(([word, n], i) => i ? `${n} ${word}` : `${n} ${n === 1 ? "scene" : "scenes"} ${word}`).join(", ");
}

const STATUS_LABEL: Record<string, string> = { added: "Added", omitted: "Omitted", changed: "Changed", moved: "Moved" };

/** Mount it with a key per comparison: which scenes start open is decided once. */
export function ChangedScenes({ comparison, mode = "inline", summary, live = true }: {
  comparison: Comparison;
  mode?: "inline" | "side";
  /** Shown above the list, beside Expand all and Collapse all. */
  summary?: ReactNode;
  /** Only the open script can reveal a paragraph in the editor. */
  live?: boolean;
}) {
  const [open, setOpen] = useState<Set<number>>(() => defaultOpen(comparison));
  const toggle = (index: number) => setOpen((current) => {
    const next = new Set(current);
    if (!next.delete(index)) next.add(index);
    return next;
  });
  const shown = comparison.scenes.map((scene, index) => ({ scene, index })).filter(({ scene }) => scene.status !== "unchanged");
  return (
    <>
      {summary ? (
        <div className="compare-bar">
          {summary}
          <span className="spacer" />
          <span className="compare-bulk">
            <button className="button" onClick={() => setOpen(new Set(shown.map(({ index }) => index)))}>Expand all</button>
            <button className="button" onClick={() => setOpen(new Set())}>Collapse all</button>
          </span>
        </div>
      ) : null}
      <div className="compare-list">
        {shown.map(({ scene, index }) => (
          <section key={index}>
            <button className="compare-scene-head" aria-expanded={open.has(index)} onClick={() => toggle(index)}>
              <svg className="compare-twist" width="8" height="8" viewBox="0 0 8 8" aria-hidden="true"><path d="M2 1l3.5 3L2 7" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
              <span className="compare-scene-title">{sceneTitle(scene)}</span>
              <span className={`compare-status ${scene.status}`}>{STATUS_LABEL[scene.status]}{scene.moved && scene.status === "changed" ? ", moved" : ""}</span>
              <span className="count">{scene.changes.length} change{scene.changes.length === 1 ? "" : "s"}</span>
            </button>
            {open.has(index) ? scene.changes.map((change, i) => <ChangeRow key={i} change={change} mode={mode} live={live} />) : null}
          </section>
        ))}
      </div>
    </>
  );
}

/** Open every changed scene unless there are too many changes to draw at once. */
function defaultOpen(comparison: Comparison | undefined): Set<number> {
  if (!comparison || comparison.changes.length > 250) return new Set();
  return new Set(comparison.scenes.map((scene, index) => (scene.changes.length ? index : -1)).filter((index) => index >= 0));
}
