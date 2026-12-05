// Pagination passed every line of a paragraph, the lines above a locked page in a dual-dialogue block, and the groups
// after the last locked page as spread arguments, which throws RangeError past about 125,000 of them. A co-writer or
// the relay can send a paragraph that long. These paginate past that size.
import assert from "node:assert/strict";
import { test } from "node:test";

import { paginate, parseFountain, type Paragraph, type Script } from "../src/index.ts";

const LINES = 150_000;
const tall = "x\n".repeat(LINES) + "x";
const heading: Paragraph = { id: "h", type: "sceneHeading", sceneId: "s", runs: [{ text: "INT. A - DAY" }] };

const dual = (): Script => ({
  titlePage: [],
  paragraphs: [
    heading,
    { id: "c1", type: "character", dual: { block: "b", side: 1 }, runs: [{ text: "ANN" }] },
    { id: "d1", type: "dialogue", dual: { block: "b", side: 1 }, runs: [{ text: tall }] },
    { id: "c2", type: "character", dual: { block: "b", side: 2 }, runs: [{ text: "BOB" }] },
    { id: "d2", type: "dialogue", dual: { block: "b", side: 2 }, runs: [{ text: "Hi." }] },
  ],
});

test("a paragraph of 150,000 lines paginates without overflowing the stack", () => {
  const pagination = paginate(parseFountain(`INT. A - DAY\n\n${tall}`));
  assert.ok(pagination.pages.length > 2500, `pages: ${pagination.pages.length}`);
});

test("a dual-dialogue column of 150,000 lines paginates without overflowing the stack", () => {
  const pagination = paginate(dual());
  assert.ok(pagination.pages.length > 2500, `pages: ${pagination.pages.length}`);
});

test("a page locked 140,000 lines into a dual-dialogue block paginates without overflowing the stack", () => {
  const offset = 2 * 140_000;
  const pagination = paginate(dual(), { locks: [{ number: "1", paragraphId: "h", offset: 0 }, { number: "500", paragraphId: "d1", offset }] });
  const page = pagination.pages.find((p) => p.number === "500");
  assert.ok(page, "the locked page is kept");
  const first = page.lines.find((line) => line.paragraphId === "d1");
  assert.equal(first?.from, offset);
});

test("150,000 paragraphs after the last locked page paginate without overflowing the stack", () => {
  const script: Script = {
    titlePage: [],
    paragraphs: [heading, ...Array.from({ length: LINES }, (_, i): Paragraph => ({ id: `p${i}`, type: "action", runs: [{ text: "x" }] }))],
  };
  const locked = paginate(script, { locks: [{ number: "1", paragraphId: "h", offset: 0 }] });
  assert.equal(locked.pages.length, paginate(script).pages.length);
});
