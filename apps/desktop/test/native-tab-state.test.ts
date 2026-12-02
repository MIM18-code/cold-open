import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { loadNativeTabState } from "../src/main/native-tabs.ts";

test("without the native add-on, tab state falls back to the app's tracker", () => {
  assert.equal(loadNativeTabState(join(import.meta.dirname, "missing.node")), undefined);
});

test("the native add-on loads and answers nothing for a handle that isn't a window", { skip: process.platform !== "darwin" }, () => {
  const path = join(import.meta.dirname, "../../../native/window-tabs/build/window_tabs.node");
  if (!existsSync(path)) return;
  const read = loadNativeTabState(path);
  assert.ok(read);
  assert.equal(read({ getNativeWindowHandle: () => Buffer.alloc(8) }), null);
});
