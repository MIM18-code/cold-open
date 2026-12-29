# Cold Open

A free, open-source screenwriting app for the Mac.

Cold Open writes screenplays with Final Draft's elements and keyboard flow, paginates the way Final Draft does, and
opens and saves Final Draft (.fdx) files, keeping the Final Draft data it doesn't edit. It also reads and writes
Fountain, which has no place for some of that data (revision colors, tags, locked scene numbers). Its own `.screenplay`
format is a collaborative document, so co-writers on the same network, a paired iPhone and the Backlot production
app can all follow the same script.

What's in it:

- Final Draft-style writing: elements, Tab/Return flow, scene numbers with A-numbers and locks, revisions and
  colored pages, title pages, dual dialogue, script notes and breakdown tags that survive a round trip through FDX.
- Templates for features, one-hour drama, half-hour single-camera, multi-camera and stage plays.
- Cards, Outline, Beats and Storyboard beside the script or in a full view. Sketch a shot or add a picture, then print the storyboard as a separate PDF. Save as `.screenplay` to keep the pictures.
- Story Map and Structure Points, reports, cross-script search, compare and history.
- Live co-writing over the local network or a relay, with presence and conflict notices.
- Dictation that formats screenplay elements as you speak, using the Parakeet speech model (downloaded once on demand inside the Mac app so the installer stays small, and kept across updates). You can also dictate into the editor with Wispr Flow or paste rough text, with optional Auto-format or manual Format Draft. Screenplay formatting uses your selected AI model when one is set up, or a local writing model on this Mac (configurable under Settings > Dictation).
- Side-by-side read-only Reference script panel, offline rhyming dictionary for lyrics, Final Draft / multi-app paste formatting, New Scene at Selection, and index card scene previews with optional AI summaries.
- Table reads with local voices (Phonon, Kokoro and others, downloaded on request), casting from the script.
- Optional AI: proofreading suggestions, questions about the script, casting help and sentence completion. It runs
  on a local model through Ollama, or on ChatGPT (Sign in with ChatGPT) or your own Anthropic, OpenAI or Google key.
  Nothing is applied without you accepting it, and sentence completion is off until you turn it on.
- An iPhone remote that reads the live script and sends notes and dictated takes back for review.

## Download

Cold Open is in beta. Download the signed and notarized app from
[mindinmotionsoftware.com](https://mindinmotionsoftware.com) or this repository's
[releases](https://github.com/MIM18-code/cold-open/releases), or install it with Homebrew:

```bash
brew tap MIM18-code/cold-open
brew trust MIM18-code/cold-open
brew install --cask cold-open
```

It needs an Apple silicon Mac running macOS 14 Sonoma or later. Local table-read voices need macOS 15.

## User guide

[Read the Cold Open guide](https://mindinmotionsoftware.com/guides/cold-open/index.html) for getting started, writing, AI setup, co-writing and troubleshooting. It includes screenshots, captioned walkthroughs and sample scripts. [Download the complete guide](https://mindinmotionsoftware.com/downloads/ColdOpen-user-guide.zip) to read it and watch the videos offline.

## Build from source

Needs macOS and Node 22.18 or newer.

```bash
npm ci                            # install the locked workspace dependencies
npm run build                     # bundle the app into apps/desktop/dist
npm start                         # build and open the app
```

Dictation and local voices use two Swift helpers:

```bash
sh scripts/build-helpers.sh       # release builds of native/speech-helper and native/voice-helper
```

## Command line

Run `cold-open --help` to see which commands your copy has. Save any changes in the editor before you work with a file in Terminal.

Inspect a saved script with `cold-open inspect draft.fdx --json`. Preview replacements with `cold-open edit draft.fdx --changes edits.json`, or add `--out second.screenplay` to save a new copy. To make the changes file, run `cold-open inspect draft.fdx --lines --json`. Use its `sourceHash` and the line number and exact text of an editable paragraph. Keep that output private.

```json
{"sourceHash":"paste the hash here","changes":[{"line":2,"before":"The phone rings.","after":"The phone buzzes."}]}
```

`cold-open export` writes PDFs, Final Draft, Fountain and Movie Magic Scheduling breakdowns without opening a window.

```bash
cold-open export "My Script.fdx" --pdf "My Script.pdf"
cold-open export draft.fountain --fdx draft.fdx --pdf draft.pdf --no-title-page --scene-numbers none
cold-open export draft.screenplay --pdf blue-pages.pdf --revised-only --json
cold-open export draft.screenplay --sex breakdown.sex --pdf script.pdf
```

The PDF options mirror Settings > Printing: `--title-page`/`--no-title-page`, `--scene-numbers both|left|right|none`, `--revised-only`, `--paper letter|a4`, `--header TEXT`, `--no-revision-marks` and `--revision-colors`. When Courier can't print a character, the CLI names each one on stderr and renders the PDF with system fonts, as the app does. Pass `--no-system-fonts` to fail instead. It never replaces an existing output unless you pass `--force`. `--json` prints one result object on stdout, including page counts and any unprintable characters. `cold-open --help` lists everything.

Exit codes: 0 done; 2 bad command line; 3 input can't be read or opened; 4 output exists or can't be written; 5 unprintable characters with `--no-system-fonts`; 6 edits no longer match, duplicate scene numbers, or no revised pages; 1 anything else.

The export command never reads or writes Cold Open's settings, recent files or windows. It runs beside an open copy of the app. Each export gets a temporary Chromium profile in `$TMPDIR`.

`cold-open mcp` lets another app work with a script you have open. Under **Tools > AI Apps…**, copy the connection settings and choose **Share this script**. Cold Open asks before the app can read the script, including unsaved changes. The app may send that text to its own provider. Review each suggested edit and choose **Apply edit** or **Dismiss**. Switching scripts or closing the window ends sharing.

The Homebrew cask puts `cold-open` on your `PATH`. With the app from the DMG, link the copy inside the app into a folder on your `PATH`, such as `~/.local/bin`:

```bash
mkdir -p ~/.local/bin
ln -s "/Applications/Cold Open.app/Contents/Resources/bin/cold-open" ~/.local/bin/cold-open
```

That copy runs the app it sits in. Set `COLD_OPEN_APP` to run another copy of the app instead. Without the link, call the app's binary directly: `"/Applications/Cold Open.app/Contents/MacOS/Cold Open" export …`. The export command ships from 0.1.0 beta 22. Run `cold-open --help` to check which commands your copy has.

To run a source checkout's build (`npm run build` first), link the checkout's shim instead: `ln -s "$PWD/apps/desktop/scripts/cold-open" ~/.local/bin/cold-open`. It runs `/Applications/Cold Open.app` when that copy has the command line, and the checkout otherwise; `COLD_OPEN_SOURCE=1` always uses the checkout.

## Test

```bash
npm run typecheck                         # every workspace
npm test                                  # unit tests in every workspace
node apps/desktop/scripts/build.mjs       # build once before the end-to-end tests
cd apps/desktop && npx playwright test    # end to end; windows stay hidden
```

## Package

```bash
npm run package -w @screenplay/desktop    # an unsigned Cold Open.app and .dmg in apps/desktop/release
```

A signed release needs `SCREENPLAY_RELEASE=1`, `SCREENPLAY_SIGN=developer-id`, both compiled helpers and
notarization credentials (`APPLE_KEYCHAIN_PROFILE`). `npm run release:prepare` builds it, prepares this source
snapshot and the native source archives, and checks the result. While packaging it runs the packaged-app
test (`apps/desktop/scripts/test-packaged-basic.mjs`) against the assembled app in disposable profiles,
before the Electron fuses that shut out debuggers are set and the app is signed. That gate exercises core
file/PDF workflows and on-demand speech inference with network access and the user's FluidAudio cache denied
to the speech helper. `npm run test:packaged` then checks the signed app without a debugger. The screenplay
fixtures and attributed speech sample are included with this source.

## Layout

| Path | What it is |
| --- | --- |
| `apps/desktop` | The Electron app (React, Vite, ProseMirror over the shared document). See [docs/app-architecture.md](docs/app-architecture.md). |
| `apps/mobile` | The iPhone remote. See [its README](apps/mobile/README.md). |
| `packages/engine` | The screenplay engine: document model, FDX, Fountain, pagination, structure, reports, compare, proofreading. MIT. |
| `packages/relay` | The co-writing relay; also runs standalone for writers who are not on one network. See [docs/sync-protocol.md](docs/sync-protocol.md). MIT. |
| `packages/dictation` | Transcript-to-screenplay formatting and the speech helper client. MIT. |
| `native/speech-helper` | The Swift speech helper (Parakeet through Core ML, Apple speech). |
| `native/voice-helper` | The Swift voice helper for local table-read voices (MLX). |

## License

Cold Open is licensed under the GNU General Public License, version 3 only (see [LICENSE](LICENSE) and
[COPYRIGHT](COPYRIGHT)). The engine, relay and dictation packages are MIT. Third-party components keep their own
licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md), [docs/NATIVE_SOURCE.md](docs/NATIVE_SOURCE.md) and
[docs/OPTIONAL_DOWNLOADS.md](docs/OPTIONAL_DOWNLOADS.md).
