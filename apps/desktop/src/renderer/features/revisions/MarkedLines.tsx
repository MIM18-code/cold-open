import type { Paragraph } from "@screenplay/engine";
import { useLayoutEffect, useRef } from "react";
import { ScriptExcerpt } from "../../shell/ScriptExcerpt.tsx";
import "./marked-lines.css";

/** Script text in a box that scrolls, with the lines that differ from another version marked and the first of them in view. */
export function MarkedLines({ name, lines, different }: { name: string; lines: readonly Paragraph[]; different: ReadonlySet<string> }) {
  const box = useRef<HTMLDivElement>(null), first = lines.find((line) => different.has(line.id))?.id;
  useLayoutEffect(() => {
    const el = box.current!, line = el.querySelector<HTMLElement>(".differs");
    // Only the box scrolls, never the dialog around it. A line of the text above stays in view.
    if (line) el.scrollTop += line.getBoundingClientRect().top - el.getBoundingClientRect().top - el.clientHeight / 4;
  }, [first]);
  return <div ref={box} className="marked-lines" role="region" aria-label={name} tabIndex={0}>
    {lines.map((line) => <div key={line.id} className={different.has(line.id) ? "differs" : undefined} title={different.has(line.id) ? "Different" : undefined}>
      <ScriptExcerpt labels paragraphs={[line]} />
    </div>)}
  </div>;
}
