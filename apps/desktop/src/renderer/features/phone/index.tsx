import * as React from "react";
import type { Invite } from "@screenplay/relay/protocol";
import { app, type Feature } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { desktop } from "../../core/platform.ts";
import { whenStill } from "../../core/when-still.ts";
import { historyId } from "../history/index.tsx";
import { phoneNotesAdded } from "../quick-notes/tray.ts";
import { filePhoneNotes } from "./receipts.ts";
import { phoneDocumentKey, phoneIdentity, watchPhoneDocumentKey } from "./identity.ts";
import { getReader } from "../table-read/index.tsx";
import "../table-read/shared.css";
import type { PhoneInbox, RemoteCommand } from "../../../shared/channels/phone.ts";
import {
    adoptLegacy, attachPublisher, claimKey, confirmStopSharing, disconnectPublisher, getOneOffLink, moveInbox, onPhones, pathKey, rememberProductionBaseline,
    setOneOffLink, setToReview, snapshot, stopSharing, toReview, waitingIn, type Status,
} from "./runtime.ts";

interface ResumeResult { publishers: Invite[]; needsSnapshot?: boolean; shared?: boolean; oneOff?: boolean }

let LazyPhonePanel: React.LazyExoticComponent<React.ComponentType> | null = null;
function PhonePanelLoader() {
    const Panel = (LazyPhonePanel ??= React.lazy(() => import("./panel.tsx")));
    return <React.Suspense fallback={null}><Panel /></React.Suspense>;
}

const openPhone = () => { app.clearToast(REVIEW_NOTICE); app.setFocusMode(false); app.togglePanel("phone", true); };
const REVIEW_NOTICE = "phone.review";

function SharingStatus() {
    const waiting = React.useSyncExternalStore(onPhones, toReview);
    React.useEffect(() => { if (!waiting) app.clearToast(REVIEW_NOTICE); }, [waiting]);
    const [active, setActive] = React.useState(false);
    React.useEffect(() => {
        const refresh = () => {
            void desktop.invoke<Status>("phone:status").then(s => setActive(s.active || s.liveRemembered),
                () => setActive(false));
        };
        refresh();
        return desktop.on("phone:sharing-changed", refresh);
    }, []);
    return active || waiting ? <button className="reader-status-button" onClick={openPhone}>
        {[active ? "● Phone sharing active" : "", waiting ? `${waiting} from iPhone to review` : ""].filter(Boolean).join(" · ")}</button> : null;
}

const feature: Feature = {
    id: "phone",
    status: [{ id: "phone.sharing", order: 91, component: SharingStatus }],
    panels: [{ id: "phone", title: "Phone", side: "right", order: 80, component: PhonePanelLoader }],
    commands: [
        { id: "phone.open", label: "Phone Companion", menu: "Tools", group: "listen", run: openPhone },
        { id: "phone.stop", label: "Stop Phone Link", menu: "Tools", group: "listen", enabled: () => getOneOffLink(), run: async () => { if (await confirmStopSharing()) await stopSharing(); } },
    ],
    activate(a) {
        const watch = () => {
            const session = a.session;
            let disposed = false, lastIdentity = "", resuming = false, queued = false, queuedForce = false, key = "", filing = false, again = false;
            // From the last phone:resume. An edit skipped before it answers is sent once it says something is shared.
            let shared = false, skipped = false;
            // What already waits when the script opens is only counted. Items that arrive later are announced.
            let counted = false;
            const live = () => !disposed && a.session === session;
            const count = (inbox: PhoneInbox[]) => {
                const waiting = waitingIn(inbox, session.readOnly), more = waiting > toReview();
                setToReview(waiting);
                if (counted && more && (a.ui.rightPanel !== "phone" || a.ui.focusMode)) a.toast(
                    `${waiting} ${waiting === 1 ? "item" : "items"} from your iPhone to review.`, "info", REVIEW_NOTICE, { label: "Review", waits: true, run: openPhone });
                counted = true;
            };
            const fileNotes = async (): Promise<void> => {
                if (!key || !live()) return;
                if (filing) { again = true; return; }
                filing = true;
                try {
                    const documentKey = key;
                    const inbox = await desktop.invoke<PhoneInbox[]>("phone:inbox", documentKey);
                    if (!live()) return;
                    const waiting = !counted;
                    count(inbox);
                    if (session.readOnly) return;
                    const added = await filePhoneNotes(session, inbox, live,
                        (id, deviceId) => desktop.invoke("phone:acknowledge", documentKey, id, "accepted", deviceId));
                    if (added && live() && !phoneNotesAdded(waiting)) a.toast(added === 1 ? "Added a note from your iPhone to Notes." : `Added ${added} notes from your iPhone to Notes.`, "success");
                } catch (e) { if (live()) a.toast(errorMessage(e), "error"); }
                finally { filing = false; if (again) { again = false; void fileNotes(); } }
            };
            const resume = async (force = false) => {
                if (disposed || a.session !== session) return;
                // A sharing change during a resume would otherwise be lost, leaving shared and the menu stale.
                if (resuming) { queued = true; queuedForce ||= force; return; }
                const identity = phoneIdentity(session, historyId);
                if (!force && identity === lastIdentity) return;
                lastIdentity = identity; resuming = true;
                try {
                    key = await phoneDocumentKey(session, historyId, pathKey, moveInbox, claimKey, adoptLegacy);
                    if (disposed || a.session !== session) return;
                    void fileNotes();
                    rememberProductionBaseline();
                    // On most opens there's nobody to receive a reading. Ask before compiling
                    // every cue and sending the entire script across the process boundary.
                    const check = await desktop.invoke<ResumeResult>("phone:resume", key);
                    if (!live() || identity !== phoneIdentity(session, historyId)) return;
                    skipped = false;
                    const result = check.needsSnapshot
                        ? await desktop.invoke<ResumeResult>("phone:resume", key, snapshot(false)) : check;
                    if (!disposed && a.session === session) {
                        result.publishers.forEach(attachPublisher);
                        shared = result.shared === true;
                        setOneOffLink(!!result.oneOff);
                        a.refreshMenu();
                        if (shared && skipped) {
                            skipped = false;
                            void desktop.invoke("phone:publish", snapshot(false)).catch(e => a.toast(errorMessage(e), "error"));
                        }
                    }
                } catch (e) { if (!disposed) a.toast(errorMessage(e), "error"); }
                finally {
                    resuming = false;
                    if (queued) {
                        const rerun = queuedForce;
                        queued = queuedForce = false;
                        void resume(rerun);
                    }
                }
            };
            const offKey = watchPhoneDocumentKey(session, historyId, pathKey, moveInbox,
                error => a.toast(errorMessage(error), "error"), claimKey, adoptLegacy);
            const publish = whenStill(() => {
                // Nothing receives it with no link, no remembered iPhone and no iCloud folder.
                if (disposed || a.session !== session) return;
                if (!shared) { skipped = true; return; }
                void desktop.invoke("phone:publish", snapshot(false)).catch(e => a.toast(errorMessage(e), "error"));
            }, 300);
            const offProduction = session.onChange(publish);
            const offState = session.onState(() => { void resume(); });
            const offSharing = desktop.on("phone:sharing-changed", () => { void resume(true); });
            const offInbox = desktop.on("phone:inbox-changed", () => { void fileNotes(); });
            void resume();
            return () => { disposed = true; publish.cancel(); offProduction(); offKey(); offState(); offSharing(); offInbox(); };
        };
        let offIdentity = watch();
        const offSession = a.onSession(() => {
            offIdentity(); disconnectPublisher();
            setOneOffLink(false); setToReview(0); a.refreshMenu();
            const session = a.session;
            void desktop.invoke("phone:detach").then(() => {
                if (a.session === session) offIdentity = watch();
            }, e => a.toast(errorMessage(e), "error"));
        });
        const offCommand = desktop.on("phone:command", (raw) => {
            const command = raw as RemoteCommand, p = getReader();
            if (command === "stop") p.stop();
            else if (command === "pause") p.pause();
            else if (command === "resume") p.resume();
            else if (command === "previous" && p.active) p.next(-1);
            else if (command === "next" && p.active) p.next(1);
        });
        const offTakes = desktop.on("phone:takes-imported", (raw) => {
            const { added, title } = raw as { added: number; title: string };
            a.toast(added ? `Added ${added} ${added === 1 ? "take" : "takes"} to “${title}”.`
                : `Those takes are already in “${title}”.`, "success");
        });
        return () => { offIdentity(); offSession(); offCommand(); offTakes(); };
    },
};

export default feature;
