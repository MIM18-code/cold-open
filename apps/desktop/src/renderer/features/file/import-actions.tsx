import { useEffect, useImperativeHandle, useRef } from "react";
import { CHANNELS } from "../../../shared/api.ts";
import { app, type ModalProps } from "../../core/app.ts";
import { desktop, isDesktop } from "../../core/platform.ts";
import type { DocumentSession } from "../../core/session.ts";
import { recoveryOffer } from "./recovery-health.ts";

/** Cancel, Escape and the dialog's Close button. A window opened only for this import closes too. */
export function useCancelImport(session: DocumentSession, close: () => void, dismissRef: ModalProps["dismissRef"]): () => void {
  const cancel = async () => {
    // The list of recovered drafts shows once this dialog goes, and only this window has it.
    const untouched = app.session === session && session.pristine && !recoveryOffer.waiting;
    if (!isDesktop || !untouched || !await desktop.invoke<boolean>(CHANNELS.importCancelled).catch(() => false)) close();
  };
  useImperativeHandle(dismissRef, () => () => void cancel());
  return () => void cancel();
}

/** The buttons under an import preview. Cancel is the only one there is while the file is read, so it starts with the focus. */
export function ImportActions({ ready, cancel: dismiss, open }: { ready: boolean; cancel(): void; open(): void }) {
  const cancel = useRef<HTMLButtonElement>(null), accept = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const active = document.activeElement;
    if (ready && (!active || active === document.body || active === cancel.current)) accept.current?.focus({ preventScroll: true });
  }, [ready]);
  return <div className="modal-actions">
    <button ref={cancel} className="button" onClick={dismiss}>Cancel</button>
    <button ref={accept} className="button primary" disabled={!ready} onClick={open}>Open editable copy</button>
  </div>;
}
