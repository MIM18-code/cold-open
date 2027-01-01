// Builds the Mac app (.app and .dmg) into release/. Main, preload and renderer are bundled, so the staged app
// carries no node_modules: just dist/, the icon, and native speech and voice helpers. Parakeet speech weights
// are downloaded on demand on first dictation use with pinned SHA-256 verification.
// Unsigned by default; set SCREENPLAY_SIGN=developer-id to sign with the keychain's Developer ID.
// A release build sets the Electron fuses in fuses.mjs; SCREENPLAY_FUSES=1 does the same to a local build.
import { build, Platform } from "electron-builder";
import { releaseFuses, sha256 } from "./fuses.mjs";
import { releasePolicy } from "./release-policy.mjs";
import { checkRhymeData } from "./check-rhyme-data.mjs";
import { rhymeSources, writeRhymeNotices } from "./rhyme-data.mjs";
import { cpSync, existsSync, readdirSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const repo = join(root, "../..");
const stage = join(root, "release/.stage");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
// The stage has no node_modules, so electron-builder is told which Electron to package.
const electronVersion = JSON.parse(readFileSync(join(repo, "node_modules/electron/package.json"), "utf8")).version;

const policy = releasePolicy(process.env, {
  speech: existsSync(join(repo, "native/speech-helper/.build/release/speech-helper")),
  voice: existsSync(join(repo, "native/voice-helper/.build/release/voice-helper")),
});

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
cpSync(join(root, "dist"), join(stage, "dist"), { recursive: true, filter: (src) => !src.endsWith(".map") });
// The rhyming dictionary ships in the renderer (vite.config.ts builds it from data/rhymes); the Rhymes panel can't
// download it. Check it the way the panel reads it.
const rhymeData = join(stage, "dist/renderer/rhymes/rhymes.bin");
if (!existsSync(rhymeData)) throw new Error("dist/renderer/rhymes/rhymes.bin is missing. Run npm run build.");
checkRhymeData(readFileSync(rhymeData));
writeFileSync(join(stage, "package.json"), JSON.stringify({
  name: "cold-open", productName: "Cold Open", version: manifest.version, description: manifest.description,
  license: manifest.license, author: "MindInMotion", type: "module", main: "dist/main/index.js",
}, null, 2));
for (const name of ["LICENSE", "COPYRIGHT", "THIRD_PARTY_NOTICES.md"]) if (existsSync(join(repo, name))) cpSync(join(repo, name), join(stage, name));
// Third-party notices for everything bundled (scripts/prepare-licenses.mjs). A release build must carry them.
const licenses = join(repo, "release/licenses-stage/licenses");
if (existsSync(licenses)) cpSync(licenses, join(stage, "licenses"), { recursive: true });
else if (policy.release) throw new Error("Run node scripts/prepare-licenses.mjs before a release build.");
// The dictionary's BSD-2-Clause and SCOWL notices go in every build that carries it, release or not.
writeRhymeNotices(join(stage, "licenses"));
if (policy.release) {
  const listed = JSON.parse(readFileSync(join(stage, "licenses/components.json"), "utf8")).packages.map((entry) => entry.name);
  for (const source of rhymeSources()) if (!listed.includes(source.name)) throw new Error(`release/licenses-stage predates ${source.name}. Run node scripts/prepare-licenses.mjs again.`);
}

// Helpers ship without debug symbols: their symbol tables name local build paths, and the app has no use for them.
const strip = (file) => execFileSync("/usr/bin/strip", ["-S", "-x", file]);
const builtHelper = join(repo, "native/speech-helper/.build/release/speech-helper");
const helper = join(stage, "speech-helper");
cpSync(builtHelper, helper); strip(helper);
// The cold-open command line shim. The Homebrew cask links Resources/bin/cold-open onto PATH, and that copy runs the
// app it sits in.
const shims = join(stage, "bin"); mkdirSync(shims);
cpSync(join(root, "scripts/cold-open"), join(shims, "cold-open"));
const extraResources = [{ from: helper, to: "speech-helper" }, { from: shims, to: "bin" }];

const voiceBuild = join(repo, "native/voice-helper/.build/release");
const voiceStage = join(stage, "voice-resources"); mkdirSync(voiceStage, { recursive: true });
for (const name of readdirSync(voiceBuild)) if (name === "voice-helper" || /\.(bundle|metallib|dylib)$/.test(name)) cpSync(join(voiceBuild, name), join(voiceStage, name), { recursive: true });
for (const name of readdirSync(voiceStage)) if (name === "voice-helper" || name.endsWith(".dylib")) strip(join(voiceStage, name));
// MLX loads its Metal library from this bundle. Without it every engine, including Phonon and Kokoro, dies at load.
if (!existsSync(join(voiceStage, "mlx-swift_Cmlx.bundle/Contents/Resources/default.metallib"))) {
  throw new Error("Voice helper is missing mlx-swift_Cmlx.bundle/Contents/Resources/default.metallib. Rebuild it with `swift build -c release` (not --build-system native) in native/voice-helper.");
}
extraResources.push({ from: voiceStage, to: "voice-helper" });

// AppKit's tab state for the main process (native/window-tabs). It is a few kilobytes and builds in a second.
execFileSync(join(repo, "native/window-tabs/build.sh"), { stdio: "inherit" });
extraResources.push({ from: join(repo, "native/window-tabs/build/window_tabs.node"), to: "window-tabs/window_tabs.node" });

// The Mac's grammar checker for the Proofread panel (native/grammar-helper). Small, and quick to build.
execFileSync(join(repo, "native/grammar-helper/build.sh"), { stdio: "inherit" });
const grammar = join(stage, "grammar-helper");
cpSync(join(repo, "native/grammar-helper/build/grammar-helper"), grammar); strip(grammar);
extraResources.push({ from: grammar, to: "grammar-helper" });

const document = (ext, name, role = "Editor", rank = "Default") => ({ ext, name, role, rank, icon: join(root, "build/icon.icns") });

const fused = policy.release || process.env.SCREENPLAY_FUSES === "1";
// electron-builder calls this when the app is assembled, before it sets the fuses and signs. The packaged-app test
// drives the app with Playwright, which attaches through --inspect, and the finished app refuses --inspect. So the
// test runs here, on the files that ship, with every fuse but that one already set. scripts/verify-release.mjs
// checks the record written below against the app.asar that ships.
async function testBeforeSealing(context) {
  const app = join(context.appOutDir, "Cold Open.app");
  const { enableNodeCliInspectArguments, ...testable } = releaseFuses;
  // Changing the binary voids its ad hoc signature, and macOS won't run it on Apple silicon until it is re-signed.
  await context.packager.addElectronFuses(context, await context.packager.generateFuseConfig({ ...testable, resetAdHocDarwinSignature: true }));
  execFileSync(process.execPath, [join(root, "scripts/test-packaged-basic.mjs"), "--full", app], { stdio: "inherit" });
  writeFileSync(join(root, "release/packaged-test.json"), JSON.stringify({ version: manifest.version, asar: sha256(join(app, "Contents/Resources/app.asar")) }) + "\n");
}

await build({
  targets: Platform.MAC.createTarget(["dmg", "dir"]),
  projectDir: stage,
  publish: "never",
  config: {
    // Unchanged on purpose: the bundle identifier ties the app to its macOS keychain items, permissions and signing.
    appId: "tv.mindinmotion.inklot",
    forceCodeSigning: policy.release,
    electronVersion,
    electronLanguages: ["en", "en_GB"],
    productName: "Cold Open",
    // No spaces: the DMG name ends up in download URLs and the Homebrew cask.
    artifactName: "ColdOpen-${version}.${ext}",
    directories: { output: join(root, "release"), buildResources: join(root, "build") },
    files: ["dist/**", "package.json", "LICENSE", "COPYRIGHT", "THIRD_PARTY_NOTICES.md", "licenses/**"],
    extraResources,
    asar: true,
    npmRebuild: false,
    // Set after afterPack and before signing, so the signature covers them. An unsigned build re-signs ad hoc.
    electronFuses: fused ? { ...releaseFuses, resetAdHocDarwinSignature: !policy.signed } : undefined,
    afterPack: fused ? testBeforeSealing : undefined,
    mac: {
      category: "public.app-category.productivity",
      // The bundled speech helper needs macOS 14; the voice helper checks for 15 itself.
      minimumSystemVersion: "14.0",
      icon: join(root, "build/icon.icns"),
      target: ["dmg", "dir"],
      identity: policy.signed ? undefined : null,
      hardenedRuntime: policy.signed,
      notarize: policy.release,
      entitlements: join(root, "build/entitlements.mac.plist"),
      entitlementsInherit: join(root, "build/entitlements.inherit.plist"),
      extendInfo: {
        NSMicrophoneUsageDescription: "Cold Open uses the microphone when you dictate scenes.",
        NSLocalNetworkUsageDescription: "Cold Open connects to co-writers or a paired phone only when you start sharing.",
      },
    },
    protocols: [{ name: "Cold Open co-writing invite", schemes: ["screenplay"] }],
    fileAssociations: [
      document("screenplay", "Screenplay", "Editor", "Owner"),
      document("fdx", "Final Draft Document", "Editor", "Alternate"),
      document("fountain", "Fountain Screenplay", "Editor", "Alternate"),
      document("highland", "Highland Document", "Viewer", "Alternate"),
      document("fadein", "Fade In Document", "Viewer", "Alternate"),
      document("osf", "Open Screenplay Format", "Viewer", "Alternate"),
      document("celtx", "Celtx Project", "Viewer", "Alternate"),
      document("coldopentakes", "Cold Open Takes", "Viewer", "Alternate"),
      // Takes files an iPhone made before the rename still open in Finder.
      document("inklottakes", "Cold Open Takes", "Viewer", "Alternate"),
    ],
  },
});
// electron-builder signs and notarizes the app (stapled before it goes into the DMG, so it opens offline after a
// copy) but not the DMG. A release signs, notarizes and staples the DMG too, so Gatekeeper accepts the download itself.
if (policy.release) {
  const dmg = join(root, "release", `ColdOpen-${manifest.version}.dmg`);
  const identities = execFileSync("security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" })
    .split("\n").map((line) => /"(Developer ID Application: [^"]+)"/.exec(line)?.[1]).filter(Boolean);
  const identity = process.env.SCREENPLAY_SIGN_IDENTITY ?? (identities.length === 1 ? identities[0] : undefined);
  if (!identity) throw new Error("Set SCREENPLAY_SIGN_IDENTITY to one Developer ID Application identity.");
  // The API key is a file, so it also works while the Mac's screen is locked. A keychain profile does not.
  const { APPLE_API_KEY: key, APPLE_API_KEY_ID: keyId, APPLE_API_ISSUER: issuer, APPLE_KEYCHAIN_PROFILE: profile } = process.env;
  const login = key && keyId && issuer ? ["--key", key, "--key-id", keyId, "--issuer", issuer] : profile ? ["--keychain-profile", profile] : undefined;
  if (!login) throw new Error("Notarizing the DMG needs APPLE_API_KEY, APPLE_API_KEY_ID and APPLE_API_ISSUER, or APPLE_KEYCHAIN_PROFILE.");
  execFileSync("codesign", ["--force", "--sign", identity, "--timestamp", dmg], { stdio: "inherit" });
  const submitted = JSON.parse(execFileSync("xcrun", ["notarytool", "submit", dmg, ...login, "--output-format", "json"], { encoding: "utf8" }));
  console.log(`Notarizing the DMG (submission ${submitted.id}).`);
  // Poll rather than hold one --wait connection, so sleep or a dropped network only pauses the wait.
  let status;
  for (;;) {
    try { status = JSON.parse(execFileSync("xcrun", ["notarytool", "info", submitted.id, ...login, "--output-format", "json"], { encoding: "utf8" })).status; }
    catch { status = undefined; }
    if (status && status !== "In Progress") break;
    execFileSync("/bin/sleep", ["30"]);
  }
  if (status !== "Accepted") {
    const log = execFileSync("xcrun", ["notarytool", "log", submitted.id, ...login], { encoding: "utf8" });
    throw new Error(`DMG notarization ${status}:\n${log}`);
  }
  execFileSync("xcrun", ["stapler", "staple", dmg], { stdio: "inherit" });
}
console.log(`Built into ${join(root, "release")}`);
