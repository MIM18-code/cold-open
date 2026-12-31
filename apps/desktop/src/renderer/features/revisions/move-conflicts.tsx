import { plainText, structuralMoveScene, type StructuralMoveConflict } from "@screenplay/engine";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { app, type ModalProps } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useSession, useSessionState } from "../../core/hooks.ts";
import { inOtherTextField } from "../../core/keyboard.ts";
import { messageBox } from "../../core/platform.ts";
import { requestReveal } from "../../core/reveal.ts";
import { sceneCopies, type SceneCopy } from "../../core/scene-copies.ts";
import { differentLines } from "./compare-lines.ts";
import { decide, isDecisionNext } from "./decisions.ts";
import { keepCopy, onlyIn } from "./keep-copy.ts";
import { MarkedLines } from "./MarkedLines.tsx";

/** A copy the writer has emptied is no longer a version to choose between. */
const hasText = (lines: SceneCopy["copy"]) => lines.some((line) => plainText(line.runs).trim());
const SHOWN = 12;

function useMoveConflicts() {
  const session = useSession();
  const conflicts = useSyncExternalStore(listener => {
    const change = session.onChange(listener), state = session.onState(listener);
    return () => { change(); state(); };
  }, () => session.moveConflicts);
  useSyncExternalStore(listener => session.onChange(listener), () => session.doc.sceneCopies.size ? session.version : -1);
  return { conflicts, copies: sceneCopies(session.doc).filter(({ original, copy }) => hasText(original) && hasText(copy)) };
}

export function StructuralMoveStatus() {
  const { conflicts, copies } = useMoveConflicts();
  if (!conflicts.length && !copies.length) return null;
  const compare = copies.length > 1 ? "Compare scene copies" : "Two copies of a scene · Compare";
  return <button className="recovery-health recovery-health-error" onClick={() => app.openModal("revisions.moveConflicts")}>
    {copies.length ? compare : "Your typing was left behind by a co-writer's change · Review"}
  </button>;
}

export function StructuralMoveConflicts({ close }: ModalProps) {
  const session = useSession(), { conflicts, copies } = useMoveConflicts(), { readOnly } = useSessionState();
  const [error, setError] = useState("");
  const panel = useRef<HTMLDivElement>(null), done = useRef<HTMLButtonElement>(null);
  const reviewed = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (reviewed.current === null) return;
    const groups = panel.current!.querySelectorAll("fieldset");
    const next = groups[reviewed.current] ?? groups[reviewed.current - 1];
    reviewed.current = null;
    (next?.querySelector<HTMLElement>('[role="region"], textarea') ?? done.current)?.focus();
  }, [copies.length, conflicts.length]);
  // A field that had the keyboard before gets it back when the dialog closes, and Undo would be about the field.
  useEffect(() => () => {
    requestAnimationFrame(() => {
      if (app.ui.modal || !isDecisionNext("undo") || !inOtherTextField()) return;
      (document.activeElement as HTMLElement).blur();
      app.editor?.focus();
    });
  }, []);
  const showText = (conflict: StructuralMoveConflict) => {
    if (!session.moveTextSelection(conflict)) { setError("That text changed. Review the remaining notices."); return; }
    close(); app.setView("script");
    requestAnimationFrame(() => {
      if (app.session !== session) return;
      const selection = session.moveTextSelection(conflict);
      if (!selection) return;
      app.editor?.revealParagraph(selection.anchor.paragraphId, { select: false, offset: selection.anchor.offset });
      app.editor?.setSelection(selection.anchor, selection.head);
      app.editor?.focus();
    });
  };
  const showScene = (id: string) => {
    close();
    if (!app.editor) requestReveal(session, { paragraphId: id });
    app.setView("script");
    requestAnimationFrame(() => {
      if (app.session !== session || !session.doc.has(id)) return;
      app.editor?.revealParagraph(id, { select: true });
      app.editor?.focus();
    });
  };
  return <div className="roadmap-dialog conflicts-dialog" ref={panel}>
    {!conflicts.length && !copies.length && <p role="status">No moves to review.</p>}
    {copies.map((pair, index) => {
      const { original, copy, identical } = pair, key = copy[0]!.id, different = differentLines(original, copy);
      const keepOne = async (which: "first" | "second") => {
        const lost = which === "first" ? onlyIn(copy, original) : onlyIn(original, copy);
        if (lost.length) {
          const more = lost.length - SHOWN;
          const answer = await messageBox({
            type: "warning", message: `Keep only the ${which} copy?`,
            detail: `Only the ${which === "first" ? "second" : "first"} copy has ${lost.length === 1 ? "this line" : "these lines"}:\n\n${lost.slice(0, SHOWN).join("\n")}${more > 0 ? `\nand ${more} more, marked in the comparison` : ""}\n\nUndo brings the other copy back.`,
            buttons: ["Cancel", `Keep ${which} copy only`], defaultId: 0, cancelId: 0,
          });
          if (answer !== 1) return;
        }
        // Either copy can have changed since it was compared.
        const now = sceneCopies(session.doc).find((other) => other.copy[0]!.id === key);
        if (app.session !== session || session.readOnly || JSON.stringify(now) !== JSON.stringify(pair)) { setError("The copies changed. Compare them again."); return; }
        reviewed.current = index;
        try {
          decide(session, () => keepCopy(session, pair, which));
          setError("");
        } catch (problem) { reviewed.current = null; setError(errorMessage(problem)); }
      };
      const keepBoth = () => {
        if (session.readOnly || session.doc.sceneCopies.get(key) !== original[0]!.id) return;
        reviewed.current = index;
        decide(session, () => session.edit(() => session.doc.sceneCopies.delete(key)));
      };
      return <fieldset key={key}>
        <legend>{plainText(original[0]!.runs) || "Untitled scene"}{copies.length > 1 && ` · ${index + 1} of ${copies.length}`}</legend>
        <p>{identical || !different.size ? "The two copies match." : "The lines that differ are marked."} Keep one copy or both.</p>
        {[original, copy].map((lines, index) => {
          const name = index ? "Second copy" : "First copy";
          return <div className="field" key={lines[0]!.id}>
            <span>{name}</span>
            <MarkedLines name={name} lines={lines} different={different} />
          </div>;
        })}
        <div className="modal-actions">
          <button className="button" onClick={() => showScene(original[0]!.id)}>Show first copy</button>
          <button className="button" onClick={() => showScene(key)}>Show second copy</button>
        </div>
        <div className="modal-actions">
          <button className="button" disabled={readOnly} onClick={() => void keepOne("first")}>Keep first copy only</button>
          <button className="button" disabled={readOnly} onClick={() => void keepOne("second")}>Keep second copy only</button>
          <button className="button" disabled={readOnly} onClick={keepBoth}>Keep both</button>
        </div>
      </fieldset>;
    })}
    {conflicts.length > 0 && <p>A co-writer moved or omitted the part you were editing, and what you typed was left behind. Cut and paste it where it belongs.</p>}
    {conflicts.map((conflict, index) => {
      const scene = structuralMoveScene(session.doc, conflict), heading = conflict.heading || "Untitled scene or section";
      return <fieldset key={conflict.id}><legend>{heading}</legend>
        <label className="field">Text left at the old position<textarea aria-label={`Text left behind from ${heading}`} readOnly value={conflict.text} rows={4} /></label>
        {scene.reason && <p>{scene.reason}</p>}
        <div className="modal-actions">
          <button className="button" onClick={() => showText(conflict)}>Show where it is now</button>
          <button className="button" disabled={!scene.headingId} title={scene.reason} onClick={() => scene.headingId && showScene(scene.headingId)}>Show the scene</button>
          <button className="button" onClick={() => {
            reviewed.current = copies.length + index;
            session.leaveMoveText(conflict.id);
          }}>Leave it here</button>
        </div>
      </fieldset>;
    })}
    {error && <p role="alert">{error}</p>}
    <div className="modal-actions"><button className="button" ref={done} onClick={close}>Done</button></div>
  </div>;
}
