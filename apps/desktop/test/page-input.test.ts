// What the page sends to the main process is read as data: a tampered page can send anything.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { fileWriter } from "../src/main/file-writer.ts";
import { isWebUrl, menuCommands, openFailedMessage, orderMenuSections, pickErrorRecipient } from "../src/main/page-input.ts";
import { scriptFromFile } from "../src/renderer/features/compare/load.ts";

test("only an http or https address with a host opens in the browser", () => {
  for (const url of ["https://example.com", "http://example.com/a?b", "HTTPS://example.com"]) assert.equal(isWebUrl(url), true, url);
  for (const url of ["https:example.com", "https:/example.com", "https://", "https:// example.com", "file:///etc/hosts", "javascript:alert(1)", "", 7, null, undefined])
    assert.equal(isWebUrl(url), false, String(url));
});

test("a menu list that is not a list of commands builds no menu items", () => {
  assert.deepEqual(menuCommands("File"), []);
  assert.deepEqual(menuCommands({ length: 1, 0: { id: "a", label: "A", menu: "File" } }), []);
  const kept = menuCommands([
    { id: "file.save", label: "Save", menu: "File", accelerator: "CmdOrCtrl+S", group: "save", enabled: true, checked: false },
    { id: "x", label: "No such menu", menu: "Window" },
    { id: 4, label: "Bad id", menu: "File" },
    { id: "y", label: { toString: () => "boom" }, menu: "File" },
    null, "text", 3,
    { id: "edit.copy", label: "Copy", menu: "Edit", accelerator: 12, enabled: "yes", click: () => undefined },
  ]);
  assert.deepEqual(kept, [
    { id: "file.save", label: "Save", menu: "File", accelerator: "CmdOrCtrl+S", group: "save", enabled: true, checked: false },
    { id: "edit.copy", label: "Copy", menu: "Edit" },
  ]);
});

test("a write that waited in the queue checks its destination again before it writes", async () => {
  const folder = mkdtempSync(join(tmpdir(), "file-writer-"));
  const path = join(folder, "Script.screenplay");
  try {
    let allowed = true;
    const write = fileWriter(() => allowed);
    const first = write(null, path, "one");
    // Asked for while the folder was still allowed; by the time it runs, it is not.
    const second = write(null, path, "two");
    await first;
    allowed = false;
    await assert.rejects(second, /Save dialog/);
    assert.equal(readFileSync(path, "utf8"), "one", "the refused write left the file alone");
    assert.throws(() => write(null, path, "three"), /Save dialog/);
    allowed = true;
    await write(null, path, "four");
    assert.equal(readFileSync(path, "utf8"), "four");
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test("orderMenuSections orders groups by menu layout and keeps order inside each group", () => {
  const fileSections = orderMenuSections("File", [
    { id: "backlot.handoff", label: "Review Draft in Backlot…", menu: "File", group: "export" },
    { id: "collab.share", label: "Share for Co-writing…", menu: "File", group: "collab" },
    { id: "template.new", label: "New from Template…", menu: "File", group: "template" },
    { id: "file.new", label: "New", menu: "File", group: "new" },
    { id: "file.open", label: "Open…", menu: "File", group: "open" },
    { id: "file.save", label: "Save", menu: "File", group: "save" },
    { id: "file.exportFdx", label: "Export Final Draft (.fdx)…", menu: "File", group: "export-primary" },
    { id: "print.exportPdf", label: "Export PDF…", menu: "File", group: "export-pdf" },
    { id: "writing.newTab", label: "New Document Tab", menu: "File", group: "files" },
    { id: "file.reveal", label: "Show in Finder", menu: "File", group: "reveal" },
  ]);
  assert.deepEqual(fileSections.map((s) => s.map((c) => c.id)), [
    ["file.new", "writing.newTab", "template.new", "file.open"],
    ["file.save"],
    ["print.exportPdf", "file.exportFdx", "backlot.handoff"],
    ["collab.share"],
    ["file.reveal"],
  ]);

  const prodSections = orderMenuSections("Production", [
    { id: "revisions.moveConflicts", label: "Scene Move Conflicts…", menu: "Production", group: "conflicts" },
    { id: "revisions.lockPages", label: "Lock Pages", menu: "Production", group: "locking" },
    { id: "revisions.mode", label: "Revision Mode", menu: "Production", group: "revisions" },
    { id: "custom.extra", label: "Extra", menu: "Production", group: "custom" },
  ]);
  assert.deepEqual(prodSections.map((s) => s.map((c) => c.id)), [
    ["revisions.mode"],
    ["revisions.lockPages"],
    ["revisions.moveConflicts"],
    ["custom.extra"],
  ]);
});

test("Compare Drafts refuses a damaged .screenplay file instead of reading it as Fountain", () => {
  assert.throws(
    () => scriptFromFile({ path: "/tmp/damaged.screenplay", name: "damaged.screenplay", data: new Uint8Array([0, 1, 2, 3]) }),
    /not a screenplay file/i,
  );
});

test("openFailedMessage uses main's fixed wording and file name without renderer text", () => {
  assert.equal(
    openFailedMessage("broken.fdx"),
    "Couldn't open broken.fdx. It may be damaged, or not a script Cold Open can read.",
  );
});

test("pickErrorRecipient skips windows that are still opening or already pending close", () => {
  // Window 1 failed first, left openingWindows, and is pending its deferred close (closing: true) when window 2 fails.
  assert.equal(
    pickErrorRecipient(2, [
      { id: 1, focused: true, opening: false, closing: true },
      { id: 2, focused: false, opening: false, closing: true },
    ]),
    null,
  );
  // A second still-opening window is also skipped.
  assert.equal(
    pickErrorRecipient(1, [
      { id: 1, focused: false, opening: false, closing: true },
      { id: 2, focused: true, opening: true, closing: false },
    ]),
    null,
  );
  // Prefers a settled opener, otherwise falls back to a focused settled window.
  assert.equal(
    pickErrorRecipient(3, [
      { id: 1, focused: false, opening: false, closing: false },
      { id: 2, focused: true, opening: false, closing: false },
      { id: 3, focused: false, opening: false, closing: true },
    ], 1),
    1,
  );
  assert.equal(
    pickErrorRecipient(3, [
      { id: 1, focused: false, opening: false, closing: true },
      { id: 2, focused: true, opening: false, closing: false },
      { id: 3, focused: false, opening: false, closing: true },
    ], 1),
    2,
  );
});
