import test from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error plain JavaScript release script
import { publicPath, secretPath, findSecrets } from "../../../scripts/release-source.mjs";
// @ts-expect-error plain JavaScript release script
import { checkContents } from "../../../scripts/verify-release.mjs";
import { copyFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

test("the public source snapshot takes the app, packages, helpers and notices, not internal notes or build output", () => {
  for (const path of ["apps/desktop/src/main/index.ts", "apps/desktop/test/autocomplete.test.ts", "packages/engine/src/fdx.ts",
    "packages/engine/test/fixtures/synthetic.fdx", "native/voice-helper/Package.swift", "LICENSE", "THIRD_PARTY_NOTICES.md",
    "docs/guide/sample/Night-Ferry.fountain", "docs/guide/sample/Night-Ferry-tagged.fdx", "docs/guide/videos/cowriting-tailscale.mp4",
    "docs/NATIVE_SOURCE.md", "docs/sync-protocol.md", "docs/phone-remote/script-light.png", "scripts/verify-release.mjs", "scripts/build-helpers.sh",
    "apps/desktop/data/rhymes/cmudict.dict", "apps/desktop/data/rhymes/common-words.txt", "apps/desktop/data/rhymes/sources.json",
    "apps/desktop/scripts/rhyme-data.mjs", "apps/desktop/scripts/check-rhyme-data.mjs", "licenses/cmudict-LICENSE", "licenses/scowl-Copyright"]) assert.ok(publicPath(path), path);
  for (const path of ["docs/product-decisions.md", "docs/Backlot_Writers_Block_integration_plan.docx", "docs/verification/consolidation.json",
    "docs/guide/sample/other.fdx", "docs/guide/sample/Night-Ferry-draft.fountain", "docs/guide/sample/local.screenplay",
    "docs/guide/videos/other.mp4", "docs/guide/videos/cowriting-tailscale.narration-draft.m4a",
    "bench/e2e.ts", "apps/desktop/bench/editing.mjs", "terra-prompt-new-features.md", "apps/desktop/release/ColdOpen.dmg", "apps/desktop/dist/main/index.js",
    "native/voice-helper/.build/release/voice-helper", ".claude/worktrees/x/README.md", "scripts/private-text.json", "README.md"]) assert.ok(!publicPath(path), path);
});

test("only the published copies of the guide samples pass the release check", () => {
  const tree = mkdtempSync(join(tmpdir(), "release-samples-"));
  try {
    const samples = join(tree, "docs/guide/sample");
    mkdirSync(samples, { recursive: true });
    for (const file of ["Night-Ferry.fountain", "Night-Ferry-tagged.fdx"]) {
      copyFileSync(new URL(`../../../docs/guide/sample/${file}`, import.meta.url), join(samples, file));
    }
    const video = "docs/guide/videos/cowriting-tailscale.mp4";
    mkdirSync(dirname(join(tree, video)), { recursive: true });
    copyFileSync(new URL(`../../../${video}`, import.meta.url), join(tree, video));
    checkContents(tree);
    writeFileSync(join(tree, video), "unreviewed footage");
    assert.throws(() => checkContents(tree), /Unexpected guide sample/);
    rmSync(join(tree, video));
    writeFileSync(join(samples, "other.fdx"), "unpublished");
    assert.throws(() => checkContents(tree), /Script file outside test fixtures/);
    rmSync(join(samples, "other.fdx"));
    writeFileSync(join(samples, "Night-Ferry.fountain"), "changed");
    assert.throws(() => checkContents(tree), /Unexpected guide sample/);
  } finally { rmSync(tree, { recursive: true, force: true }); }
});

test("private audit patterns stay out of the public verifier", async (t) => {
  const { existsSync, readFileSync } = await import("node:fs");
  const path = new URL("../../../scripts/private-text.json", import.meta.url);
  if (!existsSync(path)) { t.skip("Private audit patterns are intentionally absent from the public source."); return; }
  const list: string[] = JSON.parse(readFileSync(path, "utf8")).patterns;
  const verifier = readFileSync(new URL("../../../scripts/verify-release.mjs", import.meta.url), "utf8");
  for (const pattern of list) assert.ok(!new RegExp(pattern).test(verifier), pattern);
});

// Fake keys are assembled at run time so this file, which is itself published, never holds one.
const fake = (...parts: string[]) => parts.join("");

test("credentials and local config files stop the public source, and ordinary files don't", () => {
  for (const path of ["apps/desktop/.env", "apps/desktop/.env.local", "apps/mobile/.env.production", "apps/desktop/build/cert.p12",
    "apps/desktop/signing/AuthKey_ABC123.p8", "apps/mobile/ios/App.mobileprovision", "apps/desktop/server.key", "apps/desktop/tls.pem",
    "native/speech-helper/id_ed25519", "apps/desktop/.npmrc", "apps/desktop/.claude-local/settings.local.json",
    "apps/desktop/credentials.json", "packages/relay/secrets.json", "scripts/private-text.json"]) assert.ok(secretPath(path), path);
  for (const path of ["apps/desktop/.env.example", "apps/desktop/src/main/index.ts", "apps/desktop/src/main/secret-store.ts",
    "apps/desktop/test/recent-files.test.ts", "native/speech-helper/id_ed25519.pub", "package.json", ".gitignore",
    "apps/desktop/src/renderer/features/assistant/keys.ts"]) assert.ok(!secretPath(path), path);
});

test("a committed .env or a live-looking key in a public file is reported; placeholders are not", () => {
  const base = mkdtempSync(join(tmpdir(), "release-source-"));
  try {
    const put = (path: string, text: string) => { mkdirSync(dirname(join(base, path)), { recursive: true }); writeFileSync(join(base, path), text); return path; };
    const clean = [
      put("apps/desktop/src/a.ts", "const header = '" + fake("-----BEGIN OPENSSH ", "PRIVATE KEY-----") + "';"),
      put("apps/desktop/src/b.ts", "placeholder: '" + fake("sk-", "...") + "'"),
      put("apps/desktop/test/c.ts", "const key = '" + fake("sk-", "test") + "';"),
    ];
    assert.deepEqual(findSecrets(base, clean), []);
    const leaked = [
      put("apps/desktop/.env", "OPENAI_API_KEY=x"),
      put("apps/desktop/src/openai.ts", "const k = '" + fake("sk-proj-", "A".repeat(40)) + "';"),
      put("apps/desktop/src/aws.ts", fake("AKIA", "ABCDEFGHIJKLMNOP")),
      put("packages/relay/gh.ts", fake("ghp_", "a".repeat(36))),
      put("apps/desktop/fixture.txt", fake("-----BEGIN RSA ", "PRIVATE KEY-----\n", "M".repeat(64))),
    ];
    const found = findSecrets(base, [...clean, ...leaked]);
    assert.equal(found.length, leaked.length, found.join("\n"));
    for (const path of leaked) assert.ok(found.some((line: string) => line.startsWith(path)), path);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
