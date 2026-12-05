import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  ScreenplayDoc, type Paragraph, type Run, type Script, fountainRuns, isOmitted, omitScene, parseFdx, parseFountain, plainText, readInline,
  unomitScene, writeFountain, writeInline,
} from "../src/index.ts";

const source = readFileSync(new URL("./fixtures/synthetic.fountain", import.meta.url), "utf8");
const fdxSource = readFileSync(new URL("./fixtures/synthetic.fdx", import.meta.url), "utf8");

/** A script without IDs, for comparing two parses. Dual blocks are compared by position, not ID. */
function shape(script: Script) {
  const blocks = new Map<string, number>();
  return {
    titlePage: script.titlePage,
    paragraphs: script.paragraphs.map(({ id, sceneId, dual, ...rest }: Paragraph) => ({
      ...rest,
      ...(sceneId !== undefined ? { sceneId: sceneId === id } : {}),
      ...(dual ? { dual: { block: blocks.get(dual.block) ?? (blocks.set(dual.block, blocks.size), blocks.size - 1), side: dual.side } } : {}),
    })),
  };
}

test("reads every Fountain element in the fixture", () => {
  const script = parseFountain(source);
  assert.deepEqual(script.titlePage, [
    { key: "Title", values: ["**KEYS**"] },
    { key: "Credit", values: ["Written by"] },
    { key: "Author", values: ["Test Writer"] },
    { key: "Draft date", values: ["29 October 2026"] },
    { key: "Contact", values: ["1 Example Lane", "Nowhere, CA"] },
  ]);
  const rows = script.paragraphs.map((p) => [p.type, plainText(p.runs)]);
  assert.deepEqual(rows, [
    ["section", "Act One"],
    ["synopsis", "Nell wants the forklift to obey."],
    ["sceneHeading", "EXT. SALVAGE YARD - DAWN"],
    ["action", "Rows of crushed sedans. A forklift idles with nobody in it.\nNELL (40s, grease to the elbow) kicks the tire."],
    ["action", "    Indented action keeps its indent."],
    ["character", "NELL"],
    ["parenthetical", "(to the forklift)"],
    ["dialogue", "You and me had a deal. You & me.\n\nSecond paragraph of the speech, held by two spaces."],
    ["character", "McCLANE"],
    ["dialogue", "Lowercase name, forced."],
    ["character", "NELL"],
    ["dialogue", "Start."],
    ["character", "FORKLIFT (V.O.)"],
    ["dialogue", "No."],
    ["action", "SALVAGE RULES APPLY."],
    ["action", "THE END OF THE BEGINNING"],
    ["transition", "SMASH CUT TO:"],
    ["sceneHeading", "FLASHBACK - THE YARD, YEARS AGO"],
    ["note", "Check the year with the art department."],
    ["note", "A cut scene that stays in the file.\n\nTwo paragraphs of it."],
    ["lyrics", "Hang them up, hang them high\nNobody drives tonight"],
    ["transition", "BURN TO WHITE."],
    ["sceneHeading", "INT./EXT. FORKLIFT CAB - LATER"],
    ["action", "Literal *asterisks* and _underscores_ and 5 * 3 * 2."],
  ]);
  const p = script.paragraphs;
  assert.equal(p[0]!.depth, 1);
  assert.equal(p[2]!.sceneNumber, "1");
  assert.equal(p[2]!.sceneId, p[2]!.id);
  assert.deepEqual(p[3]!.runs.find((r) => r.text === "kicks"), { text: "kicks", bold: true, underline: true });
  assert.deepEqual(p[7]!.runs[1], { text: "You", italic: true });
  assert.equal(p[10]!.dual?.side, 1);
  assert.equal(p[12]!.dual?.side, 2);
  assert.equal(p[10]!.dual?.block, p[13]!.dual?.block);
  assert.equal(p[8]!.dual, undefined);
  assert.equal(p[15]!.alignment, "Center");
  assert.equal(p[17]!.startsNewPage, true);
  assert.equal(p[19]!.boneyard, true);
  assert.equal(p[22]!.sceneNumber, "2A");
  assert.equal(p[23]!.runs.length, 1, "escaped and unpaired markers stay literal");
});

test("Fountain round trip: write then read gives the same script, and writing is stable", () => {
  const first = parseFountain(source);
  const written = writeFountain(first);
  assert.deepEqual(shape(parseFountain(written)), shape(first));
  assert.equal(writeFountain(parseFountain(written)), written);
});

test("FDX to Fountain keeps the text and settles after one pass", () => {
  const script = parseFdx(fdxSource);
  const written = writeFountain(script);
  const back = parseFountain(written);
  assert.equal(writeFountain(back), written);
  const words = (s: Script) => s.paragraphs.flatMap((p) => plainText(p.runs).split(/\s+/)).filter(Boolean).join(" ");
  assert.equal(words(back), words(script));
  assert.deepEqual(back.paragraphs.filter((p) => p.dual).map((p) => [p.type, p.dual!.side]),
    [["character", 1], ["dialogue", 1], ["character", 2], ["parenthetical", 2], ["dialogue", 2]]);
  assert.match(written, /^@SALVAGE|^!SALVAGE|^CLOSE ON THE KEY HOOK$/m);
});

test("lines that look like other elements are forced", () => {
  const cases: [Paragraph["type"], string][] = [
    ["action", "INT. NOT A HEADING"], ["action", "SHOUTING"], ["action", "CUT TO:"], ["action", "Title: not a title page"],
    ["action", "= not a synopsis"], ["action", "# not a section"], ["action", "~not a lyric"], ["action", "[[not a note]]"], ["action", "Literal [[brackets]] in text"],
    ["character", "dr. lowercase"], ["character", "INT. GUY"], ["sceneHeading", "THE MOON"], ["transition", "FADE OUT."],
    ["action", "===="], ["action", ">sideways<"], ["action", "NELL\nsays nothing"], ["action", "===\nHello."],
  ];
  for (const [type, text] of cases) {
    const script: Script = { titlePage: [], paragraphs: [{ id: "a", type, runs: [{ text }] }] };
    if (type === "character") script.paragraphs.push({ id: "b", type: "dialogue", runs: [{ text: "Hi." }] });
    const back = parseFountain(writeFountain(script));
    assert.equal(back.paragraphs[0]?.type, type, `${type}: ${text}`);
    assert.equal(plainText(back.paragraphs[0]!.runs), text, `${type}: ${text}`);
  }
});

test("emphasis reads back exactly, for random formatting", () => {
  let seed = 7;
  const random = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const alphabet = ["a", "b", " ", "*", "_", "\\", "x y", "\n"];
  for (let round = 0; round < 3000; round++) {
    const runs: Run[] = [];
    for (let k = 0, n = 1 + Math.floor(random() * 6); k < n; k++) {
      const run: Run = { text: Array.from({ length: 1 + Math.floor(random() * 3) }, () => alphabet[Math.floor(random() * alphabet.length)]).join("") };
      if (random() < 0.4) run.bold = true;
      if (random() < 0.4) run.italic = true;
      if (random() < 0.3) run.underline = true;
      runs.push(run);
    }
    const written = writeInline(runs);
    assert.deepEqual(readInline(written), fountainRuns(runs), JSON.stringify({ runs, written }));
  }
});

test("emphasis edge cases from hand-written Fountain", () => {
  assert.deepEqual(readInline("***both*** then **bold** and *it*"), [
    { text: "both", bold: true, italic: true }, { text: " then " }, { text: "bold", bold: true }, { text: " and " }, { text: "it", italic: true },
  ]);
  assert.deepEqual(readInline("_under **and bold**_"), [{ text: "under ", underline: true }, { text: "and bold", underline: true, bold: true }]);
  assert.deepEqual(readInline("not * emphasis * here"), [{ text: "not * emphasis * here" }]);
  assert.deepEqual(readInline("*across\nlines*"), [{ text: "*across\nlines*" }]);
});

test("inline notes stay with their paragraph and never print", async () => {
  const { writeFdx } = await import("../src/index.ts");
  const script = parseFountain("BOB\nHello [[check this line]] there.\n");
  const runs = script.paragraphs[1]!.runs;
  assert.deepEqual(runs, [{ text: "Hello " }, { text: "check this line", note: true }, { text: " there." }]);
  assert.match(writeFountain(script), /Hello \[\[check this line\]\] there\./);
  assert.deepEqual(readInline("**Hello [[check]] there.**"), [
    { text: "Hello ", bold: true }, { text: "check", note: true }, { text: " there.", bold: true },
  ]);
  const warnings: string[] = [];
  const xml = writeFdx(script, { warnings });
  assert.doesNotMatch(xml, /check this line/);
  assert.equal(warnings.length, 1);
});

test("an omitted scene's text survives a Fountain save, and Restore Omitted Scene brings it back (final review #3)", () => {
  const source = "Title: T\n\nINT. A - DAY\n\nAction one.\n\nEXT. B - NIGHT #2#\n\nSecret middle scene text.\n\nBOB\nHello there.\n\n"
    + "/*\nAn old boneyard with a */ in it? No: closed here.\n*/\n\nNEL\nA path: C:\\scripts\\*/x\n\nINT. C - DAY\n\nEnd.\n";
  const doc = ScreenplayDoc.fromScript(parseFountain(source));
  const middle = doc.paragraphs().find((p) => plainText(p.runs) === "EXT. B - NIGHT")!;
  const before = doc.paragraphs().map((p) => [p.type, plainText(p.runs)]);
  omitScene(doc, middle.sceneId!);
  const written = writeFountain(doc.toScript());
  assert.match(written, /\.OMITTED #2#\n\n\/\*\nOMITTED SCENE\nEXT\. B - NIGHT #2#\n\nSecret middle scene text\./);

  const reopened = ScreenplayDoc.fromScript(parseFountain(written));
  const placeholder = reopened.paragraphs().find((p) => isOmitted(p))!;
  assert.equal(plainText(placeholder.runs), "OMITTED");
  assert.equal(placeholder.sceneNumber, "2");
  // Saving again writes the same file.
  assert.equal(writeFountain(reopened.toScript()), written);
  assert.equal(unomitScene(reopened, placeholder.id), true);
  assert.deepEqual(reopened.paragraphs().map((p) => [p.type, plainText(p.runs)]), before);

  // A boneyard after a heading that does not start with the marker stays a boneyard note.
  const note = parseFountain("INT. A - DAY\n\n/*\nOMITTED SCENES list\n*/\n");
  assert.deepEqual(note.paragraphs.map((p) => p.type), ["sceneHeading", "note"]);
});

test("a scene heading with a very long run of spaces parses quickly", () => {
  const started = performance.now();
  const script = parseFountain(`INT. HOUSE${" ".repeat(200_000)}x\n\nAction.\n`);
  assert.ok(performance.now() - started < 2000, "the scene-number match is linear");
  assert.equal(script.paragraphs[0]!.type, "sceneHeading");
  const numbered = parseFountain("INT. HOUSE - DAY   #12A#\n\nAction.\n\nINT. SHED#3#\n\nMore.\n");
  assert.equal(numbered.paragraphs[0]!.sceneNumber, "12A");
  assert.equal(plainText(numbered.paragraphs[0]!.runs), "INT. HOUSE - DAY");
  // A number needs a space before it, as before.
  assert.equal(numbered.paragraphs[2]!.sceneNumber, undefined);
});

/** Write paragraphs, read them back, compare with what should come back, and check a second write is the same file. */
function roundTrip(paragraphs: Omit<Paragraph, "id">[], expected = paragraphs): string {
  const written = writeFountain({ titlePage: [], paragraphs: paragraphs.map((p, k) => ({ id: `p${k}`, ...p })) });
  const back = parseFountain(written);
  assert.deepEqual(back.paragraphs.map(({ id, sceneId, ...rest }) => rest), expected, written);
  assert.equal(writeFountain(back), written);
  return written;
}

test("a backslash right before a note stays text and the note stays private", () => {
  assert.equal(roundTrip([{ type: "action", runs: [{ text: "a\\" }, { text: "secret", note: true }] }]), "a\\\\[[secret]]\n");
  // One backslash still escapes the bracket.
  assert.deepEqual(readInline("a\\[[not a note]]"), [{ text: "a[[not a note]]" }]);
});

test("a very long run of backslashes reads quickly", () => {
  const started = performance.now();
  readInline("\\".repeat(200_000));
  assert.ok(performance.now() - started < 2000, "the note match does not rescan the backslashes from every position");
});

test("a long paragraph of unclosed note brackets reads quickly", () => {
  const brackets = "[[".repeat(200_000);
  const started = performance.now();
  const runs = readInline(`[[a]] ${brackets}`);
  assert.ok(performance.now() - started < 3000, "an unclosed [[ does not scan to the end of the text");
  assert.deepEqual(runs, [{ text: "a", note: true }, { text: ` ${brackets}` }]);
});

test("a standalone note with a blank line stays one note", () => {
  assert.equal(roundTrip([{ type: "note", runs: [{ text: "line1\n\nline2" }] }]), "[[line1\n  \nline2]]\n");
});

test("an italic parenthetical, or one ending in a note, stays a parenthetical", () => {
  const speech = (runs: Run[]): Omit<Paragraph, "id">[] => [
    { type: "character", runs: [{ text: "ALICE" }] }, { type: "parenthetical", runs }, { type: "dialogue", runs: [{ text: "Hi." }] },
  ];
  // The parentheses themselves cannot carry emphasis in Fountain, so it moves inside them.
  assert.equal(roundTrip(speech([{ text: "(beat)", italic: true }]), speech([{ text: "(" }, { text: "beat", italic: true }, { text: ")" }])),
    "ALICE\n(*beat*)\nHi.\n");
  assert.equal(roundTrip(speech([{ text: "(beat)" }, { text: "n", note: true }]), speech([{ text: "(beat" }, { text: "n", note: true }, { text: ")" }])),
    "ALICE\n(beat[[n]])\nHi.\n");
  // A space between the parenthesis and the note stays with the text.
  assert.equal(roundTrip(speech([{ text: "(beat) " }, { text: "n", note: true }]), speech([{ text: "(beat " }, { text: "n", note: true }, { text: ")" }])),
    "ALICE\n(beat [[n]])\nHi.\n");
  // So does a space in a run of its own after an italic parenthetical.
  roundTrip(speech([{ text: "(beat)", italic: true }, { text: " " }, { text: "n", note: true }]),
    speech([{ text: "(" }, { text: "beat", italic: true }, { text: " " }, { text: "n", note: true }, { text: ")" }]));
  // Any mix of notes and spaces after the parenthesis moves inside in order.
  assert.equal(roundTrip(speech([{ text: "(beat) " }, { text: "one", note: true }, { text: " " }, { text: "two", note: true }]),
    speech([{ text: "(beat " }, { text: "one", note: true }, { text: " " }, { text: "two", note: true }, { text: ")" }])),
    "ALICE\n(beat [[one]] [[two]])\nHi.\n");
  // An ordinary parenthetical is written as before.
  assert.equal(roundTrip(speech([{ text: "(beat)" }])), "ALICE\n(beat)\nHi.\n");
});

test("]] inside a note does not end the note", () => {
  roundTrip([{ type: "action", runs: [{ text: "a " }, { text: "x]]y", note: true }, { text: " b" }] }]);
  roundTrip([{ type: "action", runs: [{ text: "a " }, { text: "ends in ]", note: true }] }]);
  roundTrip([{ type: "note", runs: [{ text: "x]]y and a literal ]\\] too]" }] }]);
});

test("a scene number with an underscore survives export", () => {
  assert.equal(roundTrip([{ type: "sceneHeading", runs: [{ text: "INT. HOUSE - DAY" }], sceneNumber: "1_A" }]), "INT. HOUSE - DAY #1_A#\n");
});

test("*/ inside a boneyard does not close it", () => {
  assert.equal(roundTrip([{ type: "note", runs: [{ text: "x */ y" }], boneyard: true }]), "/*\nx *\\/ y\n*/\n");
  roundTrip([{ type: "note", runs: [{ text: "C:\\\\share \\/ */" }], boneyard: true }]);
  // A literal "*\\/" beside a real "*/" keeps its backslash.
  roundTrip([{ type: "note", runs: [{ text: "a *\\/ b */ c" }], boneyard: true }]);
  // Backslashes in a boneyard are written as typed, and a file that already holds doubled ones reads as written.
  assert.equal(roundTrip([{ type: "note", runs: [{ text: "C:\\temp" }], boneyard: true }]), "/*\nC:\\temp\n*/\n");
  assert.equal(plainText(parseFountain("/*\nC:\\\\temp\n*/\n").paragraphs[0]!.runs), "C:\\\\temp");
});

test("a forced scene heading that starts with a dot stays a heading", () => {
  assert.equal(roundTrip([{ type: "sceneHeading", runs: [{ text: "...LATER" }], sceneNumber: "5" }]), ". ...LATER #5#\n");
});

test("a transition ending in < stays a transition", () => {
  assert.equal(roundTrip([{ type: "transition", runs: [{ text: "SMASH CUT <" }] }]), ">SMASH CUT <[[]]\n");
});

test("a literal U+E000 in text is kept and does not move notes", () => {
  roundTrip([{ type: "action", runs: [{ text: "x\uE000y " }, { text: "n1", note: true }, { text: " z " }, { text: "n2", note: true }] }]);
});

test("an opening bracket right before an inline note stays in the page text", () => {
  const cases: Run[][] = [
    [{ text: "see [" }, { text: "n", note: true }, { text: " ok" }],
    [{ text: "see [[" }, { text: "n", note: true }, { text: " ok" }],
    [{ text: "[" }, { text: "n", note: true }],
    [{ text: "see [" }, { text: "[n", note: true }],
    [{ text: "a\\[" }, { text: "n", note: true }],
    [{ text: "see [", bold: true }, { text: "n", note: true }],
  ];
  for (const runs of cases) {
    assert.deepEqual(readInline(writeInline(runs)), fountainRuns(runs), JSON.stringify(runs));
    roundTrip([{ type: "action", runs }]);
  }
});

// A line with a long run of spaces inside it used to take time growing with the square of the run: the caret test
// for dual dialogue (/\s*\^$/) and the trailing-whitespace trim (/\s+$/) rescanned the run from every position.
// Before the fix every case here took more than a second at 60,000 spaces, and most took four or more.
test("lines with long interior runs of spaces parse and write in linear time", () => {
  const spaces = " ".repeat(60_000);
  const cases: Record<string, string> = {
    cue: `A${spaces}B\nhi\n`,
    "dual cue": `\nBOB\nhi\n\nA${spaces}B ^\nyo\n`,
    "forced cue": `@a${spaces}b\nhi\n`,
    heading: `INT. X #1${spaces}#\n`,
    action: `x${spaces}y\n`,
    tabs: `x${"\t ".repeat(30_000)}y\n`,
  };
  for (const [name, text] of Object.entries(cases)) {
    const started = performance.now();
    const script = parseFountain(text);
    const written = writeFountain(script);
    const ms = performance.now() - started;
    assert.ok(script.paragraphs.length > 0 && written.length > 0, name);
    assert.ok(ms < 1000, `${name}: parse and write took ${Math.round(ms)} ms`);
  }
});

test("the caret and trim changes read cues the same way", () => {
  const dual = parseFountain("\nANN\nHi.\n\nBOB ^\nYo.\n").paragraphs;
  assert.equal(plainText(dual[2]!.runs), "BOB");
  assert.equal(dual[2]!.dual?.side, 2);
  const tabbed = parseFountain("\nANN\nHi.\n\nBOB \t^\nYo.\n").paragraphs;
  assert.equal(plainText(tabbed[2]!.runs), "BOB");
  assert.equal(tabbed[2]!.dual?.side, 2);
  const extension = parseFountain("\nANN\nHi.\n\nBOB (V.O.) ^\nYo.\n").paragraphs;
  assert.equal(plainText(extension[2]!.runs), "BOB (V.O.)");
  assert.equal(extension[2]!.dual?.side, 2);
  const spaced = parseFountain("\nA   B\nhi\n").paragraphs;
  assert.deepEqual(spaced.map((p) => [p.type, plainText(p.runs)]), [["character", "A   B"], ["dialogue", "hi"]]);
  const script: Script = { titlePage: [], paragraphs: [{ id: "a", type: "action", runs: [{ text: "  x  " }, { text: " \t", bold: true }] }] };
  assert.equal(writeFountain(script), "  x\n");
});
