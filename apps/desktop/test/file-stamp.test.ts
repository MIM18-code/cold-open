import assert from "node:assert/strict";
import { test } from "node:test";
import { fileStamp } from "../src/main/file-stamp.ts";

const file = { ino: 71, dev: 80, size: 500, mtimeMs: 1000, ctimeMs: 3000 };

test("a whole-second file time can only be cached after its write interval has passed", () => {
  assert.equal(fileStamp(file, 3000), undefined);
  assert.equal(fileStamp(file, 4900), undefined);
  assert.equal(fileStamp(file, 1200), undefined);
  assert.ok(fileStamp(file, 5001));
  assert.ok(fileStamp({ ...file, ctimeMs: 3000.013 }, 3001));
});

test("replacing, moving or rewriting a file changes its cache entry", () => {
  for (const key of Object.keys(file) as (keyof typeof file)[]) {
    assert.notEqual(fileStamp(file), fileStamp({ ...file, [key]: file[key] + 1 }), key);
  }
});
