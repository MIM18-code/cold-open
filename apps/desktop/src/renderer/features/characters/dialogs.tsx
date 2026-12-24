// Two dialogs from a character's menu: the other names they go by, and the scenes they are in without a line.
import { characterName, findMentions, plainText } from "@screenplay/engine";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";

import { app, type ModalProps } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useScript, useSession, useSessionState } from "../../core/hooks.ts";
import { characterRows, namesOf, sceneRoll, type RollScene } from "./model.ts";
import { joinNames, mainName, nameQuestions, namesInUse, separateName, setAppearance } from "./names.ts";
import { characters } from "./store.ts";
import { useOtherNames } from "./use-names.ts";

/** Run a change to the open script. A refusal is said in a toast. */
export function change<T>(run: () => T): T | undefined {
  try {
    return run();
  } catch (error) {
    app.toast(errorMessage(error), "error");
    return undefined;
  }
}

/** Say that two names are one person, and keep the row that stands for them in use. */
export function sayTheSame(name: string, into: string): void {
  const main = change(() => joinNames(app.session, name, into));
  if (main === undefined) return;
  characters.select(main);
  app.toast(`${main === into ? name : into} now counts as ${main}.`, "success");
}

export function NamesModal({ close, props }: ModalProps<{ name: string }>) {
  const session = useSession(), script = useScript(0), names = useOtherNames(script);
  const { readOnly } = useSessionState();
  // Someone else can join or rename the character while this is open.
  const name = names.get(props.name) ?? props.name;
  const [filter, setFilter] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => field.current?.focus(), []);

  const own = useMemo(() => { const used = new Set(namesInUse(names, script.paragraphs)); return namesOf(names, name).filter((other) => used.has(other)); }, [names, name, script]);
  const others = useMemo(() => {
    const likely = new Set(nameQuestions(session.doc, script).flatMap((asked) => asked.into === name ? [asked.name] : asked.name === name ? [asked.into] : []));
    const rows = characterRows(script, names).filter((row) => row.name !== name).map((row) => row.name).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    return [...rows.filter((row) => likely.has(row)), ...rows.filter((row) => !likely.has(row))];
  }, [session, script, names, name]);
  // A name that stands in the script without an age or a cue is no character of its own yet, but it can be one's other name.
  const typed = characterName(filter);
  const loose = useMemo(() => !!typed && typed !== name && !names.has(typed) && !others.includes(typed)
    && script.paragraphs.some((p) => p.type === "action" && findMentions(plainText(p.runs.filter((run) => !run.note)), typed).length > 0), [typed, name, names, others, script]);
  const shown = [...others.filter((other) => other.includes(typed)), ...(loose ? [typed] : [])];
  const choice = picked && shown.includes(picked) ? picked : null;
  const main = choice && mainName(script, choice, name);

  const apply = () => { if (!choice) return; close(); sayTheSame(choice, name); };
  const keys = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing || !shown.length) return;
    const at = choice ? shown.indexOf(choice) : -1;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setPicked(shown[at < 0 ? 0 : Math.max(0, Math.min(shown.length - 1, at + (event.key === "ArrowDown" ? 1 : -1)))]!);
    } else if (event.key === "Enter" && !readOnly) {
      event.preventDefault();
      if (choice) apply();
      else if (shown.length === 1) setPicked(shown[0]!);
    }
  };
  useEffect(() => { document.querySelector('#characters-others [aria-selected="true"]')?.scrollIntoView({ block: "nearest" }); }, [choice]);

  return (
    <div className="characters-dialog">
      {own.length ? (
        <ul className="characters-own" aria-label={`Other names for ${name}`}>
          {own.map((other) => (
            <li key={other}>
              <span>{other}</span>
              <button type="button" className="button" disabled={readOnly} aria-label={`Separate ${other} from ${name}`}
                onClick={() => { change(() => separateName(app.session, other)); field.current?.focus(); }}>Separate</button>
            </li>
          ))}
        </ul>
      ) : null}
      <label className="field">
        <span>{name} is also</span>
        <input ref={field} value={filter} placeholder="Filter, or type a name from the action" role="combobox" aria-expanded="true"
          aria-controls="characters-others" autoComplete="off" disabled={readOnly}
          aria-activedescendant={choice ? `characters-other-${shown.indexOf(choice)}` : undefined}
          onChange={(event) => setFilter(event.target.value)} onKeyDown={keys} />
      </label>
      <div className="characters-list" id="characters-others" role="listbox" aria-label="Names in the script">
        {shown.map((other, i) => (
          <div key={other} id={`characters-other-${i}`} role="option" aria-selected={other === choice} className={`list-row${other === choice ? " on" : ""}`}
            onClick={() => { if (!readOnly) setPicked(other); }}>{other}</div>
        ))}
      </div>
      {shown.length ? null : <p className="characters-none">{typed ? "No such name in the script." : "No other names in the script."}</p>}
      <p className="characters-outcome" role="status">
        {readOnly ? "This script is read-only." : choice ? `${main === name ? choice : name} will count as ${main}. The script’s text stays the same.` : ""}
      </p>
      <div className="modal-actions">
        <button type="button" className="button" onClick={close}>Close</button>
        <button type="button" className="button primary" disabled={!choice || readOnly} onClick={apply}>Same person</button>
      </div>
    </div>
  );
}

const HOW = { speaks: "Speaks", confirmed: "No lines", named: "Named in action" } as const;

function Scene({ scene, name, disabled }: { scene: RollScene; name: string; disabled: boolean }) {
  const box = useRef<HTMLInputElement>(null);
  const { how, named, number, heading, sceneId } = scene;
  useEffect(() => { box.current!.indeterminate = how === "named"; }, [how]);
  return (
    <label className="characters-scene" data-scene-id={sceneId}>
      <input ref={box} type="checkbox" checked={how === "speaks" || how === "confirmed"} disabled={disabled || how === "speaks"}
        onChange={() => {
          // Only named: a click says they are there. Said to be there: a click says they are not, which has to be kept where the action names them.
          const there = how !== "confirmed" ? true : named ? false : undefined;
          change(() => setAppearance(app.session, sceneId, name, there));
        }} />
      <span className="num">{number}</span>
      <span className="characters-place">{heading || "Untitled scene"}</span>
      <span className="characters-how">{how ? HOW[how] : ""}</span>
    </label>
  );
}

export function ScenesModal({ close, props }: ModalProps<{ name: string; sceneId?: string | null }>) {
  const script = useScript(0), names = useOtherNames(script);
  const { readOnly } = useSessionState();
  const name = names.get(props.name) ?? props.name;
  const roll = useMemo(() => sceneRoll(script, name, names), [script, name, names]);
  const list = useRef<HTMLDivElement>(null);
  // Open on the scene the writer is in.
  useEffect(() => {
    const row = props.sceneId ? list.current?.querySelector<HTMLElement>(`[data-scene-id="${CSS.escape(props.sceneId)}"]`) : null;
    row?.scrollIntoView({ block: "center" });
    (row?.querySelector<HTMLInputElement>("input:enabled") ?? list.current?.querySelector<HTMLInputElement>("input:enabled"))?.focus({ preventScroll: true });
  }, []);
  const total = roll.filter((scene) => scene.how).length;
  return (
    <div className="characters-dialog">
      <p className="characters-who"><strong>{name}</strong> is in {total} of {roll.length} {roll.length === 1 ? "scene" : "scenes"}{readOnly ? ". This script is read-only." : ""}</p>
      <div ref={list} className="characters-list characters-roll" role="group" aria-label={`Scenes with ${name}`}>
        {roll.map((scene) => <Scene key={scene.sceneId} scene={scene} name={name} disabled={readOnly} />)}
      </div>
      <div className="modal-actions"><button type="button" className="button primary" onClick={close}>Done</button></div>
    </div>
  );
}
