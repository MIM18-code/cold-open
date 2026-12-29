import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { plainText } from "@screenplay/engine";
import { CliError, cliArguments, EXIT } from "../src/main/cli/args.ts";
import { describePdf, importPdf } from "../src/main/cli/import-pdf.ts";
import { titleFields } from "../src/renderer/features/title-page/titlepage.ts";
import { readSession } from "../src/renderer/features/file/formats.ts";

function setup(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "read screenplay "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const input = "Draft #1.pdf";
  writeFileSync(join(cwd, input), "%PDF-fixture");
  const page = (...lines: [number, number, string][]) => ({
    width: 612, height: 792, items: lines.map(([x, y, text]) => ({ x, y, text, width: text.length * 7, height: 12 })),
  });
  const title = page([270, 234, "NIGHT TRAIN"], [265, 270, "Written by"], [265, 288, "Alex Kay"]);
  const scene = page([520, 28, "1."], [54, 80, "7A"], [108, 80, "INT. TRAIN - NIGHT"], [525, 80, "7A"], [108, 104, "A lamp swings."]);
  const run = (args: string[], pages = [title, scene]) => importPdf([input, ...args], cwd, async bytes => {
    assert.equal(new TextDecoder().decode(bytes), "%PDF-fixture");
    return pages;
  });
  return { cwd, input, title, scene, page, run };
}

test("the command reaches the importer after Chromium switches and previews before writing", async t => {
  const { cwd, input, run } = setup(t);
  const args = ["import-pdf", input, "--lines"];
  assert.deepEqual(cliArguments(["Cold Open", "--user-data-dir=tmp", ...args], true), args);
  assert.deepEqual(cliArguments(["Electron", "desktop", ...args], false), args);
  const preview = await run([]);
  assert.equal(preview.output, undefined);
  assert.equal(preview.titlePage, true);
  assert.equal(preview.lines, undefined);
  assert.equal(preview.titleFields, undefined);
  assert.equal(preview.removedHeaders, 1);
  assert.equal(preview.scenes, 1);
  const all = await run(["--title", "no", "--keep-headers", "--lines"]);
  assert.equal(all.removedHeaders, 0);
  assert.equal(all.titlePage, false);
  assert.equal(all.lines![0]!.text, "NIGHT TRAIN");
  assert.equal(readFileSync(join(cwd, input), "utf8"), "%PDF-fixture");
});

test("the preview identifies the numbered scene and the exact file used for export", async t => {
  const { cwd, run, input } = setup(t);
  const preview = await run(["--lines"]);
  assert.deepEqual(preview.lines![0], { line: 1, type: "sceneHeading", sceneNumber: "7A", text: "INT. TRAIN - NIGHT" });
  assert.equal(preview.titleFields![0]!.values[0], "NIGHT TRAIN");
  assert.match(describePdf(preview), /#7A  INT\. TRAIN/);
  const guard = ["--expect-hash", preview.sourceHash, "--out"];
  await run([...guard, "First.fdx"]);
  writeFileSync(join(cwd, input), "%PDF-revised");
  await assert.rejects(run([...guard, "Stale.fdx"]), /PDF changed/);
  assert.equal(existsSync(join(cwd, "Stale.fdx")), false);
});

test("native, FDX and Fountain copies reopen with the same scene and cannot replace existing files", async t => {
  const { cwd, run } = setup(t);
  for (const name of ["Copy.screenplay", "Copy.fdx", "Copy.fountain"]) {
    const result = await run(["--out", name]);
    const path = join(cwd, name);
    assert.equal(result.output, path);
    const data = readFileSync(path);
    const { session } = readSession({ path, name, data });
    try {
      const { paragraphs } = session.script();
      assert.deepEqual(paragraphs.map(p => [p.type, plainText(p.runs)]), [
        ["sceneHeading", "INT. TRAIN - NIGHT"], ["action", "A lamp swings."],
      ]);
      assert.equal(paragraphs[0]!.sceneNumber, "7A");
      assert.ok(titleFields(session.script()).some(field => field.values.includes("NIGHT TRAIN")));
      assert.deepEqual(session.doc.validate(), []);
    } finally { session.destroy(); }
    if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o077, 0);
    await assert.rejects(run(["--out", name]), (e: unknown) => e instanceof CliError && e.code === EXIT.output);
    assert.deepEqual(readFileSync(path), data);
  }
});

test("a partial scan names every unreadable page and cannot silently export a partial script", async t => {
  const { cwd, run, scene, page } = setup(t);
  const mixed = [scene, page(), page([510, 26, "3."])];
  const preview = await run([], mixed);
  assert.deepEqual(preview.emptyPages, [2, 3]);
  assert.match(preview.warnings[0]!, /2, 3/);
  const save = ["--out", "Partial.fdx"];
  await assert.rejects(run(save, mixed), (e: unknown) => e instanceof CliError && e.code === EXIT.script);
  assert.equal(existsSync(join(cwd, "Partial.fdx")), false);
  await assert.rejects(run([...save, "--allow-blank-pages"], [page()]), /OCR/);
  assert.equal(existsSync(join(cwd, "Partial.fdx")), false);
  assert.deepEqual((await run([...save, "--allow-blank-pages"], mixed)).emptyPages, [2, 3]);
});

test("malformed options, repeat outputs and attempts to force an overwrite are refused", async t => {
  const { run, input } = setup(t);
  for (const args of [["--title", "sometimes"], ["--title", "no", "--title", "yes"],
    ["--out", input], ["--out", "a.fdx", "--out", "b.fdx"], ["--expect-hash", "abc"], ["--force"], ["extra.pdf"]]) {
    await assert.rejects(run(args), (e: unknown) => e instanceof CliError && e.code === EXIT.usage);
  }
});
