import { useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import * as Keychain from "expo-secure-store";
import { randomUUID } from "expo-crypto";
import { sha256 } from "./crypto";
import { decodePairing, PAIR_AGAIN, type Pairing } from "./pairing";
import { linkCrypto } from "./link-crypto";
import { folderProduction } from "./production.ts";
import { readScript, connect, type Presence, type Row } from "./live";
import { sendPending, deviceStatus, forgetOnMac, permanentFailure, macRefused, pairingRefused, validateTakeSize, DeliveryError, syncReceipts, type Take } from "./outbox";
import { phoneFolder, saveToFolder } from "./folder";
import { errorText } from "./errors";
import { cacheProduction, cachedProduction, cacheRows, cachedRows, claimUnpairedNotes, endedPairing, listTakes, mark, rememberEnd,
  saveNote, saveTake, UNPAIRED, type Passage } from "./store";
import { isTailnet, reachStatus, pairingEnded, REFUSED, STOPPED, type ReachReason } from "./reach.ts";
import { shareTakes } from "./share.ts";
import { takesFile, takesFileName, takesBatch, unsentTakes } from "./takes-file.ts";

const key = "inklot.pairing.v1";
export function useRemote() {
  const [pair, setPair] = useState<Pairing | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [people, setPeople] = useState<Presence>({ title: "", writers: [], cursor: null, offset: 0 });
  const [status, setStatus] = useState("Connecting");
  const [takes, setTakes] = useState(listTakes);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  // Why the Mac, though reached, won't take what is waiting. It stands in for the status until a poll gets through.
  const [refused, setRefused] = useState("");
  const [folderError, setFolderError] = useState("");
  const wake = useRef<() => void>(() => {});
  // Tied to the pairing that shared it, so a share that finishes after pairing again cannot move the new position.
  const resendAfter = useRef<{ pair: Pairing; take: Take | undefined } | undefined>(undefined);
  const resendFrom = (p: Pairing) => resendAfter.current?.pair === p ? resendAfter.current.take : undefined;
  // The pairing on screen now, so a share that finishes after pairing again leaves the new pairing's position alone.
  const current = useRef(pair);
  current.current = pair;
  useEffect(() => {
    Keychain.getItemAsync(key).then(raw => { if (raw) setPair(decodePairing(raw, linkCrypto, Date.now(), true)); })
      .catch(() => setError("Could not restore the pairing. Scan the Mac again.")).finally(() => setReady(true));
  }, []);
  useEffect(() => {
    setRows(pair ? cachedRows(pair.invite.room) : []); setPeople({ title: "", writers: [], cursor: null, offset: 0,
      production: pair ? cachedProduction(pair.invite.room) : undefined }); setStatus("Connecting"); setRefused(""); setFolderError("");
    // AirDrop again's position belongs to the previous pairing's takes.
    resendAfter.current = undefined;
    if (!pair) return;
    // Paired on Wi-Fi before links were encrypted: nothing is sent or received until it is paired again.
    if (pair.legacy) { setStatus(PAIR_AGAIN); return; }
    if (pair.expiresAt > Date.now() && !endedPairing(pair.invite.room) && claimUnpairedNotes(pair.invite.room)) setTakes(listTakes());
    let stopped = false, busy = false, reported = false, wait = 1000, relay = "", pollFailed = false;
    let timer: ReturnType<typeof setTimeout>, expiry: ReturnType<typeof setTimeout>;
    let disconnect: (() => void) | undefined;
    let request: AbortController | undefined;
    const end = (message: string) => {
      stopped = true; clearTimeout(timer); clearTimeout(expiry);
      request?.abort(); disconnect?.(); disconnect = undefined;
      if (message !== "Pairing expired") rememberEnd(pair.invite.room, message, pair.expiresAt);
      setRefused(""); setStatus(message);
    };
    const unreachable = (reason: ReachReason) => { setRefused(""); setStatus(reachStatus(reason,
      { tailnet: isTailnet(pair), folder: phoneFolder.configured() })); };
    const tick = async () => {
      if (stopped || busy) return;
      if (Date.now() >= pair.expiresAt) return end("Pairing expired");
      busy = true;
      clearTimeout(timer);
      request = new AbortController();
      const { signal } = request;
      const conflicts = new Set<string>();
      try {
        const items = listTakes().filter(t => t.room === pair.invite.room);
        const device = await deviceStatus(pair, signal);
        if (pair.remembered && device.open && !reported) {
          await deviceStatus(pair, signal, phoneFolder.deviceName()); reported = true;
        }
        if (pair.remembered && !device.open && !stopped) unreachable("script-closed");
        if (items.some(t => t.outcome === "delivered" || t.outcome === "pending"
            || t.outcome === "saved" || t.outcome === "airdropped")) {
          for (const [id, state] of await syncReceipts(pair, signal, items, sha256)) {
            if (state === "conflict") {
              conflicts.add(id);
              mark(id, "pending", "The Mac’s record of this item differs, so it stays pending. Send it again if it’s missing on the Mac.");
            } else if (items.some(t => t.id === id && t.outcome !== state)) mark(id, state);
          }
        }
        if (!device.open) throw new DeliveryError(503, "The paired script is not open on the Mac.");
        const reason = await sendPending(pair, listTakes().filter(t => !conflicts.has(t.id)), signal, mark, sha256);
        if (!stopped) setRefused(reason);
        wait = 3500; pollFailed = false;
        // A failed poll replaced "Live" with "Can't reach the Mac"; the relay only reports changes, so put it back.
        if (relay === "Live" && !stopped) setStatus(relay);
      } catch (e) {
        // The pairing ended or the screen closed while this poll was out; its error is only the abort.
        if (stopped) return;
        if (pairingRefused(e)) {
          end(pair.remembered ? "This Mac revoked the pairing" : e.status === 410 ? "Pairing expired" : REFUSED);
        } else {
          // Any pairing says why it can't reach the Mac, so "Live" never stands while deliveries fail.
          pollFailed = true;
          if (macRefused(e)) setRefused(e.message);
          else unreachable(e instanceof DeliveryError && /not open on the Mac/.test(e.message) ? "script-closed" : "unreachable");
          if (pair.remembered && phoneFolder.configured() && !stopped) {
            try {
              const raw = await phoneFolder.read(pair.deviceId!);
              if (raw && !stopped) {
                const snapshot = folderProduction(raw, pair.scriptId!);
                const next = readScript({ paragraphs: () => snapshot.paragraphs });
                setRows(next); cacheRows(pair.invite.room, next); cacheProduction(pair.invite.room, snapshot.production);
                setPeople({ title: snapshot.title, production: snapshot.production, writers: [], cursor: null, offset: 0 });
              }
              if (!stopped) setFolderError("");
            } catch (e) { if (!stopped) setFolderError(errorText(e)); }
            for (const item of listTakes().filter(t => t.room === pair.invite.room
                && t.outcome === "pending" && !conflicts.has(t.id))) {
              try { await saveToFolder(pair, item); mark(item.id, "saved"); }
              catch (error) { mark(item.id, permanentFailure(error) ? "rejected" : "pending", errorText(error)); }
            }
          }
          wait = Math.min(30000, wait * 2);
        }
      } finally {
        busy = false;
        // Publish what this poll recorded even if the pairing ended meanwhile, so a note the Mac took shows as sent.
        setTakes(listTakes());
        if (!stopped) timer = setTimeout(tick, wait);
      }
    };
    // Do not reconnect on relaunch after receiving a terminal relay close code.
    const ended = endedPairing(pair.invite.room);
    if (pair.expiresAt <= Date.now()) end("Pairing expired");
    else if (ended) { stopped = true; setStatus(ended); }
    else {
      disconnect = connect(pair, next => {
        setRows(next); cacheRows(pair.invite.room, next);
      }, p => {
        if (p?.production) cacheProduction(pair.invite.room, p.production);
        setPeople(old => p ?? { ...old, writers: [], cursor: null, offset: 0 });
      }, s => {
        relay = s;
        if (stopped) return;
        if (s === REFUSED || s === STOPPED) {
          end(pair.remembered ? "This Mac revoked the pairing"
            : Date.now() >= pair.expiresAt ? "Pairing expired" : s);
        } else if (s === "Reconnecting") unreachable("unreachable");
        else if (pair.remembered && s === "Paired script is not open on the Mac") unreachable("script-closed");
        // The relay coming back says nothing about deliveries: "Live" waits for a poll that gets through, so poll now.
        else if (s === "Live" && pollFailed) { wait = 1000; void tick(); }
        else setStatus(s);
      });
      if (!pair.remembered) expiry = setTimeout(() => end("Pairing expired"), pair.expiresAt - Date.now());
      void tick();
    }
    wake.current = tick;
    const foreground = AppState.addEventListener("change", s => { if (s === "active") void tick(); });
    return () => { stopped = true; clearTimeout(timer); clearTimeout(expiry);
      request?.abort(); disconnect?.(); foreground.remove(); wake.current = () => {}; };
  }, [pair]);

  async function scan(raw: string) {
    const next = decodePairing(raw, linkCrypto);
    await Keychain.setItemAsync(key, raw, { keychainAccessible: Keychain.WHEN_UNLOCKED_THIS_DEVICE_ONLY });
    setPair(next); setError("");
  }
  function submit(kind: Take["kind"], row: Passage, text: string, destination?: "after" | "end") {
    if (!pair || pair.expiresAt <= Date.now() || pairingEnded(status) || endedPairing(pair.invite.room)) {
      throw new Error("This pairing ended. Copy your text before pairing with your Mac again.");
    }
    const format = kind === "draft" && destination ? "fountain" as const : undefined;
    if (destination === "after") {
      const index = rows.findIndex(r => r.id === people.cursor);
      const scene = rows.slice(0, index + 1).findLast(r => r.type === "sceneHeading");
      if (!scene) throw new Error("The Mac’s current scene is unavailable. Reconnect or choose “At the end of the script”.");
      row = scene;
    }
    if (destination) kind = destination === "after" ? "scene-after" : "scene-end";
    if (!text.trim()) throw new Error("Enter some text.");
    const item: Take = { id: randomUUID(), room: pair.invite.room, kind, text: text.trim(),
      ...(format ? { format } : {}),
      paragraphId: row.id, sourceText: row.text.slice(0, 1500), scene: row.scene, created: Date.now(), outcome: "pending" };
    validateTakeSize(item);
    saveTake(item);
    setTakes(listTakes()); wake.current();
  }
  /** Save a note on this iPhone. It goes to the paired script, or waits for the next pairing. Never throws for a missing Mac. */
  function note(text: string, row: Passage | null) {
    if (!text.trim()) throw new Error("Enter some text.");
    const live = !!pair && pair.expiresAt > Date.now() && !pairingEnded(status) && !endedPairing(pair.invite.room);
    const item: Take = { id: randomUUID(), room: live ? pair!.invite.room : UNPAIRED, kind: "note", text: text.trim(),
      paragraphId: live && row ? row.id : "", sourceText: live && row ? row.text.slice(0, 1500) : "",
      scene: live && row ? row.scene : "", created: Date.now(), outcome: "pending" };
    validateTakeSize(item);
    saveNote(item);
    setTakes(listTakes()); if (live) wake.current();
    return live ? item.id : null;
  }
  async function sendToMac() {
    if (!pair) throw new Error("Pair with your Mac first.");
    const all = listTakes(), resending = !unsentTakes(pair, all).length;
    const items = takesBatch(pair, all, resendFrom(pair));
    if (!(await shareTakes(takesFileName(), await takesFile(pair, items, sha256)))) return 0;
    // The next AirDrop again moves on to the takes after this batch; a cancelled share stays put.
    if (resending && current.current === pair) resendAfter.current = { pair, take: items.at(-1) };
    // The Mac may have decided a resent take while the share sheet was open; keep its decision.
    const now = new Map(listTakes().map(t => [t.id, t.outcome]));
    for (const item of items) if (["pending", "saved"].includes(now.get(item.id) ?? "")) mark(item.id, "airdropped");
    setTakes(listTakes());
    return items.length;
  }
  async function forget() {
    const old = pair;
    await Keychain.deleteItemAsync(key); setPair(null); setError(""); setFolderError("");
    // The Mac drops its entry for this iPhone too, if it can be reached; the phone doesn't wait for it.
    if (old) void forgetOnMac(old, new AbortController().signal);
  }
  // How many takes the next Send to Mac or AirDrop again shares.
  const nextBatch = pair ? takesBatch(pair, takes, resendFrom(pair)).length : 0;
  return { pair, rows, people, status: refused || status, refused, takes, ready, error, folderError, scan, submit, note, forget, sendToMac, nextBatch };
}
