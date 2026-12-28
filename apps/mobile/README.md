# Cold Open Remote

Open **Tools > Phone Companion** on the Mac. For use away from home, choose
**Tailscale · works away from home**, save the script, select **Remember this iPhone**,
and start pairing. Install Tailscale on the iPhone and sign into the same tailnet.
In Cold Open Remote, scan the QR code, or use **Copy app pairing code** on the Mac and
**Paste a pairing code** on the phone.

Tailscale uses HTTPS/WSS with this Mac's MagicDNS certificate. Cold Open obtains it through
the Tailscale CLI; no certificate files need to be picked manually. If issuance fails,
open the Tailscale admin console's **DNS** page, enable **MagicDNS**, then enable
**HTTPS Certificates** and retry. Enabling HTTPS publishes the machine's DNS name in
certificate transparency logs. No HTTP fallback is used over Tailscale.

**Use from anywhere** in the Phone panel runs six checks: Tailscale installed, signed in
and running, MagicDNS on, HTTPS certificates on, an iPhone paired through Tailscale, and
the optional iCloud Drive folder. The iPhone check needs a Tailscale pairing that has
connected at least once. A home pairing does not satisfy it, because it never reaches the
Mac off its own network, and neither does a code that was never scanned. Each unfinished step says what to do and
names the button to press, with a download or admin-console link where one helps.
**Check again** runs the checks again. The checklist shows no addresses, ports or file
paths. The iPhone's pairing screen lists the same setup under **Connect away from home**, and a
remembered home pairing that cannot reach the Mac says to pair through Tailscale once
the writer is back at the Mac. Below the checklist, **Keep this Mac awake while it shares
with an iPhone** (off by default) holds Electron's `powerSaveBlocker` in
`prevent-app-suspension` mode only while a pairing is live, so the display can still sleep and lock.

On home Wi-Fi the link is encrypted without a certificate. The pairing code carries a
256-bit secret that never crosses the network. Both devices derive keys from it and seal
every request, response and live-script message with AES-256-GCM
(`@screenplay/relay/sealed`, the same code on the Mac and the iPhone). On the iPhone the
cipher, the key derivation and the random bytes all come from Apple's CryptoKit and
Security framework, through the local module in `modules/link-crypto`
(`src/link-crypto.ts`); the app carries no encryption code of its own. The token is never
sent, and a captured request sent again is refused. There is no HTTP or HTTPS choice and
no trust prompt. A Wi-Fi code is version 3. A newer code than this build knows says
**Update Cold Open on this iPhone**; a version 2 code (Mac beta 13) or a version 1 Wi-Fi
code from an older Mac says **Update Cold Open on your Mac**. A Wi-Fi pairing saved by an
earlier build, version 2 included, stays in the Keychain but never connects: Status shows
**Pair again to encrypt this link**, and its waiting takes can still go to the Mac by
AirDrop.
[Wire format](../../docs/sync-protocol.md#sealed-link-home-wi-fi).

One-off pairings last two hours. Remembered pairings last until revoked in the Mac's
Phone panel. The panel lists the name reported by each iPhone and its last-seen time.
Revocation closes the connection immediately; the phone remembers **This Mac revoked
the pairing** across restarts.

Remembered links use port **4456** by default (`phone.port` on the Mac). Keep the port
unchanged while an iPhone is paired. After a Mac restart, open Cold Open and the script at
the same saved path. The link resumes without scanning again. With several windows,
the phone follows the script it was paired with. If that script is closed, it says so
and keeps queueing. Save As does not move the pairing to the new copy; pair again for
that copy. A phone cannot wake a sleeping Mac.

Choose **iCloud Drive fallback folder** in the phone's Status screen and select the same
folder in the Mac's Phone panel. The native Files folder picker grants access through a
security-scoped bookmark, without an app iCloud entitlement or paid Apple account. Use
an iCloud Drive folder for cloud delivery. Offline items are saved as:

```text
<picked folder>/Inklot Phone Inbox/<device id>/<receipt id>.json
```

When live delivery fails, active-app pending items are written atomically there and
shown as **Saved to iCloud**. That label confirms a local Files-provider write; iCloud
may upload later. The Mac watches and rescans every five seconds, checks remembered
device/script identities and each take's HMAC-SHA256 signature, and imports each receipt
once. Folder access alone cannot authorize a take. Signing uses the raw SHA-256 digest
of the pairing token; the key stays on the paired devices. A duplicate arriving live is
harmless, even after the Mac has reviewed it. Accepted/Discarded return through the live
link when reachable, with a content hash that must match the queued take. A mismatched
or missing hash keeps the take pending, and Status says the Mac's record of the item differs. There
are no decision files. The phone caches the reader for selecting passages offline. The
app retries on return to foreground, with no guaranteed background delivery.

When there is no network at all, **Send to Mac** on the Status screen writes the waiting
takes to a `Cold Open takes <date>.coldopentakes` file and opens the iOS share sheet, so the
writer can AirDrop it. Takes show **Sent by AirDrop** and stay pending. Open the file on
the Mac (Cold Open opens `.coldopentakes` files, and older `.inklottakes` files) with that script open; the Mac adds each take
to the same review inbox, once, even if it also arrived live or through iCloud. The file
contains a signature on every take. The Mac refuses the whole file if any signature
is missing or invalid, or the iPhone is unknown or revoked. Old unsigned exports must
be sent again from an updated phone. See the
[AirDrop takes file format](../../docs/sync-protocol.md#airdrop-takes-file).

## Notes

The app opens on **Note**, paired or not, with the keyboard up. Type, or tap **Dictate**
and tap **Stop** when done. The text is kept on the iPhone from the first keystroke.
**Save** files the note and clears the box for the next one; leaving the app files it
too, so opening the app, speaking and closing it is enough. A note needs no passage.
To attach one, long-press a paragraph in the script, or select it and choose **Note**;
**Detach** removes the attachment.

Notes go straight into the script's Notes on the Mac, tagged Phone, without review,
because they never change the script. Writing and dictation still wait for the writer to
accept them. A note whose passage has since changed is kept, unattached. Notes written
before pairing, or after a pairing ended, wait on the iPhone ("Waiting for a Mac" in
Activity) and go to the next script this iPhone pairs with. With no Mac paired, the line
under the note opens Activity, where you can read and copy every saved item.

Swipe left on the note screen, or tap **Script** (**Pair** before pairing), to open the
reader. **Note** in the reader's toolbar comes back.

## Reading, writing and dictating

Use the list button to jump to a scene or search paragraph text. **Follow**
tracks the host caret. Select a paragraph, choose **Dictate**, hold to record, release to
finish, and review the transcript before tapping **Send**. **Send** asks where the text
goes: as a take to review (dictation), after the attached passage (writing), after the
Mac's current scene, or at the end of the script. The tray shows delivery and desktop
review decisions. If the selected paragraph was
deleted, the phone proposes a nearby surviving passage and asks before attaching to it.
The complete serialized request, including its anchor, must fit 24,000 UTF-8 bytes.
Oversize text must be shortened or split. Permanently rejected items show their reason
and remain selectable for copying; they do not block later items.

Choose **Write** to type a Fountain passage in Courier Prime. The keyboard toolbar inserts
Scene, Character, Parenthetical and Transition cues. Its microphone dictates at the
cursor in the same field; tap it again to finish. Separate scenes and speeches with
blank lines, and put dialogue directly below the character name or parenthetical.
The attached passage stays visible for context. Unsent writing and dictated text reopen at the same passage after the app closes.
Cancel asks before discarding text. If the Mac ends pairing mid-edit, copy the text
before discarding and pairing again. After Send, the complete draft and receipt ID
are saved synchronously in the same SQLite outbox as other takes before delivery, so
queued drafts survive termination and use the same retries and iCloud fallback.

The Mac parses drafts with the engine's Fountain parser and previews their elements
in the Phone panel. **Accept draft** inserts after the attached paragraph through the
reviewed insertion path; **Ignore draft** removes the suggestion. If the attachment
changed or disappeared, acceptance stops and the draft stays in the inbox. A retained
project cut carries the acceptance receipt so a failed acknowledgement cannot insert
it twice. Drafts do not use the speech formatter. Text without parsed elements falls
back to action.

The Mac formats incoming transcripts in the Phone panel with its configured dictation
formatter. The writer can review and save the proposed elements to Cuts, or ignore the
item. If the formatter is unavailable, the original transcript stays in the inbox.
Accepting a cut does not insert it into the screenplay.

## Run on iOS

From the repository root, with Node, Xcode, an installed iOS Simulator runtime, and
CocoaPods available:

```sh
npm ci
npm run ios -w @screenplay/mobile
```

This is a native Expo build. The local Swift speech module is not included in Expo Go.
Expo prebuild generates the Xcode project from `app.json` and the local module in
`modules/local-speech` and `modules/phone-folder`. The app icon and splash PNG are rendered from the desktop
`apps/desktop/build/brand/mark.svg`. No Apple signing identity is committed.

For simulator-only pairing, run the included loopback host with a fresh private path:

```sh
pair_dir=$(mktemp -d)
node apps/mobile/scripts/simulator-host.ts "$pair_dir/code"
```

Then put the code on the simulator's clipboard and choose **Paste a pairing code**. On the
iOS 27 simulator `xcrun simctl pbcopy booted < "$pair_dir/code"` can leave the clipboard
empty; if Paste finds nothing, copy the code inside the simulator another way (for example
`agent-device clipboard write`), or type it. The host serves only synthetic text with one
Blue revision, so **Changes** and revision marks can be checked, and removes the code file
on Ctrl-C.

## Data and tests

- `src/live.ts` projects the shared engine document and host awareness into reader data.
  A future Backlot production feed can subscribe separately at the screen controller in
  `src/useRemote.ts`; revision notices do not belong in the writer's suggestion outbox.
- The pairing lives in the device-only Keychain. SQLite saves text and its receipt ID
  before the app attempts delivery. Unsent items retry while the app is active and on
  return to the foreground. Audio is neither uploaded nor saved as a recording.
- `npm test -w @screenplay/mobile` covers malformed and expired QR codes, both code
  versions and the update messages, a sealed request that shows neither the secret nor
  the take, CryptoKit against the Mac's node:crypto byte for byte (compiled with `swiftc`
  on a Mac), awareness,
  wrong receipts, retry isolation, Tailscale validation, permanent failures, native atomic
  folder writes, AirDrop export contents, HMAC interoperability with Node (including
  Unicode), receipt-content conflicts, unreachable wording, and a real relay, phone
  server and disk inbox. The
  desktop Playwright test also drives pairing, typing, review and Stop through Electron.
  The native writer test compiles its actual Swift file on macOS. The iOS Files picker
  and bookmark scope need a native device/simulator check. Its formatter result is a test fixture; the live transport and receipts are real.

[Simulator gallery](../../docs/phone-remote/README.md) · [Wire contract](../../docs/sync-protocol.md#paired-phone-remote)

## Distribute an iPhone beta

Use TestFlight for a build that testers can install. The Mac download is a separate app.
Keep the iOS bundle ID `com.mindinmotion.inklot.remote` so existing installations can update.

1. Sign into the MindInMotion team in Xcode. The Account Holder must handle any pending Apple agreements.
2. From the repository root, run `npm ci`, then `cd apps/mobile && npx expo prebuild --platform ios --no-install && cd ios && pod install`.
3. Open `ColdOpen.xcworkspace`. Select the ColdOpen target, the MindInMotion signing team, automatic signing, the Release configuration and an iOS device destination. Choose **Product → Archive**. The generated Xcode project is local; make persistent app configuration changes in `app.json`.
4. Check App Store Connect for the matching iOS app record and create one if it is missing. In Xcode Organizer, select the device archive, then **Distribute App → TestFlight & App Store**. Let Xcode manage the build number, or raise `ios.buildNumber` in `app.json` first. Uploading alone does not make it available to testers.
5. When Apple finishes processing, add the build to an internal TestFlight group. On a physical iPhone, check QR scanning, local network permission, and spoken dictation in a supported language. Pair, write a passage, close and reopen before sending, then accept it on the Mac. Try again with the Mac offline. For outside testers, supply beta review information and submit the build to TestFlight review before sharing an invitation.

[Apple’s beta distribution guide](https://developer.apple.com/documentation/xcode/distributing-your-app-for-beta-testing-and-releases)
