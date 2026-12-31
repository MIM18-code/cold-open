// Live co-writing (share, join, presence) and folder sync through iCloud Drive or Dropbox.
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

import { parseInvite } from "@screenplay/relay/protocol";
import walkthrough from "../../../../../../docs/guide/videos/cowriting-tailscale.mp4?url";
import { app, type Feature, type ModalProps } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useSessionState, useSetting } from "../../core/hooks.ts";
import { isDesktop, messageBox } from "../../core/platform.ts";
import { CollabController, INCOMPLETE, NAME_SETTING, RELAY_SETTING, type CollabState } from "./controller.ts";
import "./collab.css";

export const collab = new CollabController(app);

function useCollab(): CollabState {
  return useSyncExternalStore((onChange) => collab.subscribe(onChange), () => collab.state);
}

const STATUS_LABEL: Record<CollabState["status"], string> = {
  idle: "Not shared",
  connecting: "Connecting",
  connected: "Connected",
  reconnecting: "Reconnecting",
  denied: "Refused",
  ended: "Ended",
  stopped: "Stopped",
};

function sessionStatus(state: CollabState): string {
  if (state.incomplete) return "Script incomplete";
  // The host connects to its own relay before anyone else joins.
  if (state.mode === "host" && state.status === "connected" && !state.participants.some((person) => !person.self))
    return "Waiting for a co-writer";
  return STATUS_LABEL[state.status];
}

async function copyText(text: string, what: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // The async clipboard needs window focus; fall back to the old copy command.
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    const copied = document.execCommand("copy");
    area.remove();
    if (!copied) {
      app.toast("Select the invite text and copy it manually.", "error");
      return;
    }
  }
  app.toast(`${what} copied`, "success");
}

function run(task: () => Promise<unknown>): void {
  task().catch((error) => app.toast(errorMessage(error), "error"));
}

async function copyBacklotInvite() {
  await copyText(await collab.backlotInvite(), "Backlot invite");
}

function InviteField({ label, value, className, note }: { label: string; value: string; className: string; note: string }) {
  return (
    <div className="collab-invite">
      <div className="collab-invite-label">{label}</div>
      <div className="collab-invite-row">
        <input className={`input ${className}`} readOnly value={value} aria-label={label} onFocus={(event) => event.target.select()} />
        <button className="button" aria-label={`Copy ${label.toLowerCase()}`} onClick={() => void copyText(value, label)}>Copy</button>
      </div>
      <div className="collab-note">{note}</div>
    </div>
  );
}

const MACHINES = "https://console.tailscale.com/admin/machines";

function SetupVideo() {
  const player = useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const video = player.current!;
    video.focus();
    // app:// serves whole files. A local blob lets the player seek without requesting byte ranges.
    const controller = new AbortController();
    let url: string | undefined;
    void fetch(walkthrough, { signal: controller.signal }).then(async (response) => {
      if (!response.ok) throw new Error(response.statusText);
      const clip = await response.blob();
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(clip);
      video.src = url;
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => {
      controller.abort();
      video.pause();
      if (url) URL.revokeObjectURL(url);
    };
  }, []);
  return (
    <div className="collab-video">
      {failed ? <p role="alert">The video couldn’t play. Follow the steps below.</p> :
        <video ref={player} controls playsInline muted autoPlay tabIndex={0}
          aria-label="Co-writing over Tailscale, with on-screen instructions" onError={() => setFailed(true)} />}
      <details open={failed || undefined}>
        <summary tabIndex={0}>Written steps</summary>
        <ol className="collab-steps">
          <li>Both writers install Tailscale, sign in with their own accounts and turn it on.</li>
          <li>The writer with the script chooses <strong>File &gt; Share for Co-writing</strong>, then <strong>In a different location</strong>.</li>
          <li>If the other writer already has access to this Mac through Tailscale, skip to the Cold Open invite. Otherwise, find this Mac on <a href={MACHINES} target="_blank" rel="noreferrer">Tailscale Machines</a>. Open its three-dot menu and choose <strong>Share</strong>. On the <strong>Copy invite link</strong> tab, click <strong>Copy share link</strong>.</li>
          <li>Send that link privately. The other writer opens it in a browser and accepts.</li>
          <li>Back in Cold Open, send the <strong>Editing invite</strong>. The other writer pastes it into <strong>File &gt; Join Co-writing Session…</strong> and clicks <strong>Join</strong>.</li>
          <li>Both names appear in the Co-writing panel.</li>
        </ol>
      </details>
    </div>
  );
}

function RemoteSetup({ tailscale }: { tailscale: CollabState["tailscale"] }) {
  const [checking, setChecking] = useState(false);
  async function recheck() {
    setChecking(true);
    try { await collab.recheckNetwork(); }
    finally { setChecking(false); }
  }
  return (
    <div className="collab-remote">
      <button type="button" className="button collab-watch" onClick={() => app.openModal("collab.setupVideo")}>
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path fill="currentColor" d="M2 1v10l9-5Z" /></svg>
        Watch setup (0:48)
      </button>
      <p>Both writers <a href="https://tailscale.com/download/mac" target="_blank" rel="noreferrer">install Tailscale</a>, sign in with separate accounts and turn it on.</p>
      {tailscale ? <p className="collab-note" role="status">Tailscale is on for this Mac.</p> :
        <button className="button" disabled={checking} onClick={() => run(recheck)}>{checking ? "Checking…" : "Check Tailscale on this Mac"}</button>}
      <h3>1. Send the Tailscale link</h3>
      <p className="collab-note">If your co-writer already has access to this Mac through Tailscale, skip to step 2.</p>
      <p>Open <a href={MACHINES} target="_blank" rel="noreferrer">Tailscale Machines</a>. Find this Mac{tailscale && <> by its address <strong>{tailscale.address.split(":")[0]}</strong></>}. Click the three dots next to it and choose <strong>Share</strong>.</p>
      <p>On the <strong>Copy invite link</strong> tab, leave <strong>Reusable link</strong> off. Click <strong>Copy share link</strong> and send it privately to your co-writer.</p>
      <p className="collab-note">Only share with someone you trust. They may be able to reach other services on this Mac.</p>
      <p><strong>Your co-writer</strong> opens the link in a browser and accepts it to connect to this Mac.</p>
      <h3>2. Send the Cold Open invite</h3>
      {tailscale ? <p>Copy the <strong>Editing invite</strong> below and send it privately. Your co-writer opens it in Cold Open and clicks <strong>Join</strong>. If the link won’t open, they can paste it into <strong>File &gt; Join Co-writing Session…</strong></p> :
        <p>Once Tailscale is on, click <strong>Check Tailscale on this Mac</strong> above to see the script invites.</p>}
    </div>
  );
}

function HostInvites({ state }: { state: CollabState }) {
  const invites = collab.selectedInvites;
  const relay = state.inviteRoute === "relay";
  return (
    <section className="collab-section">
      {relay ? <h3>Share through your team's relay</h3> :
        <fieldset className="collab-location">
          <legend>Where is your co-writer?</legend>
          <label><input type="radio" name="invite-location" checked={state.inviteRoute === "remote"} onChange={() => collab.chooseRoute("remote")} /> In a different location (over the internet)</label>
          <label><input type="radio" name="invite-location" disabled={!state.lan && !!state.tailscale} checked={state.inviteRoute === "lan"} onChange={() => collab.chooseRoute("lan")} /> {state.lan || state.tailscale ? "On the same Wi-Fi or local network" : "On this Mac only"}</label>
        </fieldset>}
      {state.inviteRoute === "remote" && <RemoteSetup tailscale={state.tailscale} />}
      {state.inviteRoute && state.status !== "connected" && <p className="collab-note" role="status">{relay ? "Waiting for your team's relay. If this continues, leave the session and check the relay address in Settings > Co-writing." : "Waiting for the session to connect."}</p>}
      {invites && <>
        {state.inviteRoute !== "remote" && <p className="collab-note">Send one invite privately. Your co-writer can open the link or paste it into <strong>File &gt; Join Co-writing Session…</strong></p>}
        <InviteField label="Editing invite" value={invites.invite} className="collab-invite-write" note="Anyone with this invite can change the script." />
        <InviteField label="Read-only invite" value={invites.readOnlyInvite} className="collab-invite-read" note="Readers can see the whole draft, including notes and pictures." />
        <button className="button" onClick={() => run(copyBacklotInvite)}>Copy script invite for Backlot</button>
        <p className="collab-note">Includes script notes, tags and cast. Storyboards and Brainstorm notes stay out of this invite.</p>
        {state.productionReaders > 0 && <p className="collab-note" role="status">
          {state.productionReaders === 1 ? "1 reader is following" : `${state.productionReaders} readers are following`} through the Backlot invite.
        </p>}
        {!relay && <p className="collab-note">Keep this Mac awake with the script open while you write together.</p>}
      </>}
    </section>
  );
}

function FolderSection() {
  const state = useCollab();
  const { path } = useSessionState();
  const eligible = collab.folder.eligible(app.session);
  if (!isDesktop) return null;
  return (
    <section className="collab-section" aria-label="Folder sync">
      {state.folder.active ? !state.folder.error && (
        <p className="collab-note">Syncing to <span className="collab-path">{state.folder.folder?.split("/").pop()}</span> next to the script.</p>
      ) : (
        <p className="collab-note">{eligible ? "Use iCloud Drive or Dropbox to sync a folder next to the script." : path ? "Save as a Cold Open file to sync through a folder." : "Save the script first to sync through a folder."}</p>
      )}
      {(eligible || state.folder.active) && <p className="collab-note">Cold Open can’t confirm delivery. Keep a local copy and check the draft on the other Mac.</p>}
      {state.folder.error ? <><p className="collab-error" role="alert">{state.folder.error}</p><button className="button" onClick={() => run(() => collab.folder.retry(app.session))}>Retry folder sync</button></> : null}
      <button className="button collab-folder-toggle" disabled={!eligible && !state.folder.active} onClick={() => run(() => collab.folder.toggle(app.session))}>
        {state.folder.active ? "Stop folder sync" : "Sync through folder"}
      </button>
    </section>
  );
}

export const disconnectNote = (others: number) => `${others} ${others === 1 ? "person is" : "people are"} connected and will be disconnected.`;

/** Asks before disconnecting anyone else, or leaving with changes they don't have. False when the writer chose Keep. */
async function confirmStop(): Promise<boolean> {
  const state = collab.state;
  const others = state.participants.filter((person) => !person.self).length;
  const undelivered = collab.undelivered;
  if (others === 0 && !undelivered) return true;
  const hosting = state.mode === "host" && state.inviteRoute !== "relay";
  // A relay host has no invite of its own to rejoin with; sharing again makes a new room.
  const leaving = undelivered ? "Your latest changes haven’t reached the other writers. If you leave now, only this window will have them." : state.mode === "host" ? "Other writers can keep working. To return to this session, join with an invite you copied earlier. Sharing again starts a new session." : "You will stop receiving the other writers' changes until you rejoin.";
  const response = await messageBox({ type: "warning", message: hosting ? "Stop sharing with your co-writers?" : "Leave this session?", detail: hosting ? disconnectNote(others) : leaving, buttons: [hosting ? "Keep Sharing" : "Stay", hosting ? "Stop Sharing" : "Leave"], defaultId: 0, cancelId: 0 });
  return response === 1;
}

/** Stop Sharing and Leave Session from the menu ask the same question as the panel's button. */
async function confirmedStop(): Promise<void> {
  if (await confirmStop()) await collab.stop();
}

function CollabPanel() {
  const state = useCollab();
  const [stopping, setStopping] = useState(false);
  const share = useRef<HTMLButtonElement>(null), panel = useRef<HTMLDivElement>(null), mode = useRef(state.mode);
  // Sharing and stopping each take away the button that was pressed. The keyboard goes on to the first choice, or back to the script.
  useLayoutEffect(() => {
    if (mode.current === state.mode) return;
    mode.current = state.mode;
    if (document.activeElement !== document.body || app.ui.modal) return;
    (state.mode === "idle" ? app.editor ?? share.current : panel.current?.querySelector<HTMLElement>(".collab-location input:enabled"))?.focus();
  }, [state.mode]);
  const dismissEnded = () => { collab.dismissEnded(); share.current?.focus(); };
  const stop = async () => {
    if (!await confirmStop()) return;
    setStopping(true);
    try { await collab.stop(); } finally { setStopping(false); }
  };
  return (
    <div className="collab-panel" ref={panel}>
      {state.mode === "idle" ? (
        <section className="collab-section">
          {state.endedMessage ? <div className="collab-ended">
            <p>{state.endedMessage}</p>
            <button className="button" onClick={dismissEnded}>Dismiss</button>
          </div> : null}
          <div className="collab-actions">
            <button ref={share} className="button primary" onClick={() => run(() => collab.share())}>Share for Co-writing</button>
            <button className="button" onClick={() => app.openModal("collab.join")}>Join…</button>
          </div>
        </section>
      ) : (
        <>
          <section className="collab-section">
            <div className="collab-status-line">
              <span className={`collab-dot collab-dot-${state.incomplete ? "reconnecting" : state.status}`} aria-hidden="true" />
              <span className="collab-status-text" role="status">{sessionStatus(state)}</span>
              <span className="collab-note">{state.mode === "host" ? "Sharing" : "Joined"}{state.readOnly ? ", read-only" : ""}</span>
            </div>
            {state.mode === "guest" && state.status === "reconnecting" ? <p className="collab-note">If this continues, the session may have ended. Ask for a new invite.</p> : null}
            {state.incomplete ? <p className="collab-error">{INCOMPLETE}</p> : null}
            {state.readOnly ? <p className="collab-note">This invite is read-only. You can follow the script here but not change it.</p> : null}
            {!state.readOnly && state.participants.some(p => p.olderWriter) && <p role="status">
              {state.participants.filter(p => p.olderWriter).map(p => p.name).join(", ")} must update Cold Open before you can safely move scenes together.
            </p>}
            <ul className="collab-people" aria-label="People in this session">
              {state.participants.map((person) => (
                <li key={person.clientId} className="collab-person">
                  <span className="collab-swatch" style={{ background: person.color }} aria-hidden="true" />
                  <span className="collab-person-name">{person.name}</span>
                  <span className="collab-note">{[person.self ? "you" : "", person.host ? "host" : "", person.readOnly ? "read-only" : ""].filter(Boolean).join(", ")}</span>
                </li>
              ))}
            </ul>
          </section>
          {state.mode === "host" && state.invite && state.readOnlyInvite ? (
            <HostInvites key={state.invite} state={state} />
          ) : null}
          <section className="collab-section">
            {state.inviteRoute === "relay" && <p className="collab-note">Leaving disconnects this Mac. Other writers can keep working, and existing invites can still be used. Sharing again starts a new session.</p>}
            {state.inviteRoute === "remote" && <p className="collab-note">Stopping here ends the script session. To remove access to this Mac, open <a href={MACHINES} target="_blank" rel="noreferrer">Tailscale Machines</a>, choose <strong>Share</strong> for this Mac, then <strong>… &gt; Revoke invite</strong> next to their name.</p>}
            <button className="button collab-stop" disabled={stopping} onClick={() => run(stop)}>{state.mode === "host" && state.inviteRoute !== "relay" ? "Stop sharing" : "Leave session"}</button>
          </section>
        </>
      )}
      <details><summary>Connection details</summary>
        <p>Live connection: {sessionStatus(state)}.</p>
        <p>Access: {state.readOnly ? "read-only" : "editable"}. Local draft: {app.session.dirty ? "has unsaved changes" : "no unsaved changes"}.</p>
        <p>Use private invites. Local-network invites are not encrypted, so use a trusted Wi-Fi network, Tailscale, or a secure team relay. Incoming edits merge into the script. Saving and cloud-folder sync are separate.</p>
      </details>
      <FolderSection />
    </div>
  );
}

function CollabStatus() {
  const state = useCollab();
  if (state.mode === "idle" && state.endedMessage) return <button className="collab-statusbar" onClick={() => app.togglePanel("collab", true)} title={state.endedMessage}>
    <span className="collab-dot" aria-hidden="true" />Co-writing ended</button>;
  if (state.mode === "idle") return state.folder.active || state.folder.error ? <button className="collab-statusbar" onClick={() => app.togglePanel("collab", true)} title="Show co-writing and folder sync status">{state.folder.error ? "Folder sync needs attention" : "Folder sync on"}</button> : null;
  const people = state.participants.length;
  return (
    <button className="collab-statusbar" onClick={() => app.togglePanel("collab", true)} title="Show co-writing">
      <span className={`collab-dot collab-dot-${state.incomplete ? "reconnecting" : state.status}`} aria-hidden="true" />
      {sessionStatus(state)} · <span className="collab-count">{people}</span> {people === 1 ? "person" : "people"}
    </button>
  );
}

function isTailscaleLink(text: string): boolean {
  if (!/^https?:\/\//i.test(text.trim())) return false;
  try {
    const { hostname } = new URL(text.trim());
    return hostname === "tailscale.com" || hostname.endsWith(".tailscale.com");
  } catch { return false; }
}

function JoinModal({ close, props }: ModalProps<{ invite?: string } | undefined>) {
  const [text, setText] = useState(props?.invite ?? "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const tailscaleLink = isTailscaleLink(text);
  // Escape, the close button and a click outside close the dialog too; a join still connecting stops with it.
  const joining = useRef(false), gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => { gone.current = true; if (joining.current) void collab.stop(); };
  }, []);
  const submit = async () => {
    if (busy || tailscaleLink) return;
    setBusy(true);
    setError("");
    joining.current = true;
    try {
      await collab.join(text);
      joining.current = false;
      // Once this dialog is gone, another one may be open in its place.
      if (!gone.current) close();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      joining.current = false;
      setBusy(false);
    }
  };
  let preview: { host: string; readOnly: boolean } | undefined;
  if (props?.invite) {
    try {
      const invite = parseInvite(text);
      preview = { host: new URL(invite.relay).host, readOnly: invite.readOnly };
    } catch { /* A damaged link can be replaced with a fresh invite. */ }
  }
  return (
    <form onSubmit={(event) => (event.preventDefault(), void submit())}>
      {props?.invite && !preview && !tailscaleLink && <p className="collab-error" role="alert">This link is incomplete or damaged. Ask the writer to copy a fresh script invite.</p>}
      {preview ? <>
        <p>{preview.readOnly ? "You’ve been invited to read a script." : "You’ve been invited to write together."}</p>
        <p className="collab-note">Only join an invite you expected from a writer you trust. Choosing Join connects to <strong>{preview.host}</strong> and shares your display name.</p>
      </> :
      <label className="field">
        <span>Paste the Cold Open invite</span>
        <textarea className="collab-join-input" rows={3} value={text} autoFocus spellCheck={false}
          aria-describedby="collab-invite-help" aria-invalid={tailscaleLink}
          placeholder="screenplay://join?host=…" onChange={(event) => { setText(event.target.value); setError(""); }} />
      </label>}
      {tailscaleLink ?
        <p id="collab-invite-help" className="collab-error" role="alert">That’s the Tailscale link. Open it in your browser and accept it with your own account. Then paste the other link here. It starts with <code>screenplay://</code>.</p> :
        <p id="collab-invite-help" className="collab-note">If you also got a Tailscale link, open it in your browser first. Sign in with your own account, accept the invite and turn on Tailscale.</p>}
      {error ? <p className="collab-error" role="alert">{error}</p> : null}
      <div className="modal-actions">
        <button type="button" className="button" onClick={() => (busy && void collab.stop(), close())}>Cancel</button>
        <button type="submit" className="button primary collab-join-submit" disabled={busy || tailscaleLink || !text.trim()}>{busy ? "Connecting…" : "Join"}</button>
      </div>
    </form>
  );
}

function CollabSettings() {
  const [name, setName] = useSetting(NAME_SETTING, "");
  const [relay, setRelay] = useSetting(RELAY_SETTING, "");
  return (
    <div>
      <label className="field">
        <span>Your name, as other writers see it</span>
        <input value={name} placeholder={collab.name} onChange={(event) => setName(event.target.value)} />
      </label>
      <label className="field">
        <span>Your team's relay address (optional)</span>
        <input value={relay} placeholder="wss://relay.example.com" spellCheck={false} onChange={(event) => setRelay(event.target.value)} />
      </label>
      <p className="collab-note">Leave this blank to write together over Wi-Fi or Tailscale.</p>
    </div>
  );
}

const feature: Feature = {
  id: "collab",
  commands: [
    { id: "collab.share", label: "Share for Co-writing", menu: "File", group: "collab",
      enabled: () => collab.state.mode !== "guest", run: () => collab.share() },
    { id: "collab.join", label: "Join Co-writing Session…", menu: "File", group: "collab",
      enabled: () => collab.state.mode === "idle", run: (a) => a.openModal("collab.join") },
    { id: "collab.copyInvite", label: "Copy Editing Invite", enabled: () => !!collab.selectedInvites,
      run: () => copyText(collab.selectedInvites!.invite, "Invite") },
    { id: "collab.copyBacklotInvite", label: "Copy Script Invite for Backlot", enabled: () => !!collab.selectedInvites,
      run: copyBacklotInvite },
    { id: "collab.copyReadOnlyInvite", label: "Copy Read-only Invite", enabled: () => !!collab.selectedInvites,
      run: () => copyText(collab.selectedInvites!.readOnlyInvite, "Read-only invite") },
    { id: "collab.stop", label: "Stop Sharing", menu: "File", group: "collab",
      enabled: () => collab.state.mode === "host" && collab.state.inviteRoute !== "relay", run: () => confirmedStop() },
    { id: "collab.leave", label: "Leave Session", menu: "File", group: "collab",
      enabled: () => collab.state.mode === "guest" || collab.state.inviteRoute === "relay", run: () => confirmedStop() },
    { id: "collab.folderSync", label: "Sync Through Folder", menu: "File", group: "collab",
      enabled: (a) => collab.state.folder.active || collab.folder.eligible(a.session),
      checked: () => collab.state.folder.active, run: (a) => collab.folder.toggle(a.session) },
  ],
  panels: [{ id: "collab", title: "Co-writing", side: "right", order: 80, component: CollabPanel }],
  status: [{ id: "collab", order: 40, component: CollabStatus }],
  modals: [
    { id: "collab.join", title: "Join Co-writing Session", width: 520, component: JoinModal },
    { id: "collab.setupVideo", title: "Co-writing over Tailscale", width: 820, component: SetupVideo },
  ],
  settings: [{ id: "collab", title: "Co-writing", order: 60, component: CollabSettings }],
  activate: () => collab.activate(),
};

export default feature;
