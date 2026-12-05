import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// @ts-expect-error plain JavaScript release script
import { checkArchive, contentSha256, sha256File } from "../../../scripts/prepare-native-source.mjs";

/** A .tar.gz of the given files, with every file's time set to `time`, so two calls differ only in tar metadata. */
function archive(folder: string, name: string, files: Record<string, string>, time: number): string {
  const tree = join(folder, `${name}-tree`);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(tree, path, ".."), { recursive: true });
    writeFileSync(join(tree, path), text);
    utimesSync(join(tree, path), time, time);
  }
  const out = join(folder, `${name}.tar.gz`);
  execFileSync("/usr/bin/tar", ["-czf", out, "-C", tree, ...Object.keys(files)]);
  return out;
}

test("an archive regenerated with the same files passes on its content hash; other files or a missing pin fail with directions", async () => {
  const folder = mkdtempSync(join(tmpdir(), "native-source-"));
  try {
    const files = { "BUILD.gn": "group(\"ffmpeg\")\n", "libavcodec/libopus.c": "/* opus */\n" };
    const kept = archive(folder, "kept", files, 1_700_000_000);
    const fresh = archive(folder, "fresh", files, 1_800_000_000);
    const changed = archive(folder, "changed", { ...files, "libavcodec/libopus.c": "/* changed */\n" }, 1_700_000_000);
    assert.notEqual(await sha256File(kept), await sha256File(fresh), "the two archives differ byte for byte");
    assert.equal(await contentSha256(kept), await contentSha256(fresh), "but hold the same files");
    const source = { file: "ffmpeg-test.tar.gz", url: "https://chromium.googlesource.com/chromium/third_party/ffmpeg/+archive/test.tar.gz", sha256: await sha256File(kept), contentSha256: await contentSha256(kept), prefix: "", required: ["BUILD.gn"] };
    await checkArchive(source, kept);
    await checkArchive(source, fresh);
    await assert.rejects(checkArchive(source, changed), (error: Error) => {
      assert.match(error.message, /ffmpeg-test\.tar\.gz/);
      assert.match(error.message, /files inside differ/);
      assert.match(error.message, /NATIVE_SOURCE_CACHE/);
      return true;
    });
    // Without a content pin a regenerated archive still fails, and the message says why and where the kept copy goes.
    const bytesOnly = { ...source, contentSha256: undefined };
    await assert.rejects(checkArchive(bytesOnly, fresh), (error: Error) => {
      assert.match(error.message, /builds this archive on each request/);
      assert.match(error.message, new RegExp(source.sha256));
      assert.match(error.message, /NATIVE_SOURCE_CACHE/);
      return true;
    });
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
