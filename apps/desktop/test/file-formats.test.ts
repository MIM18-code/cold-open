import assert from "node:assert/strict";
import { test } from "node:test";
import { readSession, windowTitle } from "../src/renderer/features/file/formats.ts";

test("exchange files show their extension in the window title, so a master and its FDX copy differ", () => {
  assert.equal(windowTitle("Draft", null), "Draft");
  assert.equal(windowTitle("Draft", "/scripts/Draft.screenplay"), "Draft");
  assert.equal(windowTitle("Draft", "/scripts/Draft.fdx"), "Draft.fdx");
  assert.equal(windowTitle("Draft", "/scripts/Draft.fountain"), "Draft.fountain");
});

test("an FDX the XML reader rejects opens with a message a writer can act on", () => {
  const data = new TextEncoder().encode("not an XML screenplay");
  assert.throws(() => readSession({ path: "/tmp/broken.fdx", name: "broken.fdx", data }), (error: Error) => {
    assert.equal(error.message, "It isn't a Final Draft file Cold Open can read. It may be damaged, or saved by another program.");
    return true;
  });
  const wrongRoot = new TextEncoder().encode('<?xml version="1.0"?><Other/>');
  assert.throws(() => readSession({ path: "/tmp/other.fdx", name: "other.fdx", data: wrongRoot }), /isn't a Final Draft file/);
});

test("the Windows title omits drive letters and folder names", () => {
  assert.equal(windowTitle("Draft", "C:\\Screenplays\\Draft.fdx"), "Draft.fdx");
  assert.equal(windowTitle("Draft", "\\\\server\\share\\Draft.screenplay"), "Draft");
});
