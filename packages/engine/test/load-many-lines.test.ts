// Loading a script spread each run's inserts as call arguments, which throws RangeError past about 125,000 of them,
// so a paragraph of that many soft returns (a co-writer or the relay can send one) could not be opened.
import assert from "node:assert/strict";
import { test } from "node:test";

import { ScreenplayDoc, plainText, type Script } from "../src/index.ts";

test("a paragraph of 150,000 soft returns loads and reads back unchanged", () => {
  const text = "x\n".repeat(150_000) + "x";
  const script: Script = {
    titlePage: [],
    paragraphs: [
      { id: "h", type: "sceneHeading", sceneId: "s", runs: [{ text: "INT. A - DAY" }] },
      { id: "a", type: "action", runs: [{ text: text.slice(0, 1000), bold: true }, { text: text.slice(1000) }] },
    ],
  };
  const doc = ScreenplayDoc.fromScript(script);
  const back = doc.toScript().paragraphs;
  assert.equal(back.length, 2);
  assert.equal(plainText(back[1]!.runs), text);
  assert.equal(back[1]!.runs[0]!.bold, true);
  assert.equal(plainText(back[1]!.runs.filter((run) => run.bold)), text.slice(0, 1000));
});
