// Following a link between a Brainstorm note and its beat: the view it leads to takes the ID as it opens.
import { useEffect, useState } from "react";

import { app } from "../../core/app.ts";
import type { DocumentSession } from "../../core/session.ts";

let pending: { session: DocumentSession; view: string; id: string } | null = null;

/** Open a view on one note or beat. */
export function arriveAt(view: "brainstorm" | "beats", id: string): void {
  pending = { session: app.session, view, id };
  app.setView(view);
}

/** The note or beat this view was opened on. React may render a view twice before showing it, so an effect clears it. */
export function useArrival(view: "brainstorm" | "beats"): string | null {
  const [id] = useState(() => (pending?.view === view && pending.session === app.session ? pending.id : null));
  useEffect(() => { pending = null; }, []);
  return id;
}
