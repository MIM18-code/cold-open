import { useState } from "react";
import { ScrollView, View, Alert } from "react-native";
import { phoneFolder } from "./folder";
import type { Pairing } from "./pairing";
import type { Take } from "./outbox";
import { pairingEnded } from "./reach";
import { resendableTakes, unsentTakes } from "./takes-file";
import { shownText } from "./writing";
import { UNPAIRED } from "./store";
import { Action, c, Caption, errorText, Label, NavBar, StatusDot, Symbol, Warning } from "./ui";

export function Status({ pair, status, takes, folderError: syncFolderError = "", back, forget, sendToMac, nextBatch }: {
  pair: Pairing; status: string; takes: Take[]; folderError?: string; back(): void; forget(): Promise<void>;
  sendToMac(): Promise<number>; nextBatch: number;
}) {
  const [folderChosen, setFolderChosen] = useState(() => phoneFolder.configured());
  const [folderError, setFolderError] = useState("");
  const [sending, setSending] = useState(false);
  const [sendNote, setSendNote] = useState(""), [sendError, setSendError] = useState("");
  const unsent = unsentTakes(pair, takes), resend = resendableTakes(pair, takes);
  const terminal = pairingEnded(status);
  async function send() {
    setSending(true); setSendNote(""); setSendError("");
    try {
      const count = await sendToMac();
      if (count) setSendNote(`Sent ${count} ${count === 1 ? "take" : "takes"} by AirDrop.`);
    } catch (e) { setSendError(errorText(e)); }
    finally { setSending(false); }
  }
  const disconnect = <Action label="Disconnect and pair again" press={() => Alert.alert("Disconnect from this Mac?",
        "Your takes stay on this iPhone. Pending takes won’t be sent to a different pairing." +
          (pair.remembered ? " If the Mac can be reached, it forgets this iPhone too." : ""), [
          { text: "Cancel", style: "cancel" }, { text: "Disconnect", style: "destructive", onPress: () => {
            forget().catch(() => Alert.alert("Could not remove the pairing."));
          } },
        ])} />;
  return <><NavBar title="Status" leading={<Action label="Script" icon="chevron.left" press={back} />} />
    <ScrollView contentContainerStyle={{ padding: 20, gap: 18 }}>
      <View style={{ padding: 16, gap: 6, backgroundColor: c.group, borderRadius: 14 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          <Symbol name="laptopcomputer" /><Label style={{ fontWeight: "600", flex: 1 }}>{status}</Label><StatusDot status={status} />
        </View>{(!terminal || pair.legacy) && <Warning legacy={pair.legacy} />}
        {!terminal && pair.remembered && <Caption>Remembered until revoked on the Mac. This iPhone follows the script it was paired with.</Caption>}
        {!terminal && !pair.remembered && <Caption>Pairing ends {new Date(pair.expiresAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.</Caption>}
      </View>
      {terminal && disconnect}
      {pair.remembered && <View style={{ gap: 8 }}>
        <Action label={folderChosen ? "Change iCloud Drive folder" : "Choose iCloud Drive fallback folder"} press={() => {
          void phoneFolder.pick().then(chosen => { if (chosen) { setFolderChosen(true); setFolderError(""); } },
            e => setFolderError(errorText(e)));
        }} />
        <Caption>Choose the same folder in Phone Companion on the Mac. If the Mac is offline, this iPhone saves pending items there.
          When the live link reconnects, you’ll see which items the Mac accepted or discarded.</Caption>
        {(folderError || syncFolderError) && <Label accessibilityRole="alert" style={{ color: c.danger }}>{folderError || syncFolderError}</Label>}
      </View>}
      {pair.remembered && (!terminal || pair.legacy) && (unsent.length > 0 || resend.length > 0) && <View style={{ gap: 8 }}>
        <Action label={unsent.length ? `Send to Mac (${unsent.length} remaining)`
          : `AirDrop again (${nextBatch < resend.length ? `${nextBatch} of ${resend.length}` : resend.length})`}
          icon="square.and.arrow.up"
          disabled={sending} press={() => void send()} />
        <Caption>AirDrop a takes file to the Mac when this iPhone and the Mac share no network.
          Takes stay pending until the Mac reports a decision.</Caption>
        {sendNote && <Label>{sendNote}</Label>}
        {sendError && <Label accessibilityRole="alert" style={{ color: c.danger }}>{sendError}</Label>}
      </View>}
      <Activity takes={takes} room={pair.invite.room} ended={terminal} />
      {!terminal && disconnect}
    </ScrollView></>;
}

const when = (time: number) => new Date(time).toLocaleString([], { hour: "numeric", minute: "2-digit",
  ...(new Date(time).toDateString() === new Date().toDateString() ? {} : { month: "short", day: "numeric" }) });

/** Everything this iPhone has written. With no Mac paired there is no `room`, and every take is listed. */
export function Activity({ takes, room, ended }: { takes: Take[]; room?: string; ended?: boolean }) {
  const [history, showHistory] = useState(false);
  const current = room ? takes.filter(t => t.room === room || t.room === UNPAIRED) : takes;
  const previous = takes.filter(t => !current.includes(t));
  return <>
    <Label accessibilityRole="header" style={{ fontWeight: "700", fontSize: 22 }}>Activity</Label>
    {!current.length && <Caption>Notes, writing and dictation appear here after you send them.</Caption>}
    {previous.length > 0 && <Action label={history ? "Hide earlier pairings" : `Earlier pairings (${previous.length})`}
      press={() => showHistory(!history)} />}
    {(history ? [...current, ...previous] : current).map(t => {
      const kind = t.kind.startsWith("scene-") ? "Scene suggestion" : t.kind === "note" ? "Note" : t.kind === "draft" ? "Writing" : "Dictation";
      const outcome = t.outcome === "saved" ? "Saved to iCloud" : t.outcome === "airdropped" ? "Sent by AirDrop" : t.outcome === "ignored" ? "Discarded" : t.outcome[0].toUpperCase() + t.outcome.slice(1);
      const where = [t.room === UNPAIRED ? "Waiting for a Mac" : t.room !== room ? "Earlier pairing" : "", t.scene,
        when(t.created)].filter(Boolean).join(" · ");
      const text = shownText(t.kind, t.text);
      // One VoiceOver stop per take, read as "Note, Delivered, <text>. Scene 1 · 7:17 PM".
      return <View key={t.id} accessible accessibilityLabel={`${kind}, ${outcome}, ${text.trimEnd()}${/[.!?…]$/.test(text.trimEnd()) ? "" : "."} ${where}${t.error ? `. ${t.error}` : ""}`}
        style={{ paddingBottom: 14, gap: 6, borderBottomWidth: 0.5, borderColor: c.line }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
        <Label style={{ flex: 1, fontWeight: "600" }}>{kind}</Label>
        <Caption>{outcome}</Caption>
      </View>
      <Label selectable>{text}</Label><Caption>{where}</Caption>
      {t.error && <Caption>{t.error}</Caption>}
      {t.outcome === "pending" && t.room !== UNPAIRED && (t.room !== room || ended) &&
        <Caption>This pairing has ended. Copy the text to send it with a new pairing.</Caption>}
    </View>; })}
  </>;
}
