import { isPhoneProduction, ScreenplayDoc, plainText, type PhoneProduction } from "@screenplay/engine";
import { RelayClient, type ConnectionStatus } from "@screenplay/relay/client";
import { sealedWebSocket } from "@screenplay/relay/sealed";
import type { Pairing } from "./pairing.ts";
import { REFUSED, STOPPED } from "./reach.ts";

export const states: Record<ConnectionStatus, string> = {
  connecting: "Connecting", connected: "Live", reconnecting: "Reconnecting",
  ended: STOPPED, denied: REFUSED, stopped: STOPPED,
};
export function readScript(doc: Pick<ScreenplayDoc, "paragraphs">) {
  let number = 0, scene = "";
  return doc.paragraphs().map(p => {
    const text = plainText(p.runs);
    if (p.type === "sceneHeading") { number++; scene = `Scene ${p.sceneNumber || number}`; }
    return { ...p, text, scene };
  });
}
export type Row = ReturnType<typeof readScript>[number];
export type Presence = { production?: PhoneProduction; productionId?: string; title: string; writers: string[]; cursor: string | null; offset: number };
/** The production summary the phone last took in, under the Mac's name for it, and the awareness client that sent it. */
export type HeldProduction = { id: string; production: PhoneProduction; from: number };
/**
 * The Mac's presence. A Mac from beta 26 on names its production summary and sends it only when this phone lacks it;
 * `held` fills it in when the Mac sends just the name. An older Mac sends the summary every time and names none.
 */
export function readPresence(states: Iterable<Record<string, any>>, held?: HeldProduction | null): Presence | null {
  for (const s of states) {
    if (typeof s.doc?.name !== "string" || typeof s.user?.name !== "string") continue;
    const id = typeof s.productionId === "string" && s.productionId.length <= 64 ? s.productionId : undefined;
    const production = isPhoneProduction(s.production) ? s.production : id && held?.id === id ? held.production : undefined;
    return { ...(production ? { production } : {}), ...(production && id ? { productionId: id } : {}), title: s.doc.name, writers: [s.user.name, ...(Array.isArray(s.writers)
      ? s.writers.filter((w: unknown) => typeof w === "string").slice(0, 32) : [])],
      cursor: typeof s.cursor?.head?.paragraphId === "string" ? s.cursor.head.paragraphId : null,
      offset: Number.isSafeInteger(s.cursor?.head?.offset) ? Math.max(0, s.cursor.head.offset) : 0 };
  }
  return null;
}
export function connect(pair: Pairing, script: (rows: Row[]) => void,
  presence: (p: Presence | null) => void, status: (s: string) => void) {
  let stopped = false, attempts = 0, held: HeldProduction | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cleanup: (() => void) | undefined;
  // Wi-Fi: the relay's messages, the room and its key all travel inside a sealed tunnel.
  const Socket = pair.link ? sealedWebSocket(pair.link) : undefined;
  if (pair.legacy || !Socket && !pair.invite.relay.startsWith("wss://")) throw new Error("This pairing is not encrypted.");
  const start = () => {
    if (stopped) return;
    const doc = new ScreenplayDoc();
    const client = new RelayClient({ ...pair.invite, doc: doc.ydoc, readOnly: true, ...(Socket ? { WebSocket: Socket } : {}) });
    // `have` names the production summary this phone holds, so the Mac sends it only when it changes.
    client.awareness.setLocalState({ user: { name: "Cold Open Remote", app: "inklot-phone", readOnly: true }, cursor: null, have: held?.id ?? null });
    // Each reconnect starts from an empty doc. Until the relay's sync arrives, an update would replace the cached reader with nothing.
    const update = () => { if (client.synced && readPresence(client.awareness.getStates().values())) script(readScript(doc)); };
    const offSynced = client.onSynced(update);
    const people = () => {
      const entries = [...client.awareness.getStates()];
      // The same pick readPresence makes. A summary held from one sender is never shown for another, so a client that
      // left can't leave its summary behind; the phone asks again instead.
      const host = entries.find(([, s]) => typeof s.doc?.name === "string" && typeof s.user?.name === "string")?.[0];
      const usable = held && held.from === host ? held : null;
      const next = readPresence(entries.map(([, s]) => s), usable);
      // A summary the Mac sent in full always replaces the held one, so a genuine copy overwrites a forged one.
      const sentInFull = host !== undefined && isPhoneProduction(client.awareness.getStates().get(host)?.production);
      if (next?.production && next.productionId && host !== undefined && (sentInFull || held?.id !== next.productionId || held.from !== host)) {
        held = { id: next.productionId, production: next.production, from: host };
        if (client.awareness.getLocalState()?.have !== held.id) client.awareness.setLocalStateField("have", held.id);
      } else if (held && !usable) {
        held = null;
        if (client.awareness.getLocalState()?.have !== null) client.awareness.setLocalStateField("have", null);
      }
      presence(next); update();
    };
    doc.ydoc.on("update", update);
    client.awareness.on("change", people);
    let disposed = false;
    cleanup = () => {
      if (disposed) return;
      disposed = true;
      doc.ydoc.off("update", update); client.awareness.off("change", people); offSynced();
      client.destroy(); doc.ydoc.destroy();
    };
    client.onStatus(s => {
      if (disposed || stopped) return;
      if (s === "connected") attempts = 0;
      status(pair.remembered && s === "reconnecting" && client.reason
        ? "Paired script is not open on the Mac" : states[s]);
      if (stopped || disposed || s !== "reconnecting") return;
      presence(null);
      cleanup?.(); cleanup = undefined;
      // Reopened FDX/Fountain scripts have new Yjs history. A fresh reader avoids merging the old copy into them.
      const wait = Math.min(30000, 500 * 2 ** Math.min(attempts++, 6));
      if (!stopped) timer = setTimeout(start, wait);
    });
  };
  start();
  return () => { stopped = true; clearTimeout(timer); cleanup?.(); };
}
