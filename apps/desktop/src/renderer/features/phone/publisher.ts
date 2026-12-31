import { RelayClient, type ConnectionStatus } from "@screenplay/relay/client";
import type { Invite } from "@screenplay/relay/protocol";
import type { ScreenplayDoc, PhoneProduction } from "@screenplay/engine";
import type { Selection } from "../../core/editor-bridge.ts";

export interface PhonePresence {
    production?: PhoneProduction;
    name: string;
    title: string;
    cursor: Selection | null;
    writers: string[];
}

/** The shortest time between two sends of the Mac's presence to the phone, in milliseconds. */
export const PRESENCE_GAP = 200;

/** Names for production summaries: random per publisher, then counted, so two different summaries never share one. */
function productionNames(): (json: string) => string {
    const prefix = Array.from(crypto.getRandomValues(new Uint8Array(8)), byte => byte.toString(16).padStart(2, "0")).join("");
    let last = "", count = 0;
    return json => {
        if (json !== last) { last = json; count++; }
        return `${prefix}-${count}`;
    };
}

// A separate room lets Stop revoke just the phone, even during an existing co-writing session.
export function publishToPhone(invite: Invite, doc: ScreenplayDoc, presence: () => PhonePresence, onPhones?: (count: number) => void) {
    const client = new RelayClient({ ...invite, doc: doc.ydoc });
    const productionId = productionNames();
    // Awareness resends the whole state on every set, so send it only when something the phone reads has changed.
    // The phone follows only the caret, so the selection's far end is left out.
    let sent = "", last = 0, waiting: ReturnType<typeof setTimeout> | undefined;
    // After every (re)connect the first send carries the summary whatever phones say they hold, so a phone's copy is
    // always the Mac's own, even if another client sat in the Mac's place while it was away.
    let fullNext = true;
    const send = () => {
        waiting = undefined;
        const { name, title, cursor, writers, production } = presence();
        // The production summary can be tens of KB. A phone (build 12 on) caches it and names the one it holds in
        // `have`, so it goes only to a phone that lacks it. An older phone names none and gets it every time, as before.
        const id = production === undefined ? undefined : productionId(JSON.stringify(production));
        const phones = [...client.awareness.getStates()].filter(([peer]) => peer !== client.awareness.clientID).map(([, peer]) => peer);
        // With no phone seen yet (it may not have sent its state), send the summary.
        const full = id !== undefined && (fullNext || phones.length === 0 || phones.some(peer => peer?.have !== id));
        const state = {
            user: { name, app: "screenplay-desktop" }, doc: { name: title }, cursor: cursor && { head: cursor.head }, writers,
            ...(full ? { production } : {}), ...(id ? { productionId: id } : {}),
        };
        const next = JSON.stringify(state);
        if (next === sent) return;
        sent = next;
        last = Date.now();
        const forced = full && fullNext;
        fullNext = false;
        client.awareness.setLocalState(state);
        // A summary forced out by a reconnect is dropped again on the next send if the phones already hold it.
        if (forced) refresh();
    };
    // Typing and arrow keys move the caret many times a second, and each send carries everything. The first change
    // goes at once; the ones that follow within PRESENCE_GAP go together when it has passed, with the newest state.
    const refresh = () => {
        if (waiting) return;
        // Never longer than the gap, whatever the clock does.
        const wait = Math.min(PRESENCE_GAP, last + PRESENCE_GAP - Date.now());
        if (wait <= 0) send();
        else waiting = setTimeout(send, wait);
    };
    // A phone that joins, reconnects, or takes in a summary says so in its own state; send again with or without it.
    const peers = ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }) => {
        if ([...added, ...updated, ...removed].some(peer => peer !== client.awareness.clientID)) refresh();
        if (added.length || removed.length) onPhones?.([...client.awareness.getStates().keys()].filter(peer => peer !== client.awareness.clientID).length);
    };
    client.awareness.on("change", peers);
    const offConnected = client.onStatus(status => { if (status === "connected") { fullNext = true; sent = ""; refresh(); } });
    refresh();
    return { refresh, stop: () => { clearTimeout(waiting); offConnected(); client.awareness.off("change", peers); client.destroy(); },
        onStatus: (listener: (status: ConnectionStatus, reason: string) => void) =>
            client.onStatus(status => listener(status, client.reason)),
    };
}
