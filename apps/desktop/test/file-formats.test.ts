import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeRtfBytes, plainText } from "@screenplay/engine";
import { scriptFromBytes } from "../src/main/workspace/search.ts";
import { scriptFromFile } from "../src/renderer/features/compare/load.ts";
import { fdxText, fountainText, readSession, windowTitle } from "../src/renderer/features/file/formats.ts";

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

const SCRIPT = "INT. CAFÉ - DAY\n\nJOSÉ\nIt’s “fine”, señor…\n";
const LINES = ["INT. CAFÉ - DAY", "JOSÉ", "It’s “fine”, señor…"];
const WINDOWS: Record<string, number> = { "É": 0xc9, "’": 0x92, "“": 0x93, "”": 0x94, "ñ": 0xf1, "…": 0x85 };
const MAC: Record<string, number> = { "É": 0x83, "’": 0xd5, "“": 0xd2, "”": 0xd3, "ñ": 0x96, "…": 0xc9 };
const bytes = (text: string, codes: Record<string, number>) => Uint8Array.from(text, (char) => codes[char] ?? char.charCodeAt(0));
const utf16 = (text: string, big: boolean, mark = true) => {
  const data = new Uint8Array(Buffer.from((mark ? "\ufeff" : "") + text, "utf16le"));
  return big ? new Uint8Array(Buffer.from(data).swap16()) : data;
};
const texts = (script: { paragraphs: { runs: { text: string }[] }[] }) => script.paragraphs.map((p) => plainText(p.runs));

test("a script saved by an older app opens with its accents and quotes, and says so", () => {
  const files: [string, Uint8Array, RegExp | null][] = [
    ["UTF-8", new TextEncoder().encode(SCRIPT), null],
    ["UTF-8 with a mark", new TextEncoder().encode(`\ufeff${SCRIPT}`), null],
    ["Windows", bytes(SCRIPT, WINDOWS), /^Opened as Windows text\. .*Saving changes the file to UTF-8/],
    ["Mac Roman", bytes(SCRIPT, MAC), /^Opened as Mac Roman text\./],
    ["UTF-16 little endian", utf16(SCRIPT, false), /^Opened as UTF-16 text\./],
    ["UTF-16 big endian", utf16(SCRIPT, true), /^Opened as UTF-16 text\./],
    ["UTF-16 without a mark", utf16(SCRIPT, false, false), /^Opened as UTF-16 text\./],
  ];
  for (const [name, data, warning] of files) {
    const file = { path: "/tmp/old.txt", name: "old.txt", data };
    const { session, warnings } = readSession(file);
    assert.deepEqual(texts(session.script()), LINES, name);
    assert.equal(warnings.length, warning ? 1 : 0, name);
    if (warning) assert.match(warnings[0]!, warning);
    assert.equal(fountainText(session.script()), SCRIPT, name);
    // The Reference panel, Compare and project search read the same words.
    assert.deepEqual(texts(scriptFromFile(file)), LINES, name);
    assert.deepEqual(texts(scriptFromBytes(data)), LINES, name);
  }
});

test("an apostrophe alone tells Mac Roman from Windows text, and Windows capitals stay Windows", () => {
  const open = (data: Uint8Array) => texts(readSession({ path: "/tmp/a.txt", name: "a.txt", data }).session.script());
  assert.deepEqual(open(bytes("It’s late.\n", MAC)), ["It’s late."]);
  assert.deepEqual(open(bytes("It’s late.\n", WINDOWS)), ["It’s late."]);
  assert.deepEqual(open(bytes("ÉCOLE… “CAFÉ”\n", WINDOWS)), ["ÉCOLE… “CAFÉ”"]);
});

test("an older Final Draft file and binary data are refused, whatever their name", () => {
  const open = (name: string, data: Uint8Array) => () => readSession({ path: `/tmp/${name}`, name, data });
  const every = Uint8Array.from({ length: 4096 }, (_, i) => i * 7 & 255);
  assert.throws(open("Old.fdr", new TextEncoder().encode(SCRIPT)), /older Final Draft file/);
  for (const data of [every, every.subarray(1), Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, ...every]), new Uint8Array(4096)]) {
    assert.throws(open("Notes.txt", data), /isn't a script/);
  }
  // One stray control character is no reason to keep a writer out.
  assert.deepEqual(texts(open("a.txt", new TextEncoder().encode("Rain.\x01\n"))().session.script()), ["Rain.\x01"]);
});

test("a UTF-8 file cut off inside a character keeps the rest", () => {
  const data = new TextEncoder().encode("José and Zoë, café");
  const { session, warnings } = readSession({ path: "/tmp/cut.txt", name: "cut.txt", data: data.subarray(0, -1) });
  assert.deepEqual(texts(session.script()), ["José and Zoë, caf\ufffd"]);
  assert.match(warnings[0]!, /damaged/);
});

test("a UTF-16 Final Draft file opens, with or without the .fdx name", () => {
  const { session } = readSession({ path: "/tmp/a.txt", name: "a.txt", data: new TextEncoder().encode(SCRIPT) });
  const xml = fdxText(session).xml.replace('encoding="UTF-8"', 'encoding="UTF-16"');
  for (const name of ["a.fdx", "a"]) {
    const read = readSession({ path: `/tmp/${name}`, name, data: utf16(xml, false) });
    assert.deepEqual(texts(read.session.script()), LINES);
    assert.equal(read.session.format, "fdx");
  }
});

test("punctuation tells Mac Roman from Windows text when nothing else does", () => {
  const codes = (mode: "ansi" | "mac") => Object.fromEntries(Array.from({ length: 128 }, (_, i) => [decodeRtfBytes([i + 128], mode, 1252), i + 128]));
  for (const line of ["“Go!”", "“I know.”", "“Go,” he says.", "‘Hello,’ she says.", "’Tis nothing.", "INT. HOUSE — DAY", "“Wait — what?”", "O’Brien", "Señor García, así no.", "FRANÇOIS", "José", "«Non», dit-il."]) {
    for (const [name, table] of [["Windows", codes("ansi")], ["Mac Roman", codes("mac")]] as const) {
      const { session, warnings } = readSession({ path: "/tmp/a.txt", name: "a.txt", data: bytes(`\n${line}\n`, table) });
      assert.deepEqual(texts(session.script()), [line], name);
      assert.match(warnings[0]!, new RegExp(`^Opened as ${name} text`));
    }
  }
});

test("Open knows a Final Draft file by the same characters Compare reads", () => {
  const { session } = readSession({ path: "/tmp/a.txt", name: "a.txt", data: new TextEncoder().encode(SCRIPT) });
  const xml = fdxText(session).xml;
  for (const comment of ["x".repeat(205), "’".repeat(205)]) {
    const text = xml.replace("<FinalDraft", `<!--${comment}--><FinalDraft`);
    for (const data of [utf16(text.replace('encoding="UTF-8"', 'encoding="UTF-16"'), false), new TextEncoder().encode(text)]) {
      const file = { path: "/tmp/a", name: "a", data }, read = readSession(file);
      assert.equal(read.session.format, "fdx");
      assert.deepEqual([texts(read.session.script()), texts(scriptFromFile(file))], [LINES, LINES]);
    }
  }
});
