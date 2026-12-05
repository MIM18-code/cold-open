// The phone app runs on Hermes, which has no Intl.Segmenter. The engine uses one only to wrap text with East Asian
// wide characters, and makes it when such text first needs wrapping. So without one the engine still loads and
// paginates everything else, and wrapping wide text throws where it always did. (It was once made when the module
// loaded, which stopped the phone app at its first import.)
//
// The engine is imported after Intl.Segmenter is taken away, so this file must not import it at the top.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Script } from "../src/index.ts";

const Segmenter = Intl.Segmenter;
// @ts-expect-error Removed the way an engine without it lacks it.
delete Intl.Segmenter;
const engine = await import("../src/index.ts");
const lineWrap = await import("../src/line-wrap.ts");

const action = (text: string): Script => ({ titlePage: [], paragraphs: [{ id: "a", type: "action", runs: [{ text }] }] });
const printed = (script: Script) => engine.paginate(script).pages.flatMap((page) => page.lines).map((line) => line.runs.map((run) => run.text).join(""));
/** What main does with wide text where there is no segmenter. */
const NO_SEGMENTER = { name: "TypeError", message: "Intl.Segmenter is not a constructor" };

test("without Intl.Segmenter the engine loads and paginates text with no wide character", () => {
  assert.equal(Intl.Segmenter, undefined);
  assert.deepEqual(printed(action("Hello")), ["Hello"]);
  // Emoji, combining marks and a euro sign are not wide: they wrap by index.
  assert.deepEqual(printed(action("Café \u{1F3AC} é €5")), ["Café \u{1F3AC} é €5"]);
  assert.deepEqual(lineWrap.wrapLines("one two three", 7, 7), [[0, 7], [8, 13]]);
  assert.deepEqual(engine.wrap("one two three", 7), [[0, 7], [8, 13]]);
  // A paragraph of many pages, which is passed over by counting characters.
  const long = engine.paginate(action("The door opens slowly and Nell steps in. ".repeat(2000)));
  assert.ok(long.pages.length > 20, `pages: ${long.pages.length}`);
  // A whole script with dialogue.
  const script: Script = { titlePage: [], paragraphs: [
    { id: "h", type: "sceneHeading", sceneId: "s", runs: [{ text: "INT. KITCHEN - NIGHT" }] },
    { id: "c", type: "character", runs: [{ text: "NELL" }] },
    { id: "d", type: "dialogue", runs: [{ text: "It is cold in here. ".repeat(400) }] },
  ] };
  assert.ok(engine.paginate(script).pages.length > 3);
});

test("without Intl.Segmenter text with a wide character throws when it is wrapped, as it does on main", () => {
  assert.throws(() => engine.paginate(action("Hello 漢字")), NO_SEGMENTER);
  assert.throws(() => engine.wrap("漢字", 10), NO_SEGMENTER);
  // When the wrap is made, before any line is asked for.
  assert.throws(() => lineWrap.wrapping("漢字 and words", 10, 10), NO_SEGMENTER);
  assert.throws(() => lineWrap.solidColumns("漢字"), NO_SEGMENTER);
  // A paragraph of many pages with wide characters, and one that is plain until its last character.
  assert.throws(() => engine.paginate(action("漢字 and words. ".repeat(900))), NO_SEGMENTER);
  assert.throws(() => engine.paginate(action(`${"The door opens. ".repeat(900)}終`)), NO_SEGMENTER);
  // Text the caller says has no wide character is not looked at, and a plain paragraph beside a wide one still throws.
  assert.deepEqual(lineWrap.wrapping("plain words", 20, 20, 0, false).more(1), true);
  assert.throws(() => engine.paginate({ titlePage: [], paragraphs: [...action("Plain.").paragraphs, { id: "b", type: "action", runs: [{ text: "雨" }] }] }), NO_SEGMENTER);
});

test("with Intl.Segmenter back, the same engine wraps wide text", () => {
  (Intl as { Segmenter: unknown }).Segmenter = Segmenter;
  assert.deepEqual(printed(action("Hello 漢字")), ["Hello 漢字"]);
  assert.deepEqual(lineWrap.wrapLines("漢字かな", 4, 4), [[0, 2], [2, 4]]);
});
