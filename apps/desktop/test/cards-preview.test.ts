import assert from "node:assert/strict";
import { test } from "node:test";

import { parseFountain, type Paragraph } from "@screenplay/engine";

import { cardTexts, cleanSummary, hasSceneText, previewText, sameScene, sceneText } from "../src/renderer/features/cards/preview.ts";

const p = (type: Paragraph["type"], text: string, extra: Partial<Paragraph> = {}): Paragraph =>
  ({ id: `${type}-${text.slice(0, 8)}`, type, runs: [{ text }], ...extra }) as Paragraph;

test("the preview reads the scene's action and skips dialogue, cues, transitions and notes", () => {
  const paragraphs: Paragraph[] = [
    p("sceneHeading", "INT. DINER - NIGHT", { sceneId: "s1" }),
    p("synopsis", "Old synopsis text."),
    p("character", "DANA"),
    p("parenthetical", "(quietly)"),
    p("dialogue", "Coffee. Black."),
    p("action", "Rain on the glass."),
    p("note", "Fix this later."),
    p("lyrics", "La la la."),
    { id: "a2", type: "action", runs: [{ text: "A cook " }, { text: "check name", note: true }, { text: "scrapes the grill." }] },
    p("shot", "CLOSE ON THE GRILL"),
    p("transition", "CUT TO:"),
    p("general", "The bell rings."),
    p("action", "FADE OUT."),
    p("action", "SMASH CUT TO:"),
  ];
  assert.equal(previewText(paragraphs, 0, paragraphs.length), "Rain on the glass. A cook scrapes the grill. The bell rings.");
});

test("the preview joins lines of an action paragraph and cuts at a word", () => {
  const paragraphs = [p("sceneHeading", "EXT. PIER - DAY"), p("action", "Gulls wheel\nover   the pier. A long line of cars waits for the boat.")];
  assert.equal(previewText(paragraphs, 0, 2), "Gulls wheel over the pier. A long line of cars waits for the boat.");
  assert.equal(previewText(paragraphs, 0, 2, 30), "Gulls wheel over the pier. A");
});

test("a scene of dialogue only previews its opening lines, with who says them", () => {
  const scene = [
    p("sceneHeading", "INT. CAR - DAY"),
    p("character", "MILO (V.O.)"), p("parenthetical", "(low)"), p("dialogue", "Drive."), p("dialogue", "Now."),
    p("character", "DANA"), p("dialogue", "Where\nto?"), p("note", "Cut this?"),
  ];
  const text = previewText(scene, 0, scene.length);
  assert.match(text, /^MILO[^:]*: Drive\. Now\. DANA: Where to\?$/);
  assert.equal(previewText(scene, 0, 5, 14).length <= 14, true);
  // Any action in the scene is still what the card shows.
  assert.equal(previewText([...scene, p("action", "He floors it.")], 0, scene.length + 1), "He floors it.");
  assert.equal(previewText([p("sceneHeading", "INT. CAR - DAY"), p("character", "MILO")], 0, 2), "");
});

test("each card's text stops at the next heading or section, and an omitted or empty scene can't be summarized", () => {
  const script = parseFountain([
    "INT. OFFICE - DAY", "", "Nell waits by the phone.", "",
    "# ACT TWO", "",
    "EXT. YARD - NIGHT", "",
    "INT. CAR - NIGHT", "", "MILO", "Drive.", "",
  ].join("\n"));
  const [office, yard, car] = script.paragraphs.filter((x) => x.type === "sceneHeading");
  const texts = cardTexts(script);
  assert.deepEqual(texts.get(office!.sceneId ?? office!.id), { preview: "Nell waits by the phone.", summarizable: true });
  assert.deepEqual(texts.get(yard!.sceneId ?? yard!.id), { preview: "", summarizable: false });
  assert.deepEqual(texts.get(car!.sceneId ?? car!.id), { preview: "MILO: Drive.", summarizable: true });

  const omitted: Paragraph[] = [
    { ...p("sceneHeading", "OMITTED", { sceneId: "o" }), fdx: { after: [{ name: "OmittedScene", attrs: [], children: [] }] } } as Paragraph,
    p("action", "Kept text."),
  ];
  assert.equal(cardTexts({ titlePage: [], paragraphs: omitted } as never).get("o")?.summarizable, false);
});

test("the scene sent for a summary is plain screenplay text without notes or synopses", () => {
  const paragraphs: Paragraph[] = [
    p("sceneHeading", "INT. DINER - NIGHT"),
    p("synopsis", "Old synopsis."),
    p("action", "Rain on the glass."),
    p("note", "Private note."),
    p("character", "Dana"),
    p("parenthetical", "quietly"),
    p("dialogue", "Coffee."),
    p("transition", "CUT TO:"),
  ];
  assert.equal(sceneText(paragraphs, 0, paragraphs.length), "INT. DINER - NIGHT\n\nRain on the glass.\n\nDANA\n(quietly)\nCoffee.\n\nCUT TO:");
  assert.equal(sceneText(paragraphs, 0, paragraphs.length, 40), "INT. DINER - NIGHT\n\nRain on the glass.");
  assert.equal(hasSceneText(paragraphs, 0, paragraphs.length), true);
  assert.equal(hasSceneText([p("sceneHeading", "INT. HALL - DAY"), p("note", "todo")], 0, 2), false);
});

test("a model's answer becomes one plain line", () => {
  assert.equal(cleanSummary("Summary: Dana makes the last ferry.\n\nMilo is waiting."), "Dana makes the last ferry. Milo is waiting.");
  assert.equal(cleanSummary("**Summary:** Dana runs."), "Dana runs.");
  assert.equal(cleanSummary("\"Dana runs for the ferry.\""), "Dana runs for the ferry.");
  assert.equal(cleanSummary("<think>hmm</think>Dana runs."), "Dana runs.");
  assert.equal(cleanSummary("```\nDana runs.\n```"), "Dana runs.");
  assert.equal(cleanSummary("   "), "");
  assert.equal(cleanSummary("word ".repeat(200)).length <= 600, true);
});

test("[[notes]] typed in the text, dual dialogue and omitted scenes stay out of the preview", () => {
  const paragraphs: Paragraph[] = [
    p("sceneHeading", "INT. DINER - NIGHT", { sceneId: "s1" }),
    p("general", "Left column aside.", { dual: { block: "d1", side: 1 } }),
    p("action", "Rain [[check the rain rig]] on the glass. [[and\nthis one]]Dana waits."),
  ];
  assert.equal(previewText(paragraphs, 0, paragraphs.length), "Rain on the glass. Dana waits.");
  assert.equal(sceneText(paragraphs, 0, paragraphs.length), "INT. DINER - NIGHT\n\nLeft column aside.\n\nRain on the glass. Dana waits.");
  assert.equal(hasSceneText([p("sceneHeading", "INT. HALL - DAY"), p("action", "[[only a note]]")], 0, 2), false);

  const omitted: Paragraph[] = [
    { ...p("sceneHeading", "OMITTED", { sceneId: "o" }), fdx: { after: [{ name: "OmittedScene", attrs: [], children: [] }] } } as Paragraph,
    p("action", "Kept text."),
  ];
  assert.deepEqual(cardTexts({ titlePage: [], paragraphs: omitted } as never).get("o"), { preview: "", summarizable: false });
});

test("a summary is kept for small edits to its scene and dropped when the scene changed", () => {
  const sent = "INT. DOCK - NIGHT\n\nDana runs down the dock and jumps onto the ferry as it leaves. Milo watches from the rail.";
  assert.equal(sameScene(sent, sent), true);
  assert.equal(sameScene(sent, sent.replace("runs", "sprints")), true, "one word changed");
  assert.equal(sameScene(sent, "INT. DOCK - NIGHT\n\nDana runs down the dock."), false, "split: most of the scene went to the new one");
  assert.equal(sameScene(sent, "INT. DOCK - NIGHT\n\nA gull lands on a post. Nobody comes."), false);
  assert.equal(sameScene("", ""), true);
});
