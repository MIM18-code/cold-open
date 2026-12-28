// What a failed save, open or folder sync says. The files and permissions here are real, so the codes are macOS's own.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { readError, saveError, syncError } from "../src/main/file-errors.ts";
import { fileWriter } from "../src/main/file-writer.ts";
import { readChosenFile } from "../src/main/safe-fs.ts";

const failure = (code: string) => Object.assign(new Error(`${code}: raw text, open '/x/Night Bus.screenplay.saving-1-ab'`), { code });
const text = (error: unknown) => (error as Error).message;

test("a save that can't reach or change its file says so by name, without the temporary file", async () => {
  const folder = mkdtempSync(join(tmpdir(), "file-errors-"));
  const path = join(folder, "Night Bus.screenplay");
  const hash = createHash("sha256").update("saved").digest("hex");
  const write = fileWriter(() => true);
  const save = (expected?: string) => write(null, path, "new", expected).then(() => "saved", async (error) => text(await saveError(error, path)));
  const locked = "Night Bus.screenplay wasn't saved because the file or its folder is locked or read-only.";
  try {
    writeFileSync(path, "saved");
    chmodSync(folder, 0o555);
    assert.equal(await save(hash), locked);
    chmodSync(folder, 0o755);
    if (process.platform === "darwin") {
      execFileSync("chflags", ["uchg", path]);
      assert.equal(await save(hash), locked);
      execFileSync("chflags", ["nouchg", path]);
    }
    chmodSync(path, 0o000);
    assert.equal(await save(hash), locked);
    chmodSync(path, 0o644);
    writeFileSync(path, "someone else's");
    assert.match(await save(hash), /^FILE_CHANGED:/, "a changed file on disk is still a conflict");
    renameSync(path, join(folder, "Renamed.screenplay"));
    assert.equal(await save(hash), "Night Bus.screenplay wasn't saved because it was moved, renamed or deleted, or its drive isn't connected.");
    assert.deepEqual(readdirSync(folder), ["Renamed.screenplay"]);
    rmSync(folder, { recursive: true });
    assert.equal(await save(), "Night Bus.screenplay wasn't saved because its folder can't be found.");
  } finally { rmSync(folder, { recursive: true, force: true }); }
  assert.equal(text(await saveError(failure("ENOSPC"), path)), "Night Bus.screenplay wasn't saved because the disk is full.");
  assert.equal(text(await saveError(failure("EROFS"), path)), locked);
  assert.equal(text(await saveError(failure("EIO"), path, "The recovery copy")), "The recovery copy wasn't saved because of a disk error (EIO).");
  const own = new Error("Choose where to save with the Save dialog first.");
  assert.equal(await saveError(own, path), own);
});

test("a file that can't be read is named without its path", async () => {
  const folder = mkdtempSync(join(tmpdir(), "file-errors-"));
  const path = join(folder, "Locked.screenplay");
  const open = () => readChosenFile(path).then(() => "opened", (error) => text(readError(error, path)));
  try {
    assert.equal(await open(), "Locked.screenplay can't be found.");
    writeFileSync(path, "x");
    chmodSync(path, 0o000);
    assert.equal(await open(), "You don't have permission to read Locked.screenplay.");
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test("folder sync errors say what to do", () => {
  assert.equal(text(syncError(failure("ENOENT"))), "The sync folder is missing. Click Retry folder sync to recreate it.");
  assert.match(text(syncError(failure("EPERM"))), /locked or read-only/);
  assert.match(text(syncError(failure("ENOSPC"))), /disk is full/);
  const own = new Error("Folder sync is off for this script.");
  assert.equal(syncError(own), own);
});
