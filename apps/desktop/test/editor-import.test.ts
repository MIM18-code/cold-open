import assert from "node:assert/strict";
import test from "node:test";
import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js/lib/zip-native.js";
import { deletionMarks, plainText, revisionState } from "@screenplay/engine";
import { decodeNative, encodeNative } from "../src/renderer/core/fileformat.ts";
import { importedSession, inspectEditorFile } from "../src/renderer/features/file/editor-import.ts";
import { readSession } from "../src/renderer/features/file/formats.ts";

async function archive(files: Record<string, string>, level = 6) {
  const out = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
  for (const [name, text] of Object.entries(files)) await out.add(name, new TextReader(text), { level });
  return out.close();
}
const file = (name: string, data: Uint8Array | string) => ({
  name, path: "/scripts/" + name, data: typeof data === "string" ? new TextEncoder().encode(data) : data,
});

test("Highland imports only the current Fountain draft, including notes, and leaves the original unattached", async () => {
  const source = file("Harbor.HIGHLAND", await archive({
    "Harbor.textbundle/text.fountain": "Title: The Harbor\nAuthor: Ari\n\nEXT. DOCK - DAY #12A#\n\nA boat [[which boat?]] drifts.\n\nKIT\nWe missed it.",
    "Harbor.textbundle/revisions/text.fountain": "INT. OLD SCENE - NIGHT",
    "Harbor.textbundle/assets/old.fountain": "INT. CUT - DAY",
    "__MACOSX/._text.fountain": "metadata",
  }));
  const before = source.data.slice();
  const [draft] = await inspectEditorFile(source);
  assert.deepEqual([draft!.format, draft!.name, draft!.scenes, draft!.notes], ["Highland", "Harbor", 1, 1]);
  assert.deepEqual(draft!.script.paragraphs.map(p => p.type), ["sceneHeading", "action", "character", "dialogue"]);
  assert.equal(draft!.script.paragraphs[0]!.sceneNumber, "12A");
  assert.ok(draft!.warnings.join(" ").includes("revision history"));
  const session = importedSession(draft!);
  try {
    assert.deepEqual([session.path, session.format, session.fileHash, session.dirty, session.undo.canUndo()], [null, "screenplay", null, true, false]);
    assert.deepEqual(source.data, before);
    assert.throws(() => readSession(source), /Import Screenplay/);
    assert.throws(() => readSession({ ...source, name: "wrong.txt" }), /isn't a script/);
    // Import Screenplay can't open a Word file either, so the message never sends the writer there.
    assert.throws(() => readSession({ ...source, name: "Letter.docx" }), /Word.*PDF or plain text/);
  } finally { session.destroy(); session.doc.ydoc.destroy(); }
});

test("Highland instructions stay off the printed page and linked files are never read", async () => {
  const [choice] = await inspectEditorFile(file("linked.highland", await archive({
    "text.fountain": "{{HEADER: %p}}\n{{FOOTER: page}}\n\nEXT. HARBOR - DAY\n\n{{INCLUDE: ../notes.fountain}}",
    "notes.fountain": "INT. PRIVATE - NIGHT",
  })));
  assert.equal(choice!.scenes, 1);
  assert.match(choice!.warnings.join(" "), /linked scenes/);
  const ps = choice!.script.paragraphs;
  assert.equal(ps.filter(p => p.type !== "note").map(p => plainText(p.runs)).join(""), "EXT. HARBOR - DAY");
  assert.match(plainText(ps.at(-1)!.runs), /INCLUDE: ..\/notes/);
});

test("a Highland title page under a header line stays the title page", async () => {
  const body = "\n\nEXT. HARBOR - DAY\n\nA boat drifts.";
  for (const top of ["{{HEADER: Harbor}}\n", "{{HEADER: Harbor}}\r\n{{FOOTER: %p}}\r\n\r\n"]) {
    const [choice] = await inspectEditorFile(file("harbor.highland", await archive({ "text.fountain": `${top}Title: The Harbor\nAuthor: Ari${body}` })));
    assert.deepEqual(choice!.script.titlePage.map(f => [f.key, ...f.values]), [["Title", "The Harbor"], ["Author", "Ari"]]);
    const ps = choice!.script.paragraphs;
    assert.deepEqual(ps.filter(p => p.type !== "note").map(p => plainText(p.runs)).filter(Boolean), ["EXT. HARBOR - DAY", "A boat drifts."]);
    assert.match(plainText(ps[0]!.runs), /HEADER: Harbor/);
  }
});

const osf = `<document type="Open Screenplay Format document" version="50">
  <styles><style name="Slug" builtin_index="1"/></styles>
  <paragraphs>
    <para number="17A" synopsis="The last boat"><style basestylename="Slug"/><text>EXT. DOCK - DUSK</text></para>
    <para note="One prop"><style basestyle="Action"/><text>She </text><text italic="1" revision="2">waves.</text><marks><mark revision="2" at="4"/></marks></para>
    <para><style basestyle="Character" dualdialogue="1"/><text>JO</text></para>
    <para><style basestyle="Dialogue"/><text bold="1">Hold it!</text></para>
    <para><style basestyle="Character"/><text>KIT</text></para>
    <para><style basestyle="Dialogue"/><text underline="1">Wait!</text></para>
    <para><style basestyle="Cue card"/><text>Meanwhile...</text></para>
  </paragraphs>
  <titlepage>
    <para><style align="center"/><text>Last Boat</text></para>
    <para><style align="center"/><text>Written by</text></para>
    <para><style align="center"/><text>Ari</text></para>
  </titlepage>
  <lists><revision_colors><revision_color name="Coral" index="2" mark="+"/></revision_colors></lists>
</document>`;

test("Fade In and OSF recover numbered scenes, both style spellings, notes, dual dialogue and used revisions", async () => {
  for (const input of [file("test.fadein", await archive({ "document.xml": osf }, 0)), file("test.osf", osf)]) {
    const [choice] = await inspectEditorFile(input);
    assert.deepEqual([choice!.scenes, choice!.notes], [1, 1]);
    assert.match(choice!.warnings.join(" "), /General/);
    const session = importedSession(choice!);
    const { doc } = decodeNative(encodeNative(session.doc));
    try {
      assert.deepEqual(doc.validate(), []);
      assert.deepEqual(doc.toScript(), session.script());
      const { paragraphs: ps, titlePage } = doc.toScript();
      assert.equal(titlePage.find(t => t.key === "Author")?.values[0], "Ari");
      assert.deepEqual(ps.map(p => p.type), ["sceneHeading", "synopsis", "action", "character", "dialogue", "character", "dialogue", "general"]);
      assert.equal(ps[0]!.sceneNumber, "17A");
      assert.deepEqual(ps[2]!.runs, [{ text: "She " }, { text: "waves.", italic: true, fdx: { RevisionID: "2" } }, { text: "One prop", note: true }]);
      assert.deepEqual(deletionMarks(ps[2]!), [{ setId: "2", offset: 4 }]);
      assert.deepEqual(ps.slice(3, 7).map(p => p.dual?.side), [1, 1, 2, 2]);
      assert.equal(ps[4]!.runs[0]!.bold, true);
      assert.equal(ps[6]!.runs[0]!.underline, true);
      assert.deepEqual(revisionState(doc).sets.map(s => [s.id, s.name, s.mark]), [["2", "Coral", "+"]]);
      assert.equal(revisionState(doc).tracking, false);
    } finally { session.destroy(); session.doc.ydoc.destroy(); doc.ydoc.destroy(); }
  }
});

test("Celtx offers each script separately, without scratch pages, markup, remote resources or scripts", async () => {
  const choices = await inspectEditorFile(file("series.celtx", await archive({
    "project.rdf": "<project/>",
    "script-a.html": '<title>One</title><meta name="Author" content="Ari"><p class="sceneheading" scenestr="8B">EXT. QUAY - DAWN<br>\n</p>' +
      '<p class="action">A &amp; B. <span style="font-style: italic">Kit</span><br>Leaves.<span class="note" text="Props"></span>' +
      '<img src="https://example.invalid/no.png"><script>throw Error()</script></p>',
    "script-b.html": '<title>Two</title><p class="character">SAM</p><p class="dialog">Hello.</p>',
    "scratch-a.html": '<p class="action">Old version</p>',
  })));
  assert.deepEqual(choices.map(c => [c.name, c.scenes, c.notes]), [["One", 1, 1], ["Two", 0, 0]]);
  const [h, a] = choices[0]!.script.paragraphs;
  assert.deepEqual([h?.sceneNumber, plainText(h!.runs)], ["8B", "EXT. QUAY - DAWN"]);
  assert.deepEqual(a!.runs, [{ text: "A & B. " }, { text: "Kit", italic: true }, { text: "\nLeaves." }, { text: "Props", note: true }]);
  assert.equal(choices[1]!.script.paragraphs[1]!.type, "dialogue");
});

test("a damaged Celtx entry leaves the other scripts available with a warning", async () => {
  const data = await archive({
    "script-a.html": '<p class="action">Lost.</p>',
    "script-b.html": '<p class="action">Found.</p>',
  }, 0);
  data[Buffer.from(data).indexOf("Lost.")]! ^= 1;
  const choices = await inspectEditorFile(file("series.celtx", data));
  assert.equal(choices.length, 1);
  assert.match(choices[0]!.warnings.join(" "), /1 of the 2 scripts/);
  assert.equal(plainText(choices[0]!.script.paragraphs[0]!.runs), "Found.");
});

test("corruption, ambiguous archives, unsafe names, oversized text, documents of another kind and cancellation never become drafts", async () => {
  const damaged = await archive({ "text.fountain": "EXT. BOAT - DAY" }, 0);
  damaged[Buffer.from(damaged).indexOf("BOAT")]! ^= 1;
  const cases = [
    file("bad.highland", damaged), file("bad.fadein", "broken"),
    file("two.highland", await archive({ "text.fountain": "a", "b.textbundle/text.fountain": "b" })),
    file("bad.celtx", await archive({ "scratch-test.html": '<p class="action">Test</p>' })),
    file("bad.highland", await archive({ "../text.fountain": "words" })),
    file("bad.highland", await archive({ "text.fountain": "a".repeat(8 * 1024 * 1024 + 1) })),
    file("draft.osf", "<document><paragraphs/></document>"), file("draft.osf", "<FinalDraft/>"),
    file("draft.osf", '<!DOCTYPE document SYSTEM "bad"><document><paragraphs/></document>'),
  ];
  for (const input of cases) await assert.rejects(inspectEditorFile(input), Error, input.name);
  for (const name of ["junk.highland", "junk.fadein", "junk.celtx"]) await assert.rejects(inspectEditorFile(file(name, "not a project at all")), /damaged/i, name);
  await assert.rejects(inspectEditorFile(file("c.osf", osf), AbortSignal.abort()), { name: "AbortError" });
});
