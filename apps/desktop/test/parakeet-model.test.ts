import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import {
  defaultParakeetManifest,
  ParakeetModelManager,
  ParakeetModelMissingError,
  parakeetNoticeText,
  type ParakeetManifest,
} from "../src/main/dictation/parakeet-model.ts";

function sha256(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

function fakeManifest(files: Record<string, string>): ParakeetManifest {
  const entries = Object.entries(files).map(([path, body]) => ({
    path,
    sha256: sha256(body),
    size: Buffer.byteLength(body),
  }));
  return {
    revision: "a".repeat(40),
    repo: "FluidInference/parakeet-tdt-0.6b-v3-coreml",
    files: entries,
    totalBytes: entries.reduce((sum, f) => sum + f.size, 0),
  };
}

function fakeFetch(files: Record<string, string>, seenRanges: string[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const match = /\/resolve\/[a-f0-9]{40}\/(.+)$/.exec(url);
    const rel = match ? match[1]!.split("/").map(decodeURIComponent).join("/") : "";
    const content = files[rel];
    if (content === undefined) return new Response("not found", { status: 404 });
    const bytes = Buffer.from(content);
    const range = new Headers(init?.headers).get("range");
    if (range) {
      seenRanges.push(range);
      const offset = Number(/^bytes=(\d+)-$/.exec(range)?.[1] ?? NaN);
      if (Number.isInteger(offset) && offset >= 0 && offset < bytes.length) {
        return new Response(bytes.subarray(offset), {
          status: 206,
          headers: { "content-range": `bytes ${offset}-${bytes.length - 1}/${bytes.length}` },
        });
      }
    }
    return new Response(bytes, { status: 200 });
  }) as typeof fetch;
}

test("default Parakeet manifest has valid pinned hashes and byte sizes", () => {
  const manifest = defaultParakeetManifest();
  assert.equal(manifest.files.length, 20);
  assert.ok(manifest.totalBytes > 600_000_000);
});

test("ParakeetModelManager downloads, resumes partial files, verifies checksums, writes NOTICE.txt, and removes cleanly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "parakeet-model-test-"));
  try {
    const payload = {
      "Encoder_v2.mlmodelc/weights/weight.bin": "0123456789abcdef",
      "parakeet_vocab.json": '{"0":"<blank>"}',
    };
    const manifest = fakeManifest(payload);
    const root = join(dir, "models", "parakeet-tdt-0.6b-v3");
    const ranges: string[] = [];
    const manager = new ParakeetModelManager({ root, manifest, fetchFile: fakeFetch(payload, ranges) });

    const before = await manager.status(true);
    assert.equal(before.installed, false);
    assert.equal(before.required, true);
    await assert.rejects(() => manager.verifiedDirectory(), ParakeetModelMissingError);

    // Seed a partial download to verify HTTP Range resume.
    const partialPath = join(root, "Encoder_v2.mlmodelc/weights/weight.bin.part");
    await mkdir(dirname(partialPath), { recursive: true });
    await writeFile(partialPath, "012345");

    const updates: number[] = [];
    const installedDir = await manager.download((p) => updates.push(p.completedBytes));
    assert.equal(installedDir, root);
    assert.deepEqual(ranges, ["bytes=6-"]);
    assert.equal(updates.at(-1), manifest.totalBytes);

    const notice = await readFile(join(root, "NOTICE.txt"), "utf8");
    assert.equal(notice, parakeetNoticeText(manifest.revision));

    const after = await manager.status(true);
    assert.equal(after.installed, true);
    assert.equal(after.required, false);
    assert.ok(after.diskBytes >= manifest.totalBytes);

    await manager.remove();
    const removed = await manager.status(true);
    assert.equal(removed.installed, false);
    assert.equal(removed.diskBytes, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ParakeetModelManager rejects corrupted downloads and symlinked assets", async () => {
  const dir = await mkdtemp(join(tmpdir(), "parakeet-model-sec-"));
  try {
    const payload = { "parakeet_vocab.json": '{"ok":true}' };
    const manifest = fakeManifest(payload);
    const root = join(dir, "models", "parakeet");
    const badManager = new ParakeetModelManager({
      root,
      manifest,
      fetchFile: fakeFetch({ "parakeet_vocab.json": '{"ok":NOPE}' }),
    });
    await assert.rejects(() => badManager.download(), /failed verification/i);

    const goodManager = new ParakeetModelManager({ root, manifest, fetchFile: fakeFetch(payload) });
    await goodManager.download();
    const asset = join(root, "parakeet_vocab.json");
    await writeFile(asset, '{"ok":NOPE}');
    await assert.rejects(() => goodManager.verifiedDirectory(), ParakeetModelMissingError);
    await writeFile(asset, payload["parakeet_vocab.json"]);
    assert.equal(await goodManager.verifiedDirectory(), root);
    // Planting a symlink in the verified folder must be rejected.
    await symlink("/etc/hosts", join(root, "sneaky"));
    await assert.rejects(() => goodManager.verifiedDirectory(), /Unsafe speech model asset/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ParakeetModelManager preserves partial downloads when a response truncates early", async () => {
  const dir = await mkdtemp(join(tmpdir(), "parakeet-model-trunc-"));
  try {
    const payload = { "Encoder_v2.mlmodelc/weights/weight.bin": "0123456789abcdef" };
    const manifest = fakeManifest(payload);
    const root = join(dir, "models", "parakeet");
    const ranges: string[] = [];
    let attempt = 0;
    const flakyFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      attempt++;
      if (attempt === 1) return new Response(Buffer.from("012345"), { status: 200 });
      return fakeFetch(payload, ranges)(input, init);
    }) as typeof fetch;
    const manager = new ParakeetModelManager({ root, manifest, fetchFile: flakyFetch });
    await assert.rejects(() => manager.download(), /interrupted before finishing/i);
    assert.equal(await readFile(join(root, "Encoder_v2.mlmodelc/weights/weight.bin.part"), "utf8"), "012345");
    await manager.download();
    assert.deepEqual(ranges, ["bytes=6-"]);
    assert.equal((await manager.status(true)).installed, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
