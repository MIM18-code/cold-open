// Index cards: one card per scene in a grid, with the synopsis editable on the card, a color stripe, and drag and
// drop to reorder. Acts and sequences (sections) show as full-width dividers. A card without a synopsis shows the
// scene's opening words in grey; with an AI provider set up, a card can ask for a short summary as its synopsis.
import { formatEighths, type OutlineSection, type SceneSummary } from "@screenplay/engine";
import { useEffect, useMemo, useRef, useState } from "react";

import { CHANNELS } from "../../../shared/api.ts";
import { AI_CHANNELS, AI_SETTINGS } from "../../../shared/channels/ai.ts";
import type { Feature } from "../../core/app.ts";
import { useSessionState, useSetting } from "../../core/hooks.ts";
import { desktop } from "../../core/platform.ts";
import { destinationName } from "../assistant/provider.ts";
import { reorderClass, useReorderItem, useReorderMonitor } from "../navigator/reorder.ts";
import { ColorButton, EditableText, PlanHeader, PlanningNotice, ReadOnlyNotice, SynopsisField } from "../navigator/shared.tsx";
import {
  editSceneColor, editSectionTitle, editSynopsis, flattenOutline, moveByDrop, moveSceneByKey, revealScene, useCaretPlace, useCaretScene, useStructure,
} from "../navigator/structure-data.ts";
import { cardTexts, type CardText } from "./preview.ts";
import { summaries, useSummaries } from "./summaries.ts";
import "./cards.css";

const SIZES = [
  { id: "small", label: "Small" },
  { id: "medium", label: "Medium" },
  { id: "large", label: "Large" },
] as const;
type CardSize = (typeof SIZES)[number]["id"];

/** "Rewrite summary" sits behind a menu, so a synopsis is replaced only when the writer asks for it. */
function SummaryMenu({ scene, label }: { scene: SceneSummary; label: string }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (event: MouseEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => event.key === "Escape" && setOpen(false);
    window.addEventListener("mousedown", away, true);
    window.addEventListener("keydown", escape, true);
    return () => {
      window.removeEventListener("mousedown", away, true);
      window.removeEventListener("keydown", escape, true);
    };
  }, [open]);
  return (
    <span className="cards-ai-menu" ref={root}>
      <button className="cards-ai cards-ai-more" aria-label={`Summary options for ${label}`} aria-haspopup="true" aria-expanded={open}
        title="Summary options" onClick={() => setOpen(!open)}>⋯</button>
      {open ? (
        <span className="cards-ai-popup" role="menu">
          <button role="menuitem" onClick={() => (setOpen(false), void summaries.summarize(scene.sceneId, true))}>Rewrite synopsis</button>
          <span className="cards-ai-note">Replaces this synopsis. Undo brings it back.</span>
        </span>
      ) : null}
    </span>
  );
}

/** The card's AI control: Summarize while it has no synopsis, a menu with Rewrite once it has one. */
function SummaryControl({ scene, text, provider, busy, running }: {
  scene: SceneSummary; text: CardText | undefined; provider: string | null; busy: boolean; running: boolean;
}) {
  const label = `scene ${scene.number ?? scene.index + 1}`;
  // Shown whatever the provider's state, so a request started before it changed can still be cancelled.
  if (busy) {
    return (
      <span className="cards-ai cards-ai-busy" role="status" title={running ? undefined : "Queued for summary."}>
        {running ? "Summarizing…" : "Waiting…"}
        <button className="cards-ai-cancel" aria-label={`Cancel summary of ${label}`} onClick={() => summaries.cancel(scene.sceneId)}>Cancel</button>
      </span>
    );
  }
  if (!provider || !text?.summarizable) return null;
  if (scene.synopsis) return <SummaryMenu scene={scene} label={label} />;
  return (
    <button className="cards-ai" aria-label={`Summarize ${label}`} title={`Write a one- or two-sentence synopsis with ${provider}`}
      onClick={() => void summaries.summarize(scene.sceneId)}>Summarize</button>
  );
}

function Card({ scene, active, locked, text, ai, busy, running }: {
  scene: SceneSummary; active: boolean; locked: boolean; text: CardText | undefined; ai: string | null; busy: boolean; running: boolean;
}) {
  const { ref, edge, dragging } = useReorderItem<HTMLElement>("cards", { kind: "scene", id: scene.sceneId }, { axis: "x", drag: !locked });
  return (
    <article ref={ref} className={`cards-card ${active ? "on" : ""} ${reorderClass({ edge, dragging }, "x")}`} data-scene-id={scene.sceneId}
      aria-label={scene.heading || "Untitled scene"} aria-current={active || undefined} tabIndex={0} aria-keyshortcuts={locked ? undefined : "Alt+ArrowLeft Alt+ArrowRight"}
      onKeyDown={(event) => { if (event.key === "Enter" && event.target === event.currentTarget) { event.preventDefault(); revealScene(scene.headingId); } }}
      onDoubleClick={(event) => {
        if (!(event.target as HTMLElement).closest("textarea, input, button")) revealScene(scene.headingId);
      }}>
      <div className="cards-stripe" style={scene.color ? { background: scene.color } : undefined} />
      <header className="cards-head">
        <span className="structure-number">{scene.number ?? scene.index + 1}</span>
        <h3 title={scene.heading}>{scene.heading || "Untitled scene"}</h3>
        <ColorButton color={scene.color} label={`Color of scene ${scene.number ?? scene.index + 1}`}
          onChange={(color) => editSceneColor(scene.sceneId, color)} />
      </header>
      <div className={`cards-body ${busy ? "busy" : ""}`}>
        <SynopsisField className="cards-synopsis" value={scene.synopsis} label={`Synopsis of scene ${scene.number ?? scene.index + 1}`}
          onCommit={(change) => editSynopsis({ kind: "scene", id: scene.sceneId }, change)} />
        {/* Drawn over the empty field and hidden once the writer types, so a click still lands in the synopsis. */}
        {!scene.synopsis && text?.preview ? <p className="cards-preview">{text.preview}</p> : null}
        {busy || (ai && !locked) ? <SummaryControl scene={scene} text={text} provider={ai} busy={busy} running={running} /> : null}
      </div>
      <footer className="cards-foot">
        <span className="cards-characters" title={[scene.characters.join(", "), scene.silent.length ? `No lines: ${scene.silent.join(", ")}` : ""].filter(Boolean).join("\n")}>
          {[...scene.characters, ...scene.silent].slice(0, 3).join(", ")}
        </span>
        <span className="structure-length">{scene.eighths ? formatEighths(scene.eighths) : ""}{scene.page ? ` · p. ${scene.page}` : ""}</span>
      </footer>
    </article>
  );
}

function Divider({ section }: { section: OutlineSection }) {
  const { ref, edge } = useReorderItem<HTMLDivElement>("cards", { kind: "section", id: section.id }, { drag: false, axis: "y" });
  return (
    <div ref={ref} className={`cards-divider cards-divider-${Math.min(section.depth, 3)} ${reorderClass({ edge, dragging: false })}`}>
      <EditableText className="cards-divider-title" value={section.title} label="Section title" placeholder="Section title"
        onCommit={(change) => editSectionTitle(section.id, change)} />
    </div>
  );
}

function Cards() {
  const structure = useStructure(150);
  const [size, setSize] = useSetting<CardSize>("cards.size", "medium");
  const caret = useCaretScene(structure);
  const scroller = useRef<HTMLDivElement>(null);
  useCaretPlace("cards", scroller, caret, 1);
  const { readOnly } = useSessionState();
  useReorderMonitor("cards", moveByDrop);
  const items = useMemo(() => flattenOutline(structure.outline), [structure]);
  const texts = useMemo(() => cardTexts(structure.script), [structure]);
  const count = structure.summaries.length;
  const ai = useSummaries();
  const [chosenProvider] = useSetting<string>(AI_SETTINGS.provider, "");
  const [ollamaEndpoint] = useSetting<string>(AI_SETTINGS.ollamaEndpoint, "");
  const [ollamaModel] = useSetting<string>(AI_SETTINGS.model("ollama"), "");
  useEffect(() => summaries.refresh(), [chosenProvider, ollamaEndpoint, ollamaModel]);
  useEffect(() => desktop.on(AI_CHANNELS.statusChanged, summaries.refresh), []);
  const aiName = ai.provider ? destinationName(ai.provider, ollamaEndpoint) : null;
  const missing = structure.summaries.filter((s) => !s.synopsis && texts.get(s.sceneId)?.summarizable).length;
  return (
    <div className="cards" data-size={size}>
      <PlanHeader count={`${count} ${count === 1 ? "card" : "cards"}`}>
        {ai.batch ? (
          <span className="cards-batch" role="status">
            Summarized {ai.batch.done} of {ai.batch.total}
            <button className="button" onClick={() => summaries.cancel()}>Cancel</button>
          </span>
        ) : aiName && !readOnly ? (
          <button className="button cards-summarize-all" disabled={!missing} onClick={() => void summaries.summarizeAll()}
            title={missing ? `Write a short synopsis with ${aiName} for each card without one. Cards that have a synopsis keep it.`
              : "Every card with scene text has a synopsis."}>
            Summarize all cards
          </button>
        ) : null}
        <div className="segmented" role="group" aria-label="Card size">
          {SIZES.map((s) => (
            <button key={s.id} className={s.id === size ? "on" : ""} aria-pressed={s.id === size} onClick={() => setSize(s.id)}>{s.label}</button>
          ))}
        </div>
      </PlanHeader>
      <ReadOnlyNotice />
      <PlanningNotice />
      <div ref={scroller} className="cards-scroll" onKeyDown={(event) => moveSceneByKey(event, readOnly)}>
        {count || items.length ? (
          <div className="cards-grid">
            {items.map((item) => {
              if (item.kind === "section") return <Divider key={item.section.id} section={item.section} />;
              const scene = structure.scenes.get(item.sceneId);
              return scene ? <Card key={scene.sceneId} scene={scene} active={scene.sceneId === caret} locked={readOnly}
                text={texts.get(scene.sceneId)} ai={aiName} busy={ai.busy.has(scene.sceneId)} running={ai.running.has(scene.sceneId)} /> : null;
            })}
          </div>
        ) : (
          <div className="empty-note">No scenes yet. Each scene heading in the script becomes a card.</div>
        )}
      </div>
    </div>
  );
}

const feature: Feature = {
  id: "cards",
  views: [{ id: "cards", title: "Cards", order: 1, component: Cards }],
  activate: (app) => {
    // Summaries belong to the document they were asked for.
    app.onSession(summaries.cancelAll);
    // Closing stops them too. A summary written while the window closes is an edit the close would have to keep the
    // window open for, so the window would stay open after the writer closed it.
    desktop.on(CHANNELS.closeRequested, summaries.cancelAll);
  },
};

export default feature;
