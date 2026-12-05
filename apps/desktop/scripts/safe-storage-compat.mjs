// Checks inside Electron that a string sealed with safeStorage's synchronous encryptString (what beta 29 and earlier used
// for AI keys and the ChatGPT connection) opens with the asynchronous decryptStringAsync the app uses now.
// Run: npx electron apps/desktop/scripts/safe-storage-compat.mjs
// It never touches Cold Open's keychain item or user data: the app name is a probe name, user data goes to a temporary
// folder, the secret is a throwaway string, and the probe's keychain item is deleted at the end.
import { app, safeStorage } from "electron";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const name = "Cold Open safeStorage probe";
const profile = mkdtempSync(join(tmpdir(), "co-safe-storage-"));
app.setName(name);
app.setPath("userData", profile);
app.setPath("sessionData", profile);

const lines = [];
const check = (ok, text) => { lines.push(`${ok ? "PASS" : "FAIL"} ${text}`); return ok; };
let failed = false;
app.whenReady().then(async () => {
  try {
    const secret = `throwaway-${Math.random().toString(36).slice(2)}`;
    lines.push(`Electron ${process.versions.electron}, Chromium ${process.versions.chrome}, Node ${process.versions.node}`);
    failed ||= !check(safeStorage.isEncryptionAvailable(), "synchronous encryption is available");
    const oldSeal = safeStorage.encryptString(secret);
    failed ||= !check(await safeStorage.isAsyncEncryptionAvailable(), "asynchronous encryption is available");
    const opened = await safeStorage.decryptStringAsync(oldSeal);
    failed ||= !check(opened.result === secret, `decryptStringAsync opens what encryptString sealed (shouldReEncrypt ${opened.shouldReEncrypt})`);
    const newSeal = await safeStorage.encryptStringAsync(secret);
    failed ||= !check((await safeStorage.decryptStringAsync(newSeal)).result === secret, "decryptStringAsync opens what encryptStringAsync sealed");
    // Not needed by the app, but it says whether a build going back to the synchronous calls could still read new seals.
    let back = "";
    try { back = safeStorage.decryptString(newSeal); } catch (error) { back = `threw: ${error.message}`; }
    lines.push(`INFO decryptString on an encryptStringAsync seal: ${back === secret ? "opens" : back}`);
  } catch (error) {
    failed = true; lines.push(`FAIL ${error?.stack ?? error}`);
  } finally {
    for (const line of lines) console.log(line);
    try {
      execFileSync("/usr/bin/security", ["delete-generic-password", "-s", `${name} Safe Storage`], { stdio: "ignore" });
      console.log(`Removed the probe's keychain item "${name} Safe Storage".`);
    } catch { console.log(`No keychain item "${name} Safe Storage" to remove.`); }
    rmSync(profile, { recursive: true, force: true });
    app.exit(failed ? 1 : 0);
  }
});
