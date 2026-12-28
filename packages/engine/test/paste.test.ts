// Deterministic external screenplay paste: Final Draft RTF (stylesheet & indent-based), HTML, FDX XML,
// compact single-newline plain text, space-indented layout text, and Fountain.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  parseExternalClipboard, parseFdxPaste, parseHtmlScreenplay, parseRtfScreenplay, parseScreenplayText, plainText,
  writeFdx, parseFountain,
} from "../src/index.ts";

const rows = (paragraphs: readonly { type: string; runs: readonly { text: string }[] }[]) =>
  paragraphs.map((p) => [p.type, plainText(p.runs)]);

test("Final Draft RTF with stylesheet preserves every element type, inline marks, Unicode and page breaks", () => {
  const rtf = String.raw`{\rtf1\ansi\ansicpg1252\deff0
{\fonttbl{\f0\fmodern\fcharset0 Courier Final Draft;}}
{\colortbl;\red0\green0\blue0;}
{\stylesheet
{\s0 Normal;}
{\*\cs10 Default Paragraph Font;}
{\s1\li0\caps Scene Heading;}
{\s2\li0 Action;}
{\s3\li2880\caps Character;}
{\s4\li2160\fi-144 Parenthetical;}
{\s5\li1440 Dialogue;}
{\s6\qr\caps Transition;}
{\s7\li0\caps Shot;}
{\s8\qc\b\ul\caps New Act;}
{\s9\qc\b\ul\caps End of Act;}
{\s10\li1440\i Lyrics;}
}
\margl2160\margr1440
{\*\generator Final Draft 13;}
\pard\plain\s8\qc\b\ul\caps act one\par
\pard\plain\s1\caps int. diner - night\par
\pard\plain\s2 Rain streaks the window. A {\b heavy} {\i brass} key hits the {\ul counter}\emdash and {\strike slides}.\par
\pard\plain\s7 close on the key\par
\pard\plain\s3 mara (o.s.)\par
\pard\plain\s4 (quietly)\par
\pard\plain\s5 Don\'92t touch it\u8230? Caf\u233? is closed.\par
\pard\plain\s10\i La la la\par
\pard\plain\pagebb\s6 cut to:\par
\pard\plain\s9 end of act one\par
}`;

  const parsed = parseRtfScreenplay(rtf);
  assert.ok(parsed && parsed.structured);
  assert.deepEqual(rows(parsed.paragraphs), [
    ["newAct", "ACT ONE"],
    ["sceneHeading", "INT. DINER - NIGHT"],
    ["action", "Rain streaks the window. A heavy brass key hits the counter\u2014and slides."],
    ["shot", "CLOSE ON THE KEY"],
    ["character", "MARA (O.S.)"],
    ["parenthetical", "(quietly)"],
    ["dialogue", "Don\u2019t touch it\u2026 Caf\u00e9 is closed."],
    ["lyrics", "La la la"],
    ["transition", "CUT TO:"],
    ["endOfAct", "END OF ACT ONE"],
  ]);
  const action = parsed.paragraphs[2]!;
  assert.equal(action.runs.find((r) => r.text === "heavy")?.bold, true);
  assert.equal(action.runs.find((r) => r.text === "brass")?.italic, true);
  assert.equal(action.runs.find((r) => r.text === "counter")?.underline, true);
  assert.equal(action.runs.find((r) => r.text === "slides")?.strikeout, true);
  assert.equal(parsed.paragraphs[8]!.startsNewPage, true);
});

test("Final Draft RTF without stylesheet classifies from margins, indents, alignment and MacRoman encoding", () => {
  const rtf = String.raw`{\rtf1\mac\deff0\margl2160
{\fonttbl{\f0 Courier;}}
\pard\plain\li0\caps int. kitchen - day\par
\pard\plain\li0 Mara pours coffee. She doesn\'d5t blink.\par
\pard\plain\li2880 mara\par
\pard\plain\li2160\fi-144 (beat)\par
\pard\plain\li1440 {\i You\'d5re} late.\par
\pard\plain\qc THE NEXT MORNING\par
\pard\plain\qr SMASH CUT TO:\par
}`;

  const parsed = parseRtfScreenplay(rtf);
  assert.ok(parsed && parsed.structured);
  assert.deepEqual(rows(parsed.paragraphs), [
    ["sceneHeading", "INT. KITCHEN - DAY"],
    ["action", "Mara pours coffee. She doesn\u2019t blink."],
    ["character", "MARA"],
    ["parenthetical", "(beat)"],
    ["dialogue", "You\u2019re late."],
    ["action", "THE NEXT MORNING"],
    ["transition", "SMASH CUT TO:"],
  ]);
  assert.equal(parsed.paragraphs[4]!.runs[0]!.italic, true);
  assert.equal(parsed.paragraphs[5]!.alignment, "Center");
});

test("RTF with absolute paper-edge indents and partial Character+Dialogue snippet keeps exact types", () => {
  const absoluteFull = String.raw`{\rtf1\ansi
\pard\li2160 INT. GARAGE - NIGHT\par
\pard\li2160 A siren wails.\par
\pard\li5040 JONAH\par
\pard\li4320\fi-144 (whispering)\par
\pard\li3600 Keep your head down.\par
\pard\li7920 FADE OUT.\par
}`;
  const full = parseRtfScreenplay(absoluteFull);
  assert.ok(full && full.structured);
  assert.deepEqual(rows(full.paragraphs), [
    ["sceneHeading", "INT. GARAGE - NIGHT"],
    ["action", "A siren wails."],
    ["character", "JONAH"],
    ["parenthetical", "(whispering)"],
    ["dialogue", "Keep your head down."],
    ["transition", "FADE OUT."],
  ]);

  // Partial paste: only Character + Dialogue (no Action at 1.5" in the snippet).
  const partialSnippet = String.raw`{\rtf1\ansi\margl2160
\pard\li2880 MARA\par
\pard\li1440 Wait for me.\par
}`;
  const partial = parseRtfScreenplay(partialSnippet);
  assert.ok(partial && partial.structured);
  assert.deepEqual(rows(partial.paragraphs), [
    ["character", "MARA"],
    ["dialogue", "Wait for me."],
  ]);
});

test("RTF with leading tab stops, UTF-8 codepage, and dual dialogue table parses cleanly", () => {
  const tabbed = String.raw`{\rtf1\ansi\ansicpg65001
\pard\tx1440\tx2160\tx2880 INT. ROOM - DAY\par
\pard\tx1440\tx2160\tx2880 Caf\'c3\'a9 lights flicker.\par
\pard\tx1440\tx2160\tx2880\tab\tab\tab MARA\par
\pard\tx1440\tx2160\tx2880\tab Hello!\par
}`;
  const parsedTab = parseRtfScreenplay(tabbed);
  assert.ok(parsedTab && parsedTab.structured);
  assert.deepEqual(rows(parsedTab.paragraphs), [
    ["sceneHeading", "INT. ROOM - DAY"],
    ["action", "Caf\u00e9 lights flicker."],
    ["character", "MARA"],
    ["dialogue", "Hello!"],
  ]);

  const dualRtf = String.raw`{\rtf1\ansi\margl2160
\pard\li0 INT. HALLWAY - DAY\par
\trowd\cellx4500\cellx9000
\pard\intbl\li1440 MARA\par
\pard\intbl\li0 Wait!\cell
\pard\intbl\li1440 JONAH\par
\pard\intbl\li0 (turning)\par
\pard\intbl\li0 No!\cell
\row
\pard\li0 They run.\par
}`;
  const parsedDual = parseRtfScreenplay(dualRtf);
  assert.ok(parsedDual && parsedDual.structured);
  assert.deepEqual(rows(parsedDual.paragraphs), [
    ["sceneHeading", "INT. HALLWAY - DAY"],
    ["character", "MARA"],
    ["dialogue", "Wait!"],
    ["character", "JONAH"],
    ["parenthetical", "(turning)"],
    ["dialogue", "No!"],
    ["action", "They run."],
  ]);
  const blockId = parsedDual.paragraphs[1]!.dual?.block;
  assert.ok(blockId);
  assert.deepEqual(parsedDual.paragraphs.slice(1, 6).map((p) => p.dual), [
    { block: blockId, side: 1 },
    { block: blockId, side: 1 },
    { block: blockId, side: 2 },
    { block: blockId, side: 2 },
    { block: blockId, side: 2 },
  ]);
});

test("HTML screenplay paste reads semantic classes, inline CSS indents, styles and inline formatting", () => {
  const semanticHtml = `<html><body>
    <div class="scene-heading">INT. STUDIO - DAY</div>
    <div class="action">A <b>red</b> light blinks.</div>
    <div data-type="character">DIRECTOR</div>
    <div data-element="parenthetical">(into mic)</div>
    <div class="dialogue">Take <i>two</i>, please.</div>
    <div class="transition">CUT TO:</div>
  </body></html>`;
  const sem = parseHtmlScreenplay(semanticHtml);
  assert.ok(sem && sem.structured);
  assert.deepEqual(rows(sem.paragraphs), [
    ["sceneHeading", "INT. STUDIO - DAY"],
    ["action", "A red light blinks."],
    ["character", "DIRECTOR"],
    ["parenthetical", "(into mic)"],
    ["dialogue", "Take two, please."],
    ["transition", "CUT TO:"],
  ]);
  assert.equal(sem.paragraphs[1]!.runs.find((r) => r.text === "red")?.bold, true);
  assert.equal(sem.paragraphs[4]!.runs.find((r) => r.text === "two")?.italic, true);

  const indentHtml = `<html><head><style>
    .c { margin-left: 3.5in; }
    .d { margin-left: 2.5in; }
  </style></head><body>
    <p style="margin-left: 1.5in">EXT. ROOF - NIGHT</p>
    <p style="margin-left: 1.5in">Wind howls across the gravel.</p>
    <p class="c">MARA</p>
    <p style="margin-left: 3.0in; text-indent: -0.1in">(shouting)</p>
    <p class="d">Over <span style="text-decoration: underline">here</span>!</p>
    <p style="text-align: right">FADE OUT.</p>
  </body></html>`;
  const ind = parseHtmlScreenplay(indentHtml);
  assert.ok(ind && ind.structured);
  assert.deepEqual(rows(ind.paragraphs), [
    ["sceneHeading", "EXT. ROOF - NIGHT"],
    ["action", "Wind howls across the gravel."],
    ["character", "MARA"],
    ["parenthetical", "(shouting)"],
    ["dialogue", "Over here!"],
    ["transition", "FADE OUT."],
  ]);
  assert.equal(ind.paragraphs[4]!.runs.find((r) => r.text === "here")?.underline, true);
});

test("FDX XML pasted as text parses cleanly and strips untrusted raw FDX extras", () => {
  const source = parseFountain("INT. LAB - DAY\n\nA beaker **boils**.\n\nDR. CHEN\n(smiling)\nIt works!\n");
  const xml = writeFdx(source);
  const parsed = parseFdxPaste(xml);
  assert.ok(parsed);
  assert.deepEqual(rows(parsed), [
    ["sceneHeading", "INT. LAB - DAY"],
    ["action", "A beaker boils."],
    ["character", "DR. CHEN"],
    ["parenthetical", "(smiling)"],
    ["dialogue", "It works!"],
  ]);
  assert.equal(parsed[1]!.runs.find((r) => r.text === "boils")?.bold, true);
  assert.equal(parsed.every((p) => p.fdx === undefined && p.runs.every((r) => r.fdx === undefined)), true);

  // Fragment of <Paragraph> nodes also works.
  const fragment = parseFdxPaste(`<Paragraph Type="Character"><Text>MARA</Text></Paragraph><Paragraph Type="Dialogue"><Text>Go now.</Text></Paragraph>`);
  assert.ok(fragment);
  assert.deepEqual(rows(fragment), [["character", "MARA"], ["dialogue", "Go now."]]);
});

test("compact single-newline plain text (like Final Draft plain text) formats every element", () => {
  const compact = [
    "INT. COFFEE SHOP - DAY",
    "Sarah sits at a corner table, typing furiously.",
    "SARAH",
    "(without looking up)",
    "I thought you weren't coming.",
    "MARCUS",
    "I changed my mind.",
    "He drops a folder onto the table.",
    "CUT TO:",
    "EXT. STREET - NIGHT",
    "Rain pours down.",
  ].join("\n");

  const paragraphs = parseScreenplayText(compact);
  assert.deepEqual(rows(paragraphs), [
    ["sceneHeading", "INT. COFFEE SHOP - DAY"],
    ["action", "Sarah sits at a corner table, typing furiously."],
    ["character", "SARAH"],
    ["parenthetical", "(without looking up)"],
    ["dialogue", "I thought you weren't coming."],
    ["character", "MARCUS"],
    ["dialogue", "I changed my mind."],
    ["action", "He drops a folder onto the table."],
    ["transition", "CUT TO:"],
    ["sceneHeading", "EXT. STREET - NIGHT"],
    ["action", "Rain pours down."],
  ]);
});

test("space-indented plain-text layout strips indentation spaces and unwraps dialogue and action", () => {
  const layoutText = [
    "INT. WAREHOUSE - NIGHT",
    "",
    "Boxes tower toward the ceiling. Shadows move",
    "between the aisles.",
    "",
    "                    MARA",
    "               (quietly)",
    "          Did you hear that? Something just",
    "          fell in the back.",
    "",
    "                                        CUT TO:",
  ].join("\n");

  const paragraphs = parseScreenplayText(layoutText);
  assert.deepEqual(rows(paragraphs), [
    ["sceneHeading", "INT. WAREHOUSE - NIGHT"],
    ["action", "Boxes tower toward the ceiling. Shadows move between the aisles."],
    ["character", "MARA"],
    ["parenthetical", "(quietly)"],
    ["dialogue", "Did you hear that? Something just fell in the back."],
    ["transition", "CUT TO:"],
  ]);
});

test("standard Fountain, ordinary prose, and single-line text keep existing behavior", () => {
  const fountain = "EXT. ALLEY - NIGHT\n\nRain.\n\nCOP\nFreeze!\nDrop it!\n";
  assert.deepEqual(rows(parseScreenplayText(fountain)), [
    ["sceneHeading", "EXT. ALLEY - NIGHT"],
    ["action", "Rain."],
    ["character", "COP"],
    ["dialogue", "Freeze!\nDrop it!"],
  ]);

  const single = parseExternalClipboard({ text: " just a phrase" });
  assert.ok(single && !single.structured);
  assert.deepEqual(rows(single.paragraphs), [["action", " just a phrase"]]);

  const singleRich = parseExternalClipboard({ rtf: String.raw`{\rtf1\ansi \pard {\b bold word} }`, text: " bold word " });
  assert.ok(singleRich);
  assert.equal(singleRich.paragraphs.length, 1);
  assert.equal(singleRich.paragraphs[0]!.runs.find((r) => r.text === "bold word")?.bold, true);
});

test("large feature-length Final Draft RTF parses in linear time", () => {
  const scene = String.raw`\pard\li0 INT. OFFICE - DAY\par
\pard\li0 Mara crosses the floor and checks the monitor.\par
\pard\li2880 MARA\par
\pard\li2160\fi-144 (tense)\par
\pard\li1440 We are out of time.\par
`;
  const rtf = `{\\rtf1\\ansi\\margl2160\n${scene.repeat(300)}}`;
  const parsed = parseRtfScreenplay(rtf);
  assert.ok(parsed && parsed.structured);
  assert.equal(parsed.paragraphs.length, 1500);
});

test("Fountain pastes with all-caps lines, shouted dialogue, or HTML wrappers keep Fountain parsing", () => {
  const fountain = [
    "INT. HOUSE - DAY",
    "",
    "He reads the sign:",
    "NO EXIT",
    "He turns.",
    "",
    "@McCLANE",
    "Yippee *ki-yay*.",
    "",
    "> THE END <",
    "",
    "[[a note]]",
  ].join("\n");
  const parsed = parseScreenplayText(fountain);
  assert.deepEqual(rows(parsed), [
    ["sceneHeading", "INT. HOUSE - DAY"],
    ["action", "He reads the sign:\nNO EXIT\nHe turns."],
    ["character", "McCLANE"],
    ["dialogue", "Yippee ki-yay."],
    ["action", "THE END"],
    ["note", "a note"],
  ]);
  assert.equal(parsed[3]!.runs.find((r) => r.text === "ki-yay")?.italic, true);
  assert.equal(parsed[4]!.alignment, "Center");

  // Shouted multi-line Fountain dialogue stays a single cue + dialogue.
  const shouted = parseScreenplayText("JOHN\nSTOP\nRIGHT THERE");
  assert.deepEqual(rows(shouted), [
    ["character", "JOHN"],
    ["dialogue", "STOP\nRIGHT THERE"],
  ]);

  // VS Code-style HTML carrying Fountain falls back to plain-text Fountain parsing.
  const vsCodeHtml = `<div><div>INT. HOUSE - DAY</div><div><br></div><div>He reads *slowly*.</div><div><br></div><div>@McCLANE</div><div>Yippee.</div><div><br></div><div>&gt; THE END &lt;</div></div>`;
  const vsCodePlain = "INT. HOUSE - DAY\n\nHe reads *slowly*.\n\n@McCLANE\nYippee.\n\n> THE END <";
  const fromVsCode = parseExternalClipboard({ html: vsCodeHtml, text: vsCodePlain });
  assert.ok(fromVsCode && !fromVsCode.structured);
  assert.deepEqual(rows(fromVsCode.paragraphs), [
    ["sceneHeading", "INT. HOUSE - DAY"],
    ["action", "He reads slowly."],
    ["character", "McCLANE"],
    ["dialogue", "Yippee."],
    ["action", "THE END"],
  ]);
  assert.equal(fromVsCode.paragraphs[1]!.runs.find((r) => r.text === "slowly")?.italic, true);
  assert.equal(fromVsCode.paragraphs[4]!.alignment, "Center");
});

test("ordinary web pages, Word block quotes, Google Docs lists and Word tables are not misread as scripts", () => {
  const webSection = `<div class="section"><p>First paragraph.</p><p>Second paragraph.</p></div>`;
  assert.equal(parseHtmlScreenplay(webSection), null);

  const webHeading = `<h2 class="heading">Getting started</h2><p>Install the app.</p>`;
  assert.equal(parseHtmlScreenplay(webHeading), null);

  const wordQuoteRtf = String.raw`{\rtf1\ansi\margl1440
\pard\li0 Intro paragraph.\par
\pard\li1440 A long block quotation from a book.\par
\pard\li0 Closing paragraph.\par
}`;
  assert.equal(parseRtfScreenplay(wordQuoteRtf), null);

  const docsListHtml = `<p style="margin-left: 36pt">First item.</p><p style="margin-left: 72pt">Nested item.</p>`;
  assert.equal(parseHtmlScreenplay(docsListHtml), null);

  const wordTableRtf = String.raw`{\rtf1\ansi\margl1440
\trowd\cellx4500\cellx9000
\pard\intbl Name\cell Role\cell
\row
}`;
  assert.equal(parseRtfScreenplay(wordTableRtf), null);
});

test("partial Character+Dialogue paste without \\margl works in both RTF and HTML", () => {
  const rtfNoMargin = String.raw`{\rtf1\ansi
\pard\li2880 MAYA\par
\pard\li1440 Hold the page.\par
}`;
  const fromRtf = parseRtfScreenplay(rtfNoMargin);
  assert.ok(fromRtf && fromRtf.structured);
  assert.deepEqual(rows(fromRtf.paragraphs), [
    ["character", "MAYA"],
    ["dialogue", "Hold the page."],
  ]);

  const htmlPartial = `<p style="margin-left: 2in">MAYA</p><p style="margin-left: 1in">Hold the page.</p>`;
  const fromHtml = parseHtmlScreenplay(htmlPartial);
  assert.ok(fromHtml && fromHtml.structured);
  assert.deepEqual(rows(fromHtml.paragraphs), [
    ["character", "MAYA"],
    ["dialogue", "Hold the page."],
  ]);
});

test("RTF and HTML edge cases: void tags, hidden/list/upr destinations, numbered headings, codepages, dual caret and huge text", () => {
  // Void HTML tag inside <b> does not leak bold after </b>.
  const voidHtml = `<div class="scene-heading">INT. ROOM - DAY</div><div class="action"><b>Bold<img src="x"></b> plain</div>`;
  const parsedVoid = parseHtmlScreenplay(voidHtml);
  assert.ok(parsedVoid);
  assert.equal(parsedVoid.paragraphs[1]!.runs.find((r) => r.text.includes("plain"))?.bold, undefined);

  // RTF skips \listtext, \v hidden, \deleted, ANSI child of \upr, and does not force page break on bare \page.
  const rtfQuirks = String.raw`{\rtf1\ansi\ansicpg1251\margl2160
\pard\li0 12A\tab INT. HOUSE - DAY\tab 12A\par
\pard\li0 {\listtext \'95\tab}{\v secret}{\deleted old}Visible {\upr{fallback}{\*\ud{kept}}} \'cf\'f0\'e8\'e2\'e5\'f2\par
\page
\pard\li2880 MARA\par
\pard\li1440 Still here.\par
}`;
  const parsedQuirks = parseRtfScreenplay(rtfQuirks);
  assert.ok(parsedQuirks && parsedQuirks.structured);
  assert.deepEqual(rows(parsedQuirks.paragraphs), [
    ["sceneHeading", "INT. HOUSE - DAY"],
    ["action", "Visible kept \u041f\u0440\u0438\u0432\u0435\u0442"],
    ["character", "MARA"],
    ["dialogue", "Still here."],
  ]);
  assert.equal(parsedQuirks.paragraphs[2]!.startsNewPage, undefined);

  // Compact mode handles dual-dialogue caret ^ cleanly.
  const compactDual = [
    "INT. HALL - DAY",
    "MARA",
    "Wait!",
    "JONAH ^",
    "No!",
  ].join("\n");
  const parsedDual = parseScreenplayText(compactDual);
  assert.deepEqual(rows(parsedDual), [
    ["sceneHeading", "INT. HALL - DAY"],
    ["character", "MARA"],
    ["dialogue", "Wait!"],
    ["character", "JONAH"],
    ["dialogue", "No!"],
  ]);
  assert.ok(parsedDual[1]!.dual?.block);
  assert.equal(parsedDual[1]!.dual?.side, 1);
  assert.equal(parsedDual[3]!.dual?.side, 2);
  assert.equal(parsedDual[1]!.dual?.block, parsedDual[3]!.dual?.block);

  // Oversized 200k-line plain text never throws stack overflow.
  const huge = "A line of text.\n".repeat(200_000);
  assert.equal(parseExternalClipboard({ text: huge }), null);
});

test("tab-indented Fountain and title-key-like plain text never regress or drop text", () => {
  const indentedFountain = "INT. HOUSE - DAY\n\nBob enters, *quietly*.\n\n\t\t\tBOB\n\t\t(whispering)\n\tWhere is everyone?\n\n> THE END <";
  const parsed = parseExternalClipboard({ text: indentedFountain });
  assert.ok(parsed);
  assert.deepEqual(rows(parsed.paragraphs), [
    ["sceneHeading", "INT. HOUSE - DAY"],
    ["action", "Bob enters, quietly."],
    ["character", "BOB"],
    ["parenthetical", "(whispering)"],
    ["dialogue", "Where is everyone?"],
    ["action", "THE END"],
  ]);
  assert.equal(parsed.paragraphs[1]!.runs.find((r) => r.text === "quietly")?.italic, true);
  assert.equal(parsed.paragraphs[5]!.alignment, "Center");

  const lightTabFountain = "EXT. PARK - DAY\n\n\t\tMARY\n\tHi there.";
  const parsedLight = parseExternalClipboard({ text: lightTabFountain });
  assert.ok(parsedLight);
  assert.deepEqual(rows(parsedLight.paragraphs), [
    ["sceneHeading", "EXT. PARK - DAY"],
    ["character", "MARY"],
    ["dialogue", "Hi there."],
  ]);

  // Multi-line plain text starting with "Key: value" never drops silently.
  const shoppingList = parseExternalClipboard({ text: "Shopping list:\nEggs\nMILK\nBread" });
  assert.ok(shoppingList);
  assert.deepEqual(rows(shoppingList.paragraphs), [["action", "Shopping list:\nEggs\nMILK\nBread"]]);

  const note = parseExternalClipboard({ text: "Note: call Bob\nTomorrow" });
  assert.ok(note);
  assert.deepEqual(rows(note.paragraphs), [["action", "Note: call Bob\nTomorrow"]]);

  const noteBeforeScene = parseExternalClipboard({ text: "Notes: call Bob\n\nINT. BAR - NIGHT\n\nHe walks in." });
  assert.ok(noteBeforeScene);
  assert.deepEqual(rows(noteBeforeScene.paragraphs), [
    ["action", "Notes: call Bob"],
    ["sceneHeading", "INT. BAR - NIGHT"],
    ["action", "He walks in."],
  ]);

  const titlePageScript = parseExternalClipboard({ text: "Title: Night Ferry\nBased On: A true story\nAuthor: Jane\n\nINT. PIER - NIGHT\n\nWaves crash." });
  assert.ok(titlePageScript);
  assert.deepEqual(rows(titlePageScript.paragraphs), [
    ["sceneHeading", "INT. PIER - NIGHT"],
    ["action", "Waves crash."],
  ]);

  // HTML shorthand margin overrides earlier class margin-left, and unclosed styled <p> / <span> do not leak into <p> or <div>.
  const shorthandHtml = `<style>.row { margin-left: 0; }</style><p class="row" style="margin: 0 0 0 1.5in"><span style="font-weight: bold">INT. CAFE - DAY<div class="row" style="margin: 0 0 0 3.5in">NINA</div><p class="row" style="margin: 0 0 0 2.5in">Two coffees.`;
  const parsedShorthand = parseHtmlScreenplay(shorthandHtml);
  assert.ok(parsedShorthand && parsedShorthand.structured);
  assert.deepEqual(rows(parsedShorthand.paragraphs), [
    ["sceneHeading", "INT. CAFE - DAY"],
    ["character", "NINA"],
    ["dialogue", "Two coffees."],
  ]);
  assert.equal(parsedShorthand.paragraphs[0]!.runs[0]!.bold, true);
  assert.equal(parsedShorthand.paragraphs[1]!.runs[0]!.bold, undefined);
  assert.equal(parsedShorthand.paragraphs[2]!.runs[0]!.bold, undefined);

  // Schedule with a slugline and a 1" nested bullet list does not trigger screenplay mode.
  const scheduleHtml = `<p>INT. KITCHEN - DAY</p><p style="margin-left: 72pt">Pack props</p>`;
  assert.equal(parseHtmlScreenplay(scheduleHtml), null);

  // Blank-line-free Fountain with inline emphasis keeps Fountain bold/italic marks.
  const compactFountainEmphasis = parseScreenplayText("INT. ROOM - DAY\nThe **door** opens.");
  assert.deepEqual(rows(compactFountainEmphasis), [
    ["sceneHeading", "INT. ROOM - DAY"],
    ["action", "The door opens."],
  ]);
  assert.equal(compactFountainEmphasis[1]!.runs.find((r) => r.text === "door")?.bold, true);

  // RTF paragraphs inherit character formatting from their stylesheet while respecting explicit overrides.
  const inheritedStyleRtf = String.raw`{\rtf1\ansi\margl2160
{\stylesheet
{\s1\li0\caps Scene Heading;}
{\s2\li1440\i Dialogue;}
}
\pard\plain\s1 int. vault - night\par
\pard\plain\s2 Hello {\i0 plain} there.\par
}`;
  const inherited = parseRtfScreenplay(inheritedStyleRtf);
  assert.ok(inherited && inherited.structured);
  assert.deepEqual(rows(inherited.paragraphs), [
    ["sceneHeading", "INT. VAULT - NIGHT"],
    ["dialogue", "Hello plain there."],
  ]);
  assert.equal(inherited.paragraphs[1]!.runs[0]!.italic, true);
  assert.equal(inherited.paragraphs[1]!.runs[1]!.italic, undefined);
  assert.equal(inherited.paragraphs[1]!.runs[2]!.italic, true);
});

test("a flat script with only its transition right-aligned keeps names and dialogue", () => {
  const lines = ["INT. HOUSE - DAY", "Bob walks in.", "BOB", "Hello there.", "SUE", "Hi.", "CUT TO:", "EXT. YARD - DAY", "Birds."];
  const types = ["sceneHeading", "action", "character", "dialogue", "character", "dialogue", "transition", "sceneHeading", "action"];
  const right = (line: string) => line === "CUT TO:";
  const html = lines.map((line) => `<p${right(line) ? ' style="text-align:right"' : ""}>${line}</p>`).join("");
  const rtf = `{\\rtf1\\ansi ${lines.map((line) => `\\pard${right(line) ? "\\qr" : ""} ${line}\\par`).join("\n")}}`;
  for (const input of [{ html, text: lines.join("\n") }, { rtf, text: lines.join("\n") }]) {
    assert.deepEqual(parseExternalClipboard(input)!.paragraphs.map((p) => p.type), types);
  }
  // Without speeches the alignment still counts, and so does the bold.
  const plain = parseExternalClipboard({ html: '<p>INT. HOUSE - DAY</p><p>Bob <b>runs</b>.</p><p style="text-align:right">CUT TO:</p>', text: "INT. HOUSE - DAY\nBob runs.\nCUT TO:" })!;
  assert.deepEqual(plain.paragraphs.map((p) => p.type), ["sceneHeading", "action", "transition"]);
  assert.ok(plain.paragraphs[1]!.runs.some((run) => run.bold));
});
