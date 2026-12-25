// Script > Rename Character: pick a character, type the new name, see how many cues and mentions change, apply as one undoable edit.
import { applyTextEdits, characterName, characterReport, goesBy, planRename, plainText, renameSilentCast } from "@screenplay/engine";
import { useEffect, useMemo, useRef, useState } from "react";

import { app, type Feature, type ModalProps } from "../../core/app.ts";
import { useScript, useSessionState } from "../../core/hooks.ts";
import { apartFrom, omittedWith, otherNames, renameMerges, renameOtherNames } from "../characters/names.ts";
import { useOtherNames } from "../characters/use-names.ts";
import { useCurrentPagination } from "../print/live.ts";
import { renameStoredName } from "../table-read/cast-store.ts";
import "./rename.css";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The character under the caret, when the caret is in a cue. */
function currentCharacter(): string {
  const id = app.editor?.currentParagraphId();
  const paragraph = id ? app.session.script().paragraphs.find((p) => p.id === id) : undefined;
  // Inline [[notes]] never print, so they are no part of the name.
  return paragraph?.type === "character" ? characterName(plainText(paragraph.runs.filter((run) => !run.note))) : "";
}

function RenameModal({ close, props }: ModalProps<{ name?: string } | undefined>) {
  const script = useScript();
  const pagination = useCurrentPagination(script);
  const characters = useMemo(() => characterReport(script, pagination), [script, pagination]);
  // The list keeps every written name: a rename changes one of them.
  const names = useOtherNames(script);
  const [selected, setSelected] = useState(() => characterName(props?.name ?? currentCharacter()));
  const [filter, setFilter] = useState("");
  const [name, setName] = useState("");
  const input = useRef<HTMLInputElement>(null);
  // Start in the new-name field when the dialog already knows the character; otherwise in the filter.
  useEffect(() => void (selected && input.current?.focus()), []);
  useEffect(() => { document.querySelector('#rename-characters [aria-selected="true"]')?.scrollIntoView({ block: "nearest" }); }, [selected, filter]);
  const pick = (character: string) => { setSelected(character); requestAnimationFrame(() => input.current?.focus()); };

  const plan = useMemo(() => (selected ? planRename(script, selected, name, names, apartFrom(app.session.doc, selected)) : null), [script, selected, name, names]);
  const merges = useMemo(() => (selected ? renameMerges(app.session.doc, script, selected, name) : []), [script, selected, name, names]);
  // Omitted scenes keep their text as it was, so one that is restored later has the old name again.
  const omitted = useMemo(() => (selected ? omittedWith(script, selected) : 0), [script, selected]);
  const exists = !!name.trim() && name.trim().toUpperCase() !== selected && characters.some((c) => c.name === characterName(name));
  const shown = characters.filter((c) => c.name.includes(filter.trim().toUpperCase()));
  const readOnly = useSessionState().readOnly;
  // Someone added to scenes by hand can be missing from the script's text.
  const inScenes = (from: typeof script) => from.paragraphs.some((p) => p.silentCast && selected in p.silentCast);
  const renames = !!plan && !!name.trim() && plan.upper !== selected && inScenes(script);
  const canApply = !readOnly && !!plan && (plan.edits.length > 0 || renames);

  const apply = () => {
    // Plan again against the document as it is now, in case it changed while the dialog was open.
    const session = app.session;
    const fresh = planRename(session.script(), selected, name, otherNames(session.doc), apartFrom(session.doc, selected));
    if (!fresh.edits.length && !inScenes(session.script())) return;
    session.edit(() => {
      // The Table Read cast follows the rename, so the character keeps its voice even when it has other names.
      if (fresh.cues) renameStoredName(session.doc, session.script(), selected, fresh.upper);
      renameOtherNames(session, selected, fresh.upper);
      renameSilentCast(session.doc, selected, fresh.upper);
      applyTextEdits(session.doc, fresh.edits);
    });
    app.toast(`Renamed ${selected} to ${fresh.upper}: ${plural(fresh.cues, "cue")}, ${plural(fresh.mentions, "mention")}.`, "success");
    close();
  };

  return (
    <div className="rename">
      <label className="field">
        <span>Character</span>
        <input value={filter} placeholder="Filter" aria-label="Filter characters" role="combobox" aria-expanded="true" aria-controls="rename-characters" autoComplete="off"
          aria-activedescendant={shown.some((c) => c.name === selected) ? `rename-character-${shown.findIndex((c) => c.name === selected)}` : undefined}
          onChange={(event) => setFilter(event.target.value)}
          onKeyDown={(event) => {
            // Arrow keys move through the list; Return takes the highlighted (or only) character to the new-name field.
            if (event.nativeEvent.isComposing || !shown.length) return;
            const at = shown.findIndex((c) => c.name === selected);
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const next = at < 0 ? 0 : Math.max(0, Math.min(shown.length - 1, at + (event.key === "ArrowDown" ? 1 : -1)));
              setSelected(shown[next]!.name);
            } else if (event.key === "Enter") { event.preventDefault(); pick(shown[at < 0 ? 0 : at]!.name); }
          }} />
      </label>
      <div className="rename-list" id="rename-characters" role="listbox" aria-label="Characters">
        {shown.map((c, i) => (
          <div key={c.name} id={`rename-character-${i}`} role="option" aria-selected={c.name === selected} className={`list-row rename-row ${c.name === selected ? "on" : ""}`}
            onClick={() => pick(c.name)}>
            <span>{c.name}{names.has(c.name) ? <small> counts as {goesBy(names, c.name)}</small> : null}</span>
            <span className="rename-count">{c.speaking ? `${c.speeches} ${c.speeches === 1 ? "speech" : "speeches"}` : "action only"}</span>
          </div>
        ))}
        {!shown.length ? <div className="empty-note">{characters.length ? "No character matches." : "This script has no characters yet."}</div> : null}
      </div>
      <label className="field">
        <span>New name</span>
        <input ref={input} value={name} disabled={!selected || readOnly} aria-label="New name" onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => event.key === "Enter" && canApply && apply()} />
      </label>
      <div className="rename-preview" aria-live="polite">
        {readOnly ? "This script is read-only." : !selected ? "Choose a character." : !name.trim() ? `Type a new name for ${selected}.` : !plan?.edits.length
          ? renames ? `${selected} will become ${plan!.upper}.` : `Nothing to change for ${selected}.`
          : `${plural(plan.cues, "cue")} and ${plural(plan.mentions, "mention")} in ${plural(plan.paragraphs, "paragraph")} will change. Names in caps become ${plan.upper}, and in normal text ${plan.proper}.`}
        {exists ? <div className="rename-warn">{name.trim().toUpperCase()} is already a character. Renaming merges the two.</div> : null}
        {!exists && merges.length ? <div className="rename-warn">{merges.join(" and ")} will become {plan!.upper} too, so {merges.length === 1 ? "the two" : "they"} will count as one character.</div> : null}
        {omitted && plan?.edits.length ? <div className="rename-warn">{omitted === 1 ? "An omitted scene keeps" : `${omitted} omitted scenes keep`} the name {selected}. Rename it again if you restore {omitted === 1 ? "it" : "one"}.</div> : null}
      </div>
      <div className="modal-actions">
        <button className="button" onClick={close}>Cancel</button>
        <button className="button primary" disabled={!canApply} onClick={apply}>Rename</button>
      </div>
    </div>
  );
}

const feature: Feature = {
  id: "rename",
  commands: [
    { id: "rename.open", label: "Rename Character…", menu: "Script", group: "characters", enabled: (a) => !a.session.readOnly,
      run: (a) => a.openModal("rename.main") },
  ],
  modals: [{ id: "rename.main", title: "Rename Character", width: 480, component: RenameModal }],
};

export default feature;
