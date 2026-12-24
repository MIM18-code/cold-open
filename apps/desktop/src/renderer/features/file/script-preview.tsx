import type { Script } from "@screenplay/engine";
import { ELEMENT_LABELS } from "../editor/rules.ts";
import { RunText } from "../../shell/ScriptExcerpt.tsx";
import "./pdf-import.css";

export function ScriptPreview({ script }: { script: Script }) {
  return <div className="pdf-import-preview" role="region" aria-label="Screenplay preview" tabIndex={0}>
    {script.titlePage.map((field, i) => <div key={i}><span>{field.key}</span><b>{field.values.join("\n")}</b></div>)}
    {script.paragraphs.slice(0, 150).map(p => <div key={p.id}>
      <span>{ELEMENT_LABELS[p.type]} {p.sceneNumber}</span>
      <div>{p.runs.map((r, i) => r.note ? <mark key={i}>[{r.text}]</mark> : <RunText key={i} run={r} />)}</div>
    </div>)}
  </div>;
}
