import { tagDefinitions, productionChanges, revisionState, compileReadPlan, DEFAULT_READ_OPTIONS, NARRATOR, type Paragraph } from "@screenplay/engine";
import type { Invite } from "@screenplay/relay/protocol";
import { collab } from "../collab/index.tsx";
import { publishToPhone } from "./publisher.ts";
import { app } from "../../core/app.ts";
import { desktop, messageBox } from "../../core/platform.ts";
import type { PhoneInbox, PhoneSnapshot, PhoneTailscale } from "../../../shared/channels/phone.ts";

export interface Status {
    addresses: {
        address: string;
        name: string;
        tailscale?: boolean;
        hostname?: string;
    }[];
    remembered: { id: string; name: string; scriptId: string; created: number; lastSeen: number; pairAgain?: boolean; tailscale?: boolean; room?: string }[];
    port: number;
    folderChosen: boolean;
    folderError: string;
    connectionError: string;
    tailscale: PhoneTailscale;
    active: boolean;
    liveRemembered: boolean;
    keepAwake: boolean;
    awake: boolean;
    url: string;
    pairing?: string;
    /** The live link the pairing code is for. */
    room?: string;
    revision: string;
    inbox: PhoneInbox[];
    /** The Safari page's link, "" when the pairing has none, and whether that link is encrypted. */
    urlEncrypted: boolean;
    expiresAt: number | null;
}

export const pathKey = (path: string) => desktop.invoke<string>("phone:path-key", path);
export const moveInbox = (from: string, to: string) => desktop.invoke("phone:move-inbox", from, to);
export const claimKey = (key: string) => desktop.invoke<string>("phone:claim-key", key);
export const adoptLegacy = (legacyKey: string, path: string) => desktop.invoke("phone:adopt-legacy-inbox", legacyKey, path);

let productionSession: typeof app.session | undefined;
let productionSet: string | null = null;
let productionVersion = -1;
let productionResult: ReturnType<typeof productionChanges>;
let productionBaseline: readonly Paragraph[] | undefined;
let productionTags: ReturnType<typeof tagDefinitions> | undefined;

/** A phone paired later still sees which scenes changed since the script opened. */
export function rememberProductionBaseline() {
    const session = app.session, set = revisionState(session.doc).currentSetId;
    if (productionSession !== session || productionSet !== set) {
        productionSession = session; productionSet = set; productionVersion = -1;
        productionBaseline = session.doc.paragraphs();
        productionTags = tagDefinitions(session.script());
    }
}

function production() {
    rememberProductionBaseline();
    const session = app.session;
    if (productionVersion !== session.version) {
        productionResult = productionChanges(session.doc, productionBaseline, productionTags);
        productionVersion = session.version;
    }
    return productionResult;
}

/**
 * Pass flush = false for publishes the writer did not ask for: flushing commits fields still being typed in, and
 * some (a Story Map target) reject a partial value and clear it.
 */
export function snapshot(flush = true): PhoneSnapshot {
    if (flush) app.flushPending();
    const session = app.session;
    const cues = compileReadPlan(session.script(), DEFAULT_READ_OPTIONS);
    return {
        production: production(),
        paragraphs: [...session.doc.paragraphs()],
        title: session.name,
        revision: `${session.id}:${session.version}`,
        cues: cues.map((c) => ({
            id: c.id,
            paragraphId: c.paragraphIds[0] ?? "",
            speaker: c.speaker === NARRATOR ? "Narrator" : c.speaker,
            text: c.text,
            heading: c.sceneHeading ?? "",
        })),
    };
}

export const publishers = new Map<string, () => void>();
export function disconnectPublisher() {
    for (const stop of [...publishers.values()]) stop();
}

// How many iPhones are on each live link now, by its room.
const connected = new Map<string, number>();
let reviewCount = 0;
const phoneListeners = new Set<() => void>();
const phonesChanged = () => { for (const listener of phoneListeners) listener(); };
export function onPhones(listener: () => void): () => void { phoneListeners.add(listener); return () => { phoneListeners.delete(listener); }; }
export const phonesOn = (room: string | undefined): number => room ? connected.get(room) ?? 0 : 0;
/** An editable script files its own notes; a read-only one keeps them for review. */
export const waitingIn = (inbox: readonly PhoneInbox[], readOnly: boolean): number => inbox.filter(item => item.kind !== "note" || readOnly).length;
/** Items in the Review inbox of the script in this window. */
export const toReview = (): number => reviewCount;
export function setToReview(count: number): void { if (count !== reviewCount) { reviewCount = count; phonesChanged(); } }

// The one-off link's room, so Stop sharing leaves remembered iPhones' publishers running.
let oneOffRoom = "";
/** Whether this window has a one-off link, from the last phone:resume. Stop One-Off Phone Link is offered only then. */
let oneOffLink = false;

export function getOneOffRoom(): string { return oneOffRoom; }
export function setOneOffRoom(room: string): void { oneOffRoom = room; }
export function getOneOffLink(): boolean { return oneOffLink; }
export function setOneOffLink(value: boolean): void { oneOffLink = value; }

export function stopSharing() {
    publishers.get(oneOffRoom)?.();
    return desktop.invoke("phone:stop");
}

/** Asks before the pairing link stops working. False when the writer chose Keep. */
export async function confirmStopSharing(): Promise<boolean> {
    const response = await messageBox({
        type: "warning",
        message: "Stop sharing with the phone?",
        detail: "The pairing link stops working. Remembered iPhones stay connected. To remove one, use Revoke beside it.",
        buttons: ["Keep", "Stop Phone Link"],
        defaultId: 0,
        cancelId: 0,
    });
    return response === 1;
}

export function attachPublisher(invite: Invite) {
    if (publishers.has(invite.room)) return;
    const session = app.session;
    const publisher = publishToPhone(invite, session.doc, () => ({
        production: production(),
        name: collab.name,
        title: session.name,
        cursor: app.editor?.getSelection() ?? null,
        writers: collab.state.participants.filter(p => !p.self && !p.readOnly).map(p => p.name),
    }), count => { connected.set(invite.room, count); phonesChanged(); });
    const offPeople = collab.subscribe(publisher.refresh);
    const offDoc = session.onChange(() => publisher.refresh());
    let editor = app.editor;
    let offCursor = editor?.onSelectionChange(publisher.refresh);
    const offApp = app.subscribe(() => {
        if (editor !== app.editor) {
            offCursor?.();
            editor = app.editor;
            offCursor = editor?.onSelectionChange(publisher.refresh);
        }
        publisher.refresh();
    });
    const stop = () => {
        publishers.delete(invite.room);
        if (connected.delete(invite.room)) phonesChanged();
        offApp(); offDoc(); offPeople(); offCursor?.(); publisher.stop();
    };
    publishers.set(invite.room, stop);
    publisher.onStatus((status, reason) => {
        if (status === "ended" || status === "denied" || status === "reconnecting" && reason) stop();
    });
}
