// The character presence chart under the scene lane: a row per character with a mark for each scene they are in,
// at the scene's place and width on the page timeline. A tall mark means they speak there; a thin one means they are
// only named in its action. White space in a row is time away.
import { presenceExtent, type CharacterPresence, type PresenceExtent, type StoryMap, type StoryMapScene } from "@screenplay/engine";
import { memo, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type SyntheticEvent } from "react";

import { revealScene, useKept } from "../navigator/structure-data.ts";

/** Height of one character row, as in story-map.css. */
export const PRESENCE_ROW = 22;

export interface PresenceMark {
  scene: StoryMapScene;
  /** The scene's number as the map shows it. */
  number: string;
  speeches: number;
}
export interface PresenceRow {
  name: string;
  marks: PresenceMark[];
  extent: PresenceExtent;
}

/** The chart's rows: each character's scenes placed on the map. */
export function presenceRows(cast: readonly CharacterPresence[], map: StoryMap): PresenceRow[] {
  const scenes = new Map(map.scenes.map((scene, index) => [scene.sceneId, { scene, number: scene.number ?? String(index + 1) }]));
  return cast.map((character) => ({
    name: character.name,
    marks: character.scenes.flatMap(({ sceneId, speeches }) => {
      const at = scenes.get(sceneId);
      return at ? [{ ...at, speeches }] : [];
    }),
    extent: presenceExtent(character, map),
  })).filter((row) => row.marks.length);
}

const pages = (value: number) => (value < 0.5 ? "<1" : String(Math.round(value)));
const pageWords = (value: number) => `${pages(value)} ${pages(value) === "1" || value < 0.5 ? "page" : "pages"}`;
const speechWords = (speeches: number) => (speeches ? `${speeches} ${speeches === 1 ? "speech" : "speeches"}` : "no lines");

const Row = memo(function Row({ row, pixelsPerPage, tabScene }: { row: PresenceRow; pixelsPerPage: number; tabScene: string | null }) {
  const { gap } = row.extent;
  const from = row.marks.find((mark) => mark.scene.sceneId === row.extent.gapFrom), to = row.marks.find((mark) => mark.scene.sceneId === row.extent.gapTo);
  const longest = gap >= 0.5 && from && to ? `Longest gap between lines: ${pageWords(gap)}, scenes ${from.number} to ${to.number}` : "";
  return (
    <div className="presence-row" role="group" data-character={row.name}
      aria-label={[row.name, `in ${row.marks.length} ${row.marks.length === 1 ? "scene" : "scenes"}`, pageWords(row.extent.pages), longest].filter(Boolean).join(", ")}>
      <div className="story-map-gutter presence-label" aria-hidden="true" title={[row.name, longest].filter(Boolean).join("\n")}>
        <span className="presence-name">{row.name}</span>
        <span>{pages(row.extent.pages)}</span>
        <span>{gap >= 0.5 ? pages(gap) : ""}</span>
      </div>
      <div className="presence-track">
        {row.marks.map(({ scene, number, speeches }) => (
          <button key={scene.sceneId} type="button" className={`presence-mark ${speeches ? "speaks" : ""}`} data-scene-id={scene.sceneId}
            style={{ left: `${scene.start * pixelsPerPage}px`, width: `${Math.max(3, scene.length * pixelsPerPage)}px` }}
            tabIndex={tabScene === scene.sceneId ? 0 : -1}
            aria-label={`${row.name}, scene ${number}, ${scene.heading || "Untitled scene"}, ${speechWords(speeches)}`}
            onClick={() => revealScene(scene.headingId)} />
        ))}
      </div>
    </div>
  );
});

interface Tip {
  row: number;
  x: number;
  left: boolean;
  mark: PresenceMark;
  name: string;
}

export function PresenceChart({ cast, map, pixelsPerPage, playScene, limit, grid }: {
  cast: readonly CharacterPresence[];
  map: StoryMap;
  pixelsPerPage: number;
  playScene: StoryMapScene | undefined;
  /** How many characters fit in the view. The rest wait behind "Show all". */
  limit: number;
  grid: ReactNode;
}) {
  const rows = useMemo(() => presenceRows(cast, map), [cast, map]);
  const [all, setAll] = useKept("storyMap.allCast", false);
  const [tip, setTip] = useState<Tip | null>(null);
  // The chart is one Tab stop; arrow keys move between marks.
  const [current, setCurrent] = useState<{ name: string; sceneId: string } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  if (!rows.length) return null;
  const shown = all ? rows : rows.slice(0, limit);
  const known = current && shown.some((row) => row.name === current.name && row.marks.some((mark) => mark.scene.sceneId === current.sceneId));
  const stop = known ? current : { name: shown[0]!.name, sceneId: shown[0]!.marks[0]!.scene.sceneId };

  const find = (target: EventTarget): { row: number; mark: number; element: HTMLElement } | null => {
    const element = (target as HTMLElement).closest<HTMLElement>(".presence-mark");
    const name = element?.closest<HTMLElement>("[data-character]")?.dataset.character;
    const row = shown.findIndex((candidate) => candidate.name === name);
    const mark = shown[row]?.marks.findIndex((candidate) => candidate.scene.sceneId === element?.dataset.sceneId) ?? -1;
    return element && mark >= 0 ? { row, mark, element } : null;
  };
  const show = (event: SyntheticEvent<HTMLElement>) => {
    const at = find(event.target);
    if (!at) return setTip(null);
    const row = shown[at.row]!, mark = row.marks[at.mark]!;
    const view = at.element.closest(".story-map-scroll")?.getBoundingClientRect();
    setTip({ row: at.row, x: mark.scene.start * pixelsPerPage, left: !!view && at.element.getBoundingClientRect().left + 300 > view.right, mark, name: row.name });
    if (event.type === "focus") setCurrent({ name: row.name, sceneId: mark.scene.sceneId });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const at = find(event.target);
    if (!at || event.altKey || event.metaKey || event.ctrlKey) return;
    const { marks } = shown[at.row]!;
    let next: [number, number] | undefined;
    if (event.key === "ArrowLeft") next = [at.row, at.mark - 1];
    else if (event.key === "ArrowRight") next = [at.row, at.mark + 1];
    else if (event.key === "Home") next = [at.row, 0];
    else if (event.key === "End") next = [at.row, marks.length - 1];
    else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      const row = at.row + (event.key === "ArrowUp" ? -1 : 1), start = marks[at.mark]!.scene.start;
      const distance = (mark: PresenceMark) => Math.abs(mark.scene.start - start);
      const nearest = shown[row]?.marks.reduce((best, mark) => (distance(mark) < distance(best) ? mark : best));
      if (nearest) next = [row, shown[row]!.marks.indexOf(nearest)];
    } else return;
    event.preventDefault();
    event.stopPropagation();
    if (!next || !shown[next[0]]?.marks[next[1]]) return;
    root.current?.querySelectorAll("[data-character]")[next[0]]?.querySelectorAll<HTMLElement>(".presence-mark")[next[1]]?.focus();
  };

  return (
    <div className="presence" role="group" aria-label="Characters by scene" ref={root}>
      <div className="presence-row presence-head">
        <div className="story-map-gutter presence-label" aria-hidden="true">
          <span>Characters</span>
          <span title="Pages of the scenes they are in">Pages</span>
          <span title="Longest run of pages between scenes where they speak">Gap</span>
        </div>
        <div className="presence-key" aria-hidden="true">
          <span className="speaks" />Speaks<span />In the scene, no lines
        </div>
      </div>
      <div className="presence-rows" onPointerOver={show} onPointerLeave={() => setTip(null)} onFocus={show} onBlur={() => setTip(null)} onKeyDown={onKeyDown}>
        <div className="presence-behind" aria-hidden="true">
          {grid}
          {playScene ? <span className="presence-playhead" style={{ left: `${playScene.start * pixelsPerPage}px` }} /> : null}
        </div>
        {shown.map((row) => <Row key={row.name} row={row} pixelsPerPage={pixelsPerPage} tabScene={row.name === stop.name ? stop.sceneId : null} />)}
        {tip ? (
          <div className={`presence-tip ${tip.left ? "left" : ""}`} aria-hidden="true"
            style={{ top: `${tip.row * PRESENCE_ROW}px`, left: `calc(var(--gutter) + ${tip.x}px)` }}>
            <strong>{tip.mark.number}. {tip.mark.scene.heading || "Untitled scene"}</strong>
            <span>{tip.name}: {speechWords(tip.mark.speeches)}</span>
          </div>
        ) : null}
      </div>
      {rows.length > limit ? (
        <div className="presence-more">
          <button type="button" className="icon-button" aria-expanded={all} onClick={() => setAll(!all)}>
            {all ? "Show fewer" : `Show all ${rows.length} characters`}
          </button>
        </div>
      ) : null}
    </div>
  );
}
