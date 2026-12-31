// The Characters panel on the left: who speaks, how often and in how many scenes. Click a character to walk through
// their speeches, and tint the ones to watch on the page. Also the Next and Previous Speech commands.
import { characterName, scenesOf, type CharacterRow } from "@screenplay/engine";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";

import { app, type Feature } from "../../core/app.ts";
import { useEditor, useScript, useSession, useSessionState, useSetting } from "../../core/hooks.ts";
import { openDelivery } from "../delivery/open.ts";
import { change, NamesModal, sayTheSame, ScenesModal } from "./dialogs.tsx";
import { characterRows, listRows, namesOf, sceneRoll, SORTS, speechIndex, type CharacterSort, type RollScene, type SpeechIndex } from "./model.ts";
import { keepApart, nameQuestions, otherNames, setAppearance } from "./names.ts";
import { characters, PANEL } from "./store.ts";
import { useOtherNames } from "./use-names.ts";
import { caretParagraph, revealScene } from "../navigator/structure-data.ts";
import "../navigator/navigator.css";
import "./characters.css";
import { writtenScript } from "../navigator/structure-model.ts";

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Which speech holds the caret. A line typed since the index was made counts as the last known one. */
function useCaretSpeech(index: SpeechIndex) {
  const editor = useEditor();
  const [caret, setCaret] = useState<string | null>(null);
  const known = useRef<string | null>(null);
  useEffect(() => {
    setCaret(editor?.currentParagraphId() ?? null);
    return editor?.onSelectionChange((selection) => setCaret(selection?.head.paragraphId ?? null));
  }, [editor]);
  if (!caret || index.order.has(caret)) known.current = caret;
  return known.current ? index.lines.get(known.current) : undefined;
}

/** The scene the writer is in: the one a menu's "Add to scene" means. */
function sceneHere(): { sceneId: string; number: string } | null {
  const at = caretParagraph(app.session);
  const scenes = scenesOf(writtenScript(app.session.script()).paragraphs), index = at ? scenes.findIndex((scene) => scene.paragraphIds.includes(at)) : -1;
  return index < 0 ? null : { sceneId: scenes[index]!.sceneId, number: scenes[index]!.number?.trim() || String(index + 1) };
}

interface Menu { name: string; speaking: boolean; x: number; y: number; opener: HTMLElement }

const Row = memo(function Row({ row, also, selected, tabStop, position, hue, onMenu }: {
  row: CharacterRow; also: string; selected: boolean; tabStop: boolean; position: number | null; hue: number | null; onMenu: (menu: Menu) => void;
}) {
  const { name, speaking } = row;
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { if (selected) ref.current?.scrollIntoView({ block: "nearest" }); }, [selected]);
  const inner = tabStop ? 0 : -1;
  return (
    <div ref={ref} role="row" aria-selected={selected} tabIndex={inner} data-character={name}
      className={`characters-row${selected ? " on" : ""}${speaking ? "" : " silent"}${hue === null ? "" : ` characters-hue-${hue}`}`}
      onClick={(event) => {
        event.currentTarget.focus();
        go(row, event.shiftKey ? -1 : 1);
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        event.currentTarget.focus();
        characters.select(name);
        onMenu({ name, speaking, x: event.clientX, y: event.clientY, opener: event.currentTarget });
      }}>
      <span role="gridcell" className="characters-mark">
        {speaking ? <button type="button" tabIndex={inner} aria-pressed={hue !== null} aria-label={`Highlight ${name}`} title="Highlight on the page (Space)"
          onClick={(event) => { event.stopPropagation(); characters.toggleHighlight(name); }} /> : null}
      </span>
      <span role="gridcell" className="characters-name" title={also ? `${name}, also ${also}` : name}>{name}</span>
      <span role="gridcell" className="characters-speeches" aria-label={position === null ? count(row.speeches, "speech", "speeches") : `Speech ${position} of ${row.speeches}`}>
        {position === null ? row.speeches || "" : `${position} of ${row.speeches}`}
      </span>
      <span role="gridcell" className="characters-scenes" aria-label={count(row.scenes, "scene")}>{row.scenes}</span>
      <span role="gridcell" className="characters-more">
        <button type="button" tabIndex={inner} aria-haspopup="menu" aria-label={`Actions for ${name}`} title="Actions"
          onClick={(event) => {
            event.stopPropagation();
            const box = event.currentTarget.getBoundingClientRect();
            onMenu({ name, speaking, x: box.left, y: box.bottom + 2, opener: event.currentTarget });
          }}>⋯</button>
      </span>
    </div>
  );
});

/** Next or previous speech; someone who never speaks has only the place the script first names them. */
function go(row: CharacterRow, direction: 1 | -1): void {
  if (row.speaking) return characters.jump(row.name, direction);
  characters.select(row.name);
  revealScene(row.firstParagraphId);
}

function RowMenu({ menu, readOnly, close }: { menu: Menu; readOnly: boolean; close: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const { name, speaking, opener } = menu;
  useLayoutEffect(() => {
    const box = ref.current!.getBoundingClientRect();
    ref.current!.style.left = `${Math.max(4, Math.min(menu.x, innerWidth - box.width - 4))}px`;
    ref.current!.style.top = `${Math.max(4, Math.min(menu.y, innerHeight - box.height - 4))}px`;
    ref.current!.querySelector<HTMLButtonElement>("button:enabled")?.focus();
  }, [menu]);
  useEffect(() => {
    const away = (event: PointerEvent) => { if (!ref.current?.contains(event.target as Node)) close(); };
    window.addEventListener("pointerdown", away, true);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("pointerdown", away, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
    };
  }, [close]);
  // The scene the caret is in, unless they speak there.
  const here = useMemo((): RollScene | null => {
    const scene = sceneHere();
    const at = scene && sceneRoll(app.session.script(), name, otherNames(app.session.doc)).find(({ sceneId }) => sceneId === scene.sceneId);
    return at && at.how !== "speaks" ? at : null;
  }, [menu]);
  const say = (there: boolean | undefined) => change(() => setAppearance(app.session, here!.sceneId, name, there));
  // Focus goes back first, so the dialog returns it to the row when it closes.
  const choose = (open: () => void) => () => { opener.focus(); close(); open(); };
  const keys = (event: KeyboardEvent) => {
    event.stopPropagation();
    if (event.key === "Escape" || event.key === "Tab") {
      event.preventDefault();
      opener.focus();
      close();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const items = [...ref.current!.querySelectorAll<HTMLButtonElement>("button:enabled")];
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : at + (event.key === "ArrowDown" ? 1 : -1);
    items.at(next % items.length)?.focus();
  };
  return createPortal(
    <div ref={ref} className="characters-menu" role="menu" aria-label={`Actions for ${name}`} onKeyDown={keys} onContextMenu={(event) => event.preventDefault()}>
      <button type="button" role="menuitem" tabIndex={-1} disabled={readOnly} onClick={choose(() => app.openModal("rename.main", { name }))}>Rename…</button>
      <button type="button" role="menuitem" tabIndex={-1} onClick={choose(() => app.openModal("characters.names", { name }))}>Other names…</button>
      <button type="button" role="menuitem" tabIndex={-1} onClick={choose(() => app.openModal("characters.scenes", { name, sceneId: here?.sceneId ?? sceneHere()?.sceneId }))}>Scenes…</button>
      {here && here.how !== "confirmed" ? <button type="button" role="menuitem" tabIndex={-1} disabled={readOnly} onClick={choose(() => say(true))}>{here.how ? "Confirm in" : "Add to"} scene {here.number}</button> : null}
      {here?.how ? <button type="button" role="menuitem" tabIndex={-1} disabled={readOnly} onClick={choose(() => say(here.named ? false : undefined))}>{here.how === "named" ? "Not in" : "Remove from"} scene {here.number}</button> : null}
      {speaking ? <>
        <button type="button" role="menuitem" tabIndex={-1} onClick={choose(() => { app.flushPending(); app.openModal("dialogue.review", { character: name }); })}>Edit dialogue…</button>
        <button type="button" role="menuitem" tabIndex={-1} onClick={choose(() => openDelivery(app, { sides: [], character: name }))}>Export sides…</button>
      </> : <button type="button" role="menuitem" tabIndex={-1} onClick={choose(() => { app.flushPending(); app.openModal("reports.sides", { sides: [], character: name }); })}>Export sides…</button>}
    </div>, document.body);
}

/** Someone the script neither gives a cue nor introduces with an age, a dog or a crowd, can still be in a scene. */
function AddSilent({ name, done }: { name: string; done: () => void }) {
  const editor = useEditor(), script = useScript();
  const [here, setHere] = useState(sceneHere);
  useEffect(() => { setHere(sceneHere()); return editor?.onSelectionChange(() => setHere(sceneHere())); }, [editor, script]);
  if (!here || name.length > 160) return null;
  return <button type="button" className="button characters-add" onClick={() => {
    change(() => setAppearance(app.session, here.sceneId, name, true));
    characters.select(name);
    done();
  }}>Add {name} to scene {here.number}</button>;
}

function Characters() {
  const script = useScript();
  const names = useOtherNames(script);
  const rows = useMemo(() => characterRows(script, names), [script, names]);
  const index = useMemo(() => speechIndex(script.paragraphs, names), [script, names]);
  const { selected, hues } = useSyncExternalStore(characters.subscribe, characters.getState);
  const { readOnly } = useSessionState();
  const [sort, setSort] = useSetting<CharacterSort>("characters.sort", "speeches");
  const [query, setQuery] = useState("");
  const session = useSession();
  useEffect(() => setQuery(""), [session]);
  const question = useMemo(() => readOnly ? undefined : nameQuestions(app.session.doc, script)[0], [script, readOnly]);
  const [menu, setMenu] = useState<Menu | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const list = useRef<HTMLDivElement>(null);
  const caret = useCaretSpeech(index);

  const shown = useMemo(() => listRows(rows, sort, query, names), [rows, sort, query, names]);
  const current = shown.find((row) => row.name === selected);
  const tabStop = (current ?? shown[0])?.name;
  const position = current && caret?.name === current.name ? caret.speech + 1 : null;
  const speaking = rows.reduce((n, row) => n + Number(row.speaking), 0);

  const focusRow = (at: number) => {
    const row = shown[Math.max(0, Math.min(shown.length - 1, at))];
    if (!row) return;
    characters.select(row.name);
    [...list.current!.querySelectorAll<HTMLElement>("[data-character]")].find((el) => el.dataset.character === row.name)?.focus();
  };
  const keys = (event: KeyboardEvent) => {
    const el = (event.target as HTMLElement).closest<HTMLElement>("[data-character]");
    const at = shown.findIndex((row) => row.name === el?.dataset.character);
    const row = shown[at];
    if (!el || !row || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") focusRow(at + (event.key === "ArrowDown" ? 1 : -1));
    else if (event.key === "Home") focusRow(0);
    else if (event.key === "End") focusRow(shown.length - 1);
    else if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
      const box = el.getBoundingClientRect();
      setMenu({ name: row.name, speaking: row.speaking, x: box.left + 24, y: box.bottom, opener: el });
    }
    // Return and Space on the buttons inside a row press those buttons.
    else if (event.target !== el) return;
    else if (event.key === "Enter") go(row, event.shiftKey ? -1 : 1);
    else if (event.key === " " && row.speaking) characters.toggleHighlight(row.name);
    else return;
    event.preventDefault();
  };

  return (
    <div className="characters navigator">
      <div className="navigator-filter">
        <input type="search" value={query} placeholder="Filter characters" aria-label="Filter characters"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === "Escape") setQuery("");
            else if (event.key === "ArrowDown") (event.preventDefault(), focusRow(0));
          }} />
      </div>
      {rows.length ? (
        <div className="characters-head">
          <select value={sort} aria-label="Sort characters" title="Sort" onChange={(event) => setSort(event.target.value as CharacterSort)}>
            {SORTS.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
          </select>
          <span className="characters-columns" aria-hidden="true">
            <span className="characters-speeches">Speeches</span>
            <span className="characters-scenes">Scenes</span>
          </span>
        </div>
      ) : null}
      {question && !query ? (
        <div className="characters-question" role="group" aria-label={`Are ${question.name} and ${question.into} the same person?`}>
          <span><b>{question.name}</b> and <b>{question.into}</b>: same person?</span>
          <span>
            <button type="button" className="button" onClick={() => sayTheSame(question.name, question.into)}>Same person</button>
            <button type="button" className="button" onClick={() => change(() => keepApart(app.session, question))}>Different people</button>
          </span>
        </div>
      ) : null}
      {shown.length ? (
        <div ref={list} className="navigator-list" role="grid" aria-label="Characters" onKeyDown={keys}>
          {shown.map((row) => <Row key={row.name} row={row} also={namesOf(names, row.name).join(", ")} selected={row === current} tabStop={row.name === tabStop}
            position={row === current ? position : null} hue={hues.get(row.name) ?? null} onMenu={setMenu} />)}
        </div>
      ) : <div className="navigator-list"><div className="empty-note">{rows.length ? "No character matches." : "No characters yet. Add a character cue in the script to see it here."}
        {!readOnly && characterName(query) ? <AddSilent name={characterName(query)} done={() => setQuery("")} /> : null}</div></div>}
      <div className="navigator-foot characters-foot">
        <span>{speaking} speaking</span>
        {hues.size ? <button type="button" className="characters-clear" onClick={() => characters.clearHighlights()}>Clear highlights</button> : null}
        <span className="characters-step">
          <button type="button" aria-label="Previous speech" title="Previous speech (Shift-click the character)" disabled={!current?.speaking} onClick={() => current && go(current, -1)}>↑</button>
          <button type="button" aria-label="Next speech" title="Next speech (click the character)" disabled={!current?.speaking} onClick={() => current && go(current, 1)}>↓</button>
        </span>
      </div>
      <div className="visually-hidden" role="status">{position === null ? "" : `${selected}, speech ${position} of ${current!.speeches}`}</div>
      {menu ? <RowMenu menu={menu} readOnly={readOnly} close={closeMenu} /> : null}
    </div>
  );
}

const hasCues = (a: typeof app) => a.session.doc.paragraphs().some((paragraph) => paragraph.type === "character");

function step(direction: 1 | -1): void {
  const name = characters.target();
  if (name) characters.jump(name, direction);
  else app.toast("Put the cursor in a speech, or choose someone in the Characters panel.");
}

const feature: Feature = {
  id: "characters",
  panels: [{ id: PANEL, title: "Characters", side: "left", order: 10, component: Characters }],
  modals: [
    { id: "characters.names", title: "Other Names", width: 420, component: NamesModal },
    { id: "characters.scenes", title: "Scenes", width: 520, component: ScenesModal },
  ],
  // One step finer than View > Next Scene and Previous Scene, on the same keys with Shift.
  commands: [
    { id: "characters.nextSpeech", label: "Next Speech by This Character", menu: "Script", group: "navigate", accelerator: "CmdOrCtrl+Alt+Shift+Down",
      enabled: hasCues, run: () => step(1) },
    { id: "characters.previousSpeech", label: "Previous Speech by This Character", menu: "Script", group: "navigate", accelerator: "CmdOrCtrl+Alt+Shift+Up",
      enabled: hasCues, run: () => step(-1) },
  ],
  activate: () => characters.start(),
};

export default feature;
