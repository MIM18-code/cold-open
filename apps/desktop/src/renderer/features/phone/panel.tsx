import { plainText, FDX_STYLE_NAMES, type ElementType, type Paragraph } from "@screenplay/engine";
import { phoneAddress, phoneAddressLabel } from "./address";
import { QRCodeSVG } from "qrcode.react";
import type { Invite } from "@screenplay/relay/protocol";
import { buildTakeContext } from "../dictation/context.ts";
import { DICTATION, type TakeResult, type ProposedElement } from "../../../shared/channels/dictation.ts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { app } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { desktop, messageBox } from "../../core/platform.ts";
import { useSession, useSessionState, useDocVersion } from "../../core/hooks.ts";
import { createRecord } from "../rewrite/records.ts";
import { historyId } from "../history/index.tsx";
import { openAiSetup } from "../assistant/setup.ts";
import { draftElements, isFountainDraft, rawActionElements } from "./draft.ts";
import { acceptPhoneRecord, filePhoneNotes, phoneAttachment, phoneSceneAttachment } from "./receipts.ts";
import { checklistOpen, setupChecklist } from "./checklist.ts";
import "./phone.css";
import { phoneDocumentKey, phoneIdentity } from "./identity.ts";
import { CHANNELS } from "../../../shared/api.ts";
import { phoneReceiptKey, type PhoneInbox } from "../../../shared/channels/phone.ts";
import {
    adoptLegacy, attachPublisher, claimKey, confirmStopSharing, getOneOffRoom, moveInbox, pathKey, publishers,
    setOneOffRoom, snapshot, type Status,
} from "./runtime.ts";

const elementLabel = (type: string) => FDX_STYLE_NAMES[type as ElementType] ?? type;
// Stop auto-retrying DICTATION.format across panel reopens once the Mac reports no formatter is configured.
let formatterSetupPaused = false;
let formatterSetupMessage = "";

export function PhonePanel() {
    const session = useSession(), version = useDocVersion();
    useSessionState();
    const [resolvedKey, setResolvedKey] = useState<{ identity: string; key: string } | null>(null);
    const [status, setStatus] = useState<Status | null>(null);
    const [address, setAddress] = useState("");
    const [busy, setBusy] = useState(false);
    const [startingMode, setStartingMode] = useState<null | "tailscale" | "lan">(null);
    const [formatted, setFormatted] = useState<Record<string, ProposedElement[]>>({});
    const [formatterMissing, setFormatterMissing] = useState(() => formatterSetupPaused);
    const [formatErrors, setFormatErrors] = useState<Record<string, { message: string; needsSetup?: boolean }>>({});
    const [sceneDestinations, setSceneDestinations] = useState<Record<string, string>>({});
    const attempted = useRef(new Set<string>());
    const [error, setError] = useState<{ message: string; section: "top" | "pairing" | "devices" | "inbox" } | null>(null);
    const fail = (section: "top" | "pairing" | "devices" | "inbox", e: unknown) => setError({ section, message: errorMessage(e) });
    const errorSection = (channel: string): "top" | "pairing" | "devices" | "inbox" =>
        channel === "phone:set-keep-awake" ? "top"
            : channel === "phone:revoke" || channel === "phone:choose-folder" ? "devices"
                : channel === "phone:clear-old-inboxes" || channel === "phone:acknowledge" ? "inbox"
                    : "pairing";
    const [notesUnfiled, setNotesUnfiled] = useState(false);
    const identity = phoneIdentity(session, historyId);
    const documentId = resolvedKey?.identity === identity ? resolvedKey.key : null;
    const isCurrent = () => app.session === session && identity === phoneIdentity(session, historyId);
    const [remember, setRemember] = useState(false);
    const [port, setPort] = useState("4456");
    const [safari, setSafari] = useState(false);
    const checkAgainRef = useRef<HTMLButtonElement>(null);
    const wasChecklistOpen = useRef<boolean | null>(null);
    const refocusCheckAgain = useRef(false);
    const refresh = async (recheck = false) => {
        try {
            if (!documentId) return;
            let next = await desktop.invoke<Status>("phone:status", documentId, recheck);
            if (!isCurrent()) return;
            let unfiled = false;
            try {
                if (!session.readOnly && next.inbox.some(i => i.kind === "note")
                    && await filePhoneNotes(session, next.inbox, isCurrent,
                        (id, deviceId) => desktop.invoke("phone:acknowledge", documentId, id, "accepted", deviceId))) {
                    app.toast("Added notes from your iPhone to Notes.", "success");
                    next = await desktop.invoke<Status>("phone:status", documentId, false);
                    if (!isCurrent()) return;
                }
            } catch (e) {
                // Notes that can't be filed (a full script, say) stay listed below, where they can be discarded.
                fail("inbox", e); unfiled = true;
            }
            setNotesUnfiled(unfiled);
            setStatus(next);
            setPort(String(next.port));
            // A stopped Tailscale drops out of the list, so keep the choice only while it is still offered. Home Wi-Fi
            // comes first: a Tailscale pairing only works on an iPhone that has Tailscale, so the writer picks it.
            setAddress(a => phoneAddress(a, next.addresses));
        } catch (e) {
            fail("top", e);
        }
    };
    useEffect(() => {
        let cancelled = false;
        setStatus(null);
        setSceneDestinations({});
        void phoneDocumentKey(session, historyId, pathKey, moveInbox, claimKey, adoptLegacy).then(key => {
            if (!cancelled) setResolvedKey({ identity, key });
        }, e => { if (!cancelled) fail("top", e); });
        return () => { cancelled = true; };
    }, [session, identity]);
    useEffect(() => {
        if (documentId) void refresh();
        const offInbox = desktop.on("phone:inbox-changed", () => void refresh());
        const offSharing = desktop.on("phone:sharing-changed", () => void refresh());
        return () => {
            offInbox();
            offSharing();
        };
    }, [session, documentId]);
    const run = async (channel: string, ...args: unknown[]): Promise<boolean> => {
        setBusy(true);
        setError(null);
        try {
            if (channel === "phone:stop") publishers.get(getOneOffRoom())?.();
            const result = await desktop.invoke<{ publisher?: Invite; expiresAt?: number | null } | null>(channel, ...args);
            if (channel === "phone:start" && result?.publisher && isCurrent()) {
                if (result.expiresAt) setOneOffRoom(result.publisher.room);
                attachPublisher(result.publisher);
            }
            await refresh();
            return true;
        } catch (e) {
            fail(errorSection(channel), e);
            return false;
        } finally {
            setBusy(false);
        }
    };
    const format = async (item: PhoneInbox) => {
        const key = phoneReceiptKey(item);
        setBusy(true);
        setError(null);
        try {
            const take = await desktop.invoke<TakeResult>(DICTATION.format, {
                takeId: Date.now(), text: item.text, extractCommands: false,
                context: buildTakeContext(session.script(), item.paragraphId),
            });
            if (take.needsFormatterSetup) {
                const message = take.error || "No formatting model is set up on this computer.";
                formatterSetupPaused = true;
                formatterSetupMessage = message;
                if (isCurrent()) {
                    setFormatterMissing(true);
                    setFormatErrors(prev => ({ ...prev, [key]: { message, needsSetup: true } }));
                }
                return;
            }
            if (take.error || !take.elements.length) {
                const message = take.error || "No formatted elements returned.";
                if (isCurrent()) setFormatErrors(prev => ({ ...prev, [key]: { message } }));
                return;
            }
            formatterSetupPaused = false;
            formatterSetupMessage = "";
            if (isCurrent()) {
                setFormatterMissing(false);
                setFormatErrors(prev => {
                    if (!(key in prev)) return prev;
                    const next = { ...prev };
                    delete next[key];
                    return next;
                });
                setFormatted(f => ({ ...f, [key]: take.elements }));
            }
        } catch (e) {
            if (isCurrent()) setFormatErrors(prev => ({ ...prev, [key]: { message: errorMessage(e) } }));
        }
        finally { setBusy(false); }
    };
    useEffect(() => {
        if (busy || !documentId || !isCurrent() || session.readOnly || formatterSetupPaused) return;
        const item = status?.inbox.find(i => (i.kind === "dictation" || (i.kind.startsWith("scene-") && !isFountainDraft(i))) && !i.cueId
            && !attempted.current.has(documentId + ":" + phoneReceiptKey(i)));
        if (!item) return;
        attempted.current.add(documentId + ":" + phoneReceiptKey(item));
        void format(item);
    }, [status, busy, session, documentId]);

    const accept = async (item: PhoneInbox, options: { atCursor?: boolean; mode?: "default" | "raw" | "cuts" } = {}) => {
        const { atCursor = false, mode = "default" } = options;
        setError(null);
        try {
            if (!isCurrent() || session.readOnly || !documentId)
                throw new Error("Choose an editable script first.");
            app.flushPending();
            const key = phoneReceiptKey(item);
            const cursor = atCursor ? app.editor?.getSelection()?.head ?? app.editor?.currentParagraphId() : undefined;
            if (atCursor && !cursor) throw new Error("Place the cursor in the script first.");
            const attachment = { paragraphId: item.paragraphId, sourceText: item.sourceText ?? "",
                cursor: typeof cursor === "string" ? { paragraphId: cursor, offset: 0 } : cursor ?? undefined };
            if (item.kind.startsWith("scene-")) {
                const fountain = isFountainDraft(item);
                const sceneParagraphId = sceneDestinations[key] || item.paragraphId;
                if (mode === "cuts") {
                    const elements = formatted[key] ?? (fountain ? draftElements(item.text) : rawActionElements(item.text));
                    const record = createRecord("cut", "Phone dictation to review", item.text, {
                        paragraphs: elements.map(e => ({ id: "", type: e.type, runs: [{ text: e.text }] } as Paragraph)),
                    });
                    const hasScene = item.kind === "scene-after" && !!phoneSceneAttachment(session.doc, sceneParagraphId);
                    await acceptPhoneRecord(session, key, record, isCurrent,
                        hasScene ? { ...attachment, paragraphId: sceneParagraphId, scene: "after" } : undefined);
                    await desktop.invoke("phone:acknowledge", documentId, item.id, "accepted", item.deviceId);
                    await refresh();
                    app.toast("Saved to Cuts for review and insertion. The script text is unchanged.", "success");
                    return;
                }
                const elements = fountain
                    ? draftElements(item.text)
                    : mode === "raw"
                        ? rawActionElements(item.text)
                        : formatted[key];
                if (!elements?.length) throw new Error("Format this suggestion before accepting it.");
                const record = createRecord("cut", fountain ? "Phone draft" : "Phone scene suggestion", item.text, {
                    paragraphs: elements.map(e => ({ id: "", type: e.type, runs: [{ text: e.text }] } as Paragraph)),
                });
                await acceptPhoneRecord(session, key, record, isCurrent, {
                    ...attachment, paragraphId: sceneParagraphId,
                    elements, scene: item.kind === "scene-end" ? "end" : "after",
                });
                await desktop.invoke("phone:acknowledge", documentId, item.id, "accepted", item.deviceId);
                await refresh();
                app.toast(mode === "raw"
                    ? "Raw text inserted into the script."
                    : item.kind === "scene-end"
                        ? "Scene inserted at the end of the script."
                        : "Scene inserted after the selected scene.", "success");
                return;
            }
            if (item.kind === "draft") {
                const elements = draftElements(item.text);
                const record = createRecord("cut", "Phone draft", item.text, {
                    paragraphs: elements.map(e => ({ id: "", type: e.type, runs: [{ text: e.text }] })),
                });
                await acceptPhoneRecord(session, key, record, isCurrent, { ...attachment, elements });
                await desktop.invoke("phone:acknowledge", documentId, item.id, "accepted", item.deviceId);
                await refresh();
                app.toast("Draft inserted after the attached passage.", "success");
                return;
            }
            const text = item.text;
            const record = item.kind === "bookmark"
                ? createRecord("bookmark", text.slice(0, 160), text)
                : item.kind === "note"
                    ? createRecord("note", "Phone note", text, { author: "Phone" })
                    : createRecord("cut", "Phone dictation to review", text, {
                        paragraphs: (formatted[key] ?? rawActionElements(text))
                            .map(e => ({ id: "", type: e.type, runs: [{ text: e.text }] } as Paragraph)),
                    });
            await acceptPhoneRecord(session, key, record, isCurrent, attachment);
            await desktop.invoke("phone:acknowledge", documentId, item.id, "accepted", item.deviceId);
            await refresh();
            const destination = item.kind === "bookmark" ? "as a project bookmark"
                : item.kind === "note" ? "in project notes" : "to Cuts for review and insertion";
            app.toast(`Saved ${destination}. The script text is unchanged.`, "success");
        }
        catch (e) {
            fail("inbox", e);
        }
    };
    const stop = async () => {
        if (!await confirmStopSharing()) return;
        await run("phone:stop");
    };
    const revoke = async (device: { id: string; name: string }) => {
        const response = await messageBox({ type: "warning", message: `Revoke “${device.name}”?`, detail: "This iPhone is disconnected and must be paired again.", buttons: ["Keep", "Revoke"], defaultId: 0, cancelId: 0 });
        if (response !== 1) return;
        await run("phone:revoke", device.id);
    };
    const discardItem = async (item: { id: string; kind: string; deviceId?: string }) => {
        const draft = item.kind === "draft";
        const response = await messageBox({ type: "warning", message: draft ? "Ignore this draft?" : "Discard this inbox item?", detail: "It leaves this inbox and cannot be reviewed here again.", buttons: ["Keep", draft ? "Ignore" : "Discard"], defaultId: 0, cancelId: 0 });
        if (response !== 1) return;
        await run("phone:acknowledge", documentId, item.id, "ignored", item.deviceId);
    };
    const rememberedDevices = status?.remembered.filter(d => d.scriptId === documentId) ?? [];
    const inboxItems = status?.inbox.filter(item => item.kind !== "note" || session.readOnly || notesUnfiled) ?? [];
    const tail = status?.addresses.find(a => a.address === address)?.tailscale;
    const savedScript = Boolean(session.path);
    const rememberBlocked = remember && !savedScript;
    const startPairing = async () => {
        setStartingMode(tail ? "tailscale" : "lan");
        try {
            await run("phone:start", address, snapshot(), documentId, remember, safari && !tail && !remember);
        } finally {
            setStartingMode(null);
        }
    };
    const steps = status && setupChecklist({ tailscale: status.tailscale, remembered: status.remembered,
      showing: !status.active ? undefined : status.expiresAt ? "one-off" : "remembered",
      folderChosen: status.folderChosen });
    const setupOpen = !!(status && steps && checklistOpen(steps, status.active && !!status.pairing && status.urlEncrypted));
    // Opening the folded checklist swaps <details> for <section>, which unmounts Check again; preserve keyboard focus across it.
    if (wasChecklistOpen.current === false && setupOpen && checkAgainRef.current && document.activeElement === checkAgainRef.current) {
      refocusCheckAgain.current = true;
    }
    useLayoutEffect(() => {
      if (refocusCheckAgain.current && setupOpen) checkAgainRef.current?.focus();
      refocusCheckAgain.current = false;
      wasChecklistOpen.current = status && steps ? setupOpen : null;
    }, [setupOpen, !!status]);
    const setupBody = steps && <>
      <div className="phone-setup-head"><h3>Use from anywhere</h3>
        <button ref={checkAgainRef} className="button" disabled={busy} onClick={() => void refresh(true)}>Check again</button></div>
      <p className="phone-note">Skip this if you only use the iPhone at home. Away from home, the iPhone reaches this Mac through Tailscale,
        a separate app that privately links your own devices over the internet.</p>
      <ol className="setup-steps">
        {steps.map(step => <li key={step.id}
            className={step.done ? "done" : step.optional ? "optional" : "todo"}>
          <span className="setup-mark" role="img" aria-label={step.done ? "Done" : step.optional ? "Optional" : "To do"} />
          <div>
            <div className="setup-title">{step.title}</div>
            {!step.done && <div className="setup-detail">{step.detail}</div>}
            {!step.done && step.action && <button className="button"
              onClick={() => void desktop.invoke(CHANNELS.openExternal, step.action?.url)}>{step.action.label}</button>}
          </div>
        </li>)}
      </ol>
      <p className="phone-note">While you are away, this Mac has to stay awake, with Tailscale connected and Cold Open and
        this script open. Keep this Mac awake, below, stops it going to sleep on its own. If the iPhone can’t reach the Mac, what you write
        waits on it and sends once it can.</p>
    </>;
    return <section className="roadmap-dialog phone-panel" aria-label="Phone companion">
    <div className="panel-header"><h2>Phone companion</h2></div>
    <p className="phone-lede">Read the script on your iPhone, and write, dictate or leave notes. Notes go straight into Notes. Writing and dictation arrive here for you to accept or ignore.</p>
    {error?.section === "top" && <p role="alert">{error.message}</p>}
    {desktop.platform !== "win32" && status && steps && (setupOpen ? <section className="phone-setup" aria-label="Use from anywhere">
      {setupBody}
    </section> : <details className="phone-setup phone-setup-fold" aria-label="Use from anywhere">
      <summary><strong>Use from anywhere</strong> <span>To use the iPhone away from home. Not needed at home.</span></summary>
      {setupBody}
    </details>)}
    {status && <>
      <label className="field"><span><input type="checkbox" aria-label={desktop.platform === "win32" ? "Keep this PC awake while it shares with an iPhone" : "Keep this Mac awake while it shares with an iPhone"}
        checked={status.keepAwake} disabled={busy} onChange={e => void run("phone:set-keep-awake", e.target.checked)} /> Keep this {desktop.platform === "win32" ? "PC" : "Mac"} awake while it shares with an iPhone</span></label>
      <p className="phone-note">The screen can still turn off and lock. Leave the laptop open and plugged in while sharing.</p>
      {status.keepAwake && status.awake && <p className="phone-note">Keeping this computer awake now.</p>}
    </>}
    {!status?.active ? <>
      <label className="field"><span>Connect through</span>
        <select aria-label="Phone network address" value={address} onChange={e => setAddress(e.target.value)}>
          {status?.addresses.map(a => <option key={a.address} value={a.address}>
            {phoneAddressLabel(a, status.addresses)}</option>)}
        </select>
      </label>
      <p className="phone-note">{tail ? "Encrypted automatically. Works at home and away, as long as Tailscale is connected on this Mac and the iPhone, on the same account."
        : "Encrypted automatically. No setup needed. Works only while the iPhone is on the same network as this computer."}</p>
      <label className="field"><span><input type="checkbox" aria-label="Remember this iPhone"
        checked={remember} onChange={e => setRemember(e.target.checked)} /> Remember this iPhone</span></label>
      <p className={rememberBlocked ? "phone-hint-warn" : "phone-note"}>
        {remember
          ? savedScript
            ? "Follows this saved script until revoked."
            : "Save this script first to remember this iPhone."
          : "One-off pairing expires after two hours."}
      </p>
      <details className="phone-advanced"><summary>Advanced</summary>
        {!tail && <>
          <label className="field"><span><input type="checkbox" aria-label="Also make a Safari link, not encrypted"
            checked={safari && !remember} disabled={remember} onChange={e => setSafari(e.target.checked)} /> Also make a Safari link (not encrypted)</span></label>
          <small>{remember ? "Only for one-off pairing." : "For the table-read page in Safari. Anyone on this Wi-Fi could read what that page shows and sends. The iPhone app stays encrypted."}</small>
        </>}
        <label className="field"><span>Remembered phone port</span><input aria-label="Remembered phone port"
          type="number" min={1024} max={65535} value={port} onChange={e => setPort(e.target.value)} /></label>
        <button className="button" disabled={busy || !!status?.remembered.length} onClick={async () => {
          setError(null);
          const value = Number(port);
          if (!Number.isInteger(value) || value < 1024 || value > 65535) {
            fail("pairing", "Choose a port from 1024 to 65535."); return;
          }
          await run("phone:set-port", value);
        }}>Save phone port</button>
        <small>The network port remembered iPhones connect to. Change it only if another program uses {status?.port ?? 4456}, and before remembering an iPhone.</small>
      </details>
      <button className="button primary" disabled={busy || !address || !documentId || rememberBlocked}
        onClick={() => void startPairing()}>
        {startingMode === "tailscale" ? "Preparing Tailscale certificate…"
          : startingMode === "lan" ? "Starting phone pairing…"
          : "Start phone pairing…"}
      </button>
      {startingMode === "tailscale" && <p className="phone-note" role="status">Preparing Tailscale certificate… This can take a few seconds.</p>}
      {startingMode === "lan" && <p className="phone-note" role="status">Starting phone pairing…</p>}
      {status && !status.addresses.length && <p>Connect to a private network first.</p>}
    </> : <>
      {status.pairing && <figure>
        <QRCodeSVG value={status.pairing} size={220} marginSize={4} title="Private Cold Open phone pairing code" />
        <figcaption>Scan in Cold Open on your iPhone for the live script. If the iPhone won’t accept the code, update Cold Open on it.</figcaption>
        <button className="button" onClick={() => void run("phone:copy-link", "remote").then(ok => { if (ok) app.toast("App pairing code copied.", "success"); })}>Copy app pairing code</button>
      </figure>}
      <p>{status.url && !status.urlEncrypted ? "App link encrypted." : "Encrypted."}{status.expiresAt ? ` Expires ${new Date(status.expiresAt).toLocaleTimeString()}.` : " Remembered until revoked."}</p>
      {status.url && <>
        <label className="field"><span>{status.urlEncrypted ? "Safari link" : "Safari link (not encrypted)"}</span>
          <input aria-label="Private phone pairing link" readOnly value={status.url} /></label>
        <button className="button" onClick={() => void run("phone:copy-link").then(ok => { if (ok) app.toast("Safari link copied.", "success"); })}>Copy Safari link</button>
      </>}
      {!!status.expiresAt && <button className="button" onClick={() => void stop()}>Stop sharing / revoke link</button>}
      {!status.expiresAt && <button className="button" disabled={busy}
        onClick={() => void run("phone:new-pairing")}>Pair another iPhone</button>}
      {status.url && <>
        <p>{status.revision === `${session.id}:${version}` ? "The Safari table read has the current draft."
          : "The Safari table read has an older draft. The app follows the live screenplay."}</p>
        <button className="button" disabled={busy} onClick={() => void run("phone:publish", snapshot())}>
          Publish current draft to Safari
        </button>
      </>}
    </>}
    {error?.section === "pairing" && <p role="alert">{error.message}</p>}
    <h3>Remembered iPhones</h3>
    {status && !rememberedDevices.length && <p className="empty-note">No remembered iPhones for this script.</p>}
    {rememberedDevices.map(device => <article key={device.id}>
      <strong>{device.name}</strong> <small>{device.tailscale ? "Tailscale" : "Home Wi-Fi"}</small>
      <p>Paired {new Date(device.created).toLocaleString()}. {device.pairAgain
        ? "Paired with an earlier version, so it no longer connects. Pair this iPhone again, then revoke this entry."
        : device.lastSeen ? `Last seen ${new Date(device.lastSeen).toLocaleString()}.` : "Waiting for the iPhone."}</p>
      <button className="button" disabled={busy} onClick={() => void revoke(device)}>Revoke {device.name}</button>
    </article>)}
    <p>A remembered iPhone follows the script it was paired to. If that script is closed, it keeps queueing.
      Revoking closes its connections immediately.</p>
    <button className="button" disabled={busy} onClick={() => void run("phone:choose-folder")}>
      {status?.folderChosen ? "Change iCloud Drive fallback folder…" : "Choose iCloud Drive fallback folder…"}
    </button>
    <p>Pick the same folder in the iPhone’s Status screen. Items arrive here for review.
      Accepted and Ignored return to the phone when the live link reconnects.</p>
    {error?.section === "devices" && <p role="alert">{error.message}</p>}
    {status?.folderError && <p role="alert">{status.folderError}</p>}
    {status?.connectionError && <p role="alert">{status.connectionError}</p>}
    <p>Opening another document ends a one-off link. A remembered iPhone resumes when its saved script is open.</p>
    <h3>Review inbox</h3>
    <button className="button" disabled={busy || !documentId}
      onClick={() => void run("phone:clear-old-inboxes", documentId)}>Clear inboxes for other scripts…</button>
    {error?.section === "inbox" && <p role="alert">{error.message}</p>}
    {status && !inboxItems.length && <p className="empty-note">No items waiting for review. Writing and dictation sent from your iPhone appear here.</p>}
    {inboxItems.map(item => {
      const key = phoneReceiptKey(item);
      const isScene = item.kind.startsWith("scene-");
      const fountain = isFountainDraft(item);
      const needsAiFormat = item.kind === "dictation" || (isScene && !fountain);
      const itemFormatted = formatted[key];
      const itemFormatError = formatErrors[key];
      const showSetup = Boolean(itemFormatError?.needsSetup || (needsAiFormat && !itemFormatted && formatterMissing));
      const sceneReady = item.kind === "scene-end"
        || !!phoneSceneAttachment(session.doc, sceneDestinations[key] || item.paragraphId);
      const passageReady = isScene || !!phoneAttachment(session.doc, { paragraphId: item.paragraphId, sourceText: item.sourceText ?? "" });
      const fountainElements = fountain ? draftElements(item.text) : null;
      return <article key={key}>
      <strong>{isScene ? (fountain ? "Phone scene" : "Scene suggestion") : item.kind === "bookmark" ? "Phone bookmark" : item.kind === "note" ? "Phone note" : item.kind === "draft" ? "Phone draft" : "Rough dictation"}</strong>
      <small>{new Date(item.created).toLocaleString()}</small>
      {!isScene && item.sourceText && <p className="phone-note">{item.kind === "draft" ? "After: " : "Attached to: "}{item.sourceText.length > 120 ? `${item.sourceText.slice(0, 120).trimEnd()}…` : item.sourceText}</p>}
      {!fountain && <p style={{ whiteSpace: "pre-wrap" }}>{item.text}</p>}
      {fountainElements && fountainElements.map((e, i) =>
        <p key={i}><small>{elementLabel(e.type)}</small> {e.text}</p>)}
      {needsAiFormat && <>
        {itemFormatted?.map((e, i) => <p key={i}><small>{elementLabel(e.type)}</small> {e.text}</p>)}
        {!itemFormatted && (itemFormatError || formatterMissing) && <p className="phone-hint-warn" role="alert">
          {itemFormatError?.message || formatterSetupMessage || "No formatting model is set up on this computer."}
        </p>}
        {item.kind === "dictation" && !itemFormatted && <p className="phone-note">
          Save to Cuts for review works right away without formatting.
        </p>}
        <div className="phone-actions">
          <button className="button" disabled={busy} onClick={() => void format(item)}>
            {itemFormatted ? "Format again" : itemFormatError || formatterMissing ? "Retry formatting" : "Format for review"}
          </button>
          {showSetup && <button className="button" onClick={openAiSetup}>Set up formatter…</button>}
        </div>
      </>}
      {item.kind === "draft" && <p>Accept inserts after the attached passage.</p>}
      {isScene && <p>{item.kind === "scene-end" ? "At the end of the script." : `After ${item.sourceText || "the captured scene"}.`}</p>}
      {item.kind === "scene-after" && !phoneSceneAttachment(session.doc, item.paragraphId) && <label className="field">
        <span>The destination scene was removed.</span>
        <select aria-label="Scene suggestion destination" disabled={session.readOnly || busy} value={sceneDestinations[key] ?? ""}
          onChange={e => setSceneDestinations(old => ({ ...old, [key]: e.target.value }))}>
          <option value="">Choose a scene…</option>
          {session.doc.paragraphs().filter(p => p.type === "sceneHeading").map((p, i) =>
            <option key={p.id} value={p.id}>{p.sceneNumber ?? i + 1}. {plainText(p.runs)}</option>)}
        </select>
      </label>}
      <div className="phone-actions">
        {(!isScene || fountain || itemFormatted) && <button className="button" disabled={session.readOnly || busy || (isScene ? !sceneReady : !passageReady)} onClick={() => void accept(item)}>
          {isScene ? "Accept scene" : item.kind === "bookmark" ? "Accept bookmark" : item.kind === "note" ? "Accept as project note" : item.kind === "draft" ? "Accept draft" : "Save to Cuts for review"}
        </button>}
        {isScene && !fountain && !itemFormatted && <>
          <button className="button" disabled={session.readOnly || busy || !sceneReady} onClick={() => void accept(item, { mode: "raw" })}>
            Insert raw text
          </button>
          <button className="button" disabled={session.readOnly || busy} onClick={() => void accept(item, { mode: "cuts" })}>
            Save to Cuts
          </button>
        </>}
        {!isScene && !passageReady &&
          <button className="button" disabled={session.readOnly || busy} onClick={() => void accept(item, { atCursor: true })}>
            {item.kind === "draft" ? "Insert draft at cursor" : item.kind === "bookmark" ? "Save bookmark at cursor" : item.kind === "note" ? "Save note at cursor" : "Save to Cuts at cursor"}
          </button>}
        <button className="button"
          onClick={() => void discardItem(item)}>
          {item.kind === "draft" ? "Ignore draft" : "Discard inbox item"}
        </button>
      </div>
    </article>;
    })}
    <p>Items wait here until you accept or discard them, even after sharing stops.
      Saved scripts keep their inbox when you reopen the file; untitled scripts keep theirs for this session.
      If the attached passage changed, Accept is disabled and you can place the item at the cursor instead.</p>
    <button className="button" onClick={() => void refresh()}>Refresh connection</button>
  </section>;
}

export default PhonePanel;
