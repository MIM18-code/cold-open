import { plainText, structuralMoveScene, type StructuralMoveConflict } from "@screenplay/engine";
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { app, type ModalProps } from "../../core/app.ts";
import { useSession, useSessionState } from "../../core/hooks.ts";
import { requestReveal } from "../../core/reveal.ts";
import { sceneCopies } from "../../core/scene-copies.ts";
import { ScriptExcerpt } from "../../shell/ScriptExcerpt.tsx";

function useMoveConflicts() {
  const session = useSession();
  const conflicts = useSyncExternalStore(listener => {
    const change = session.onChange(listener), state = session.onState(listener);
    return () => { change(); state(); };
  }, () => session.moveConflicts);
  useSyncExternalStore(listener => session.onChange(listener), () => session.doc.sceneCopies.size ? session.version : -1);
  return { conflicts, copies: sceneCopies(session.doc) };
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
  return <div className="roadmap-dialog" ref={panel}>
    {!conflicts.length && !copies.length && <p role="status">No moves to review.</p>}
    {copies.map(({ original, copy, identical }, index) => {
      const key = copy[0]!.id;
      const keepBoth = () => {
        if (session.readOnly || session.doc.sceneCopies.get(key) !== original[0]!.id) return;
        reviewed.current = index;
        session.undo.stopCapturing();
        session.edit(() => session.doc.sceneCopies.delete(key));
        session.undo.stopCapturing();
      };
      return <fieldset key={key}>
        <legend>{plainText(original[0]!.runs) || "Untitled scene"}{copies.length > 1 && ` · ${index + 1} of ${copies.length}`}</legend>
        <p>{identical ? "The two copies match." : "The two copies differ in text or formatting."} Open either one to edit it or remove it from the script.</p>
        {[original, copy].map((lines, index) => {
          const name = index ? "Second copy" : "First copy";
          return <div className="field" key={lines[0]!.id}>
            <span>{name}</span>
            <div className="move-copy" role="region" aria-label={name} tabIndex={0}>
              <ScriptExcerpt labels paragraphs={lines} />
            </div>
          </div>;
        })}
        <div className="modal-actions">
          <button className="button" onClick={() => showScene(original[0]!.id)}>Show first copy</button>
          <button className="button" onClick={() => showScene(key)}>Show second copy</button>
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
