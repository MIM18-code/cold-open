// A few paragraphs of a script inside a dialog, set the way the page sets them.
import type { Paragraph, Run } from "@screenplay/engine";
import type { ReactNode } from "react";

import { ELEMENT_LABELS } from "../features/editor/rules.ts";
import "./script-excerpt.css";

export function RunText({ run }: { run: Run }) {
  let node: ReactNode = run.text;
  if (run.allCaps) node = <span className="run-allcaps">{node}</span>;
  if (run.strikeout) node = <s>{node}</s>;
  if (run.underline) node = <u>{node}</u>;
  if (run.italic) node = <em>{node}</em>;
  if (run.bold) node = <strong>{node}</strong>;
  if (run.note) node = <span className="run-note">{node}</span>;
  return <>{node}</>;
}

export function ScriptExcerpt({ paragraphs, labels = false }: { paragraphs: readonly Paragraph[]; labels?: boolean }) {
  return <div className={labels ? "script-excerpt labeled" : "script-excerpt"}>
    {paragraphs.map((p, i) => <div key={i} data-element={p.type}>{labels ? <small>{ELEMENT_LABELS[p.type]}</small> : null}<p>{p.runs.map((run, j) => <RunText key={j} run={run} />)}</p></div>)}
  </div>;
}
