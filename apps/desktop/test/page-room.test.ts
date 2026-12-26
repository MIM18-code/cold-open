import assert from "node:assert/strict";
import test from "node:test";
import { MIN_FIT_ZOOM, needsSceneCollapse, pageFit, planWidthLimit, readablePageRoom } from "../src/renderer/shell/page-room.ts";

test("Fit Width trims empty margins before reducing type, and scrolls below the readable width", () => {
  assert.deepEqual(pageFit(832, 8.5), { zoom: 1, left: 0, right: 0 });
  assert.equal(pageFit(3000, 8.5).zoom, 2);
  const fit = pageFit(730, 8.5);
  assert.equal(fit.zoom, 1);
  assert.ok(fit.left > 0 && fit.right > 0);
  assert.equal(pageFit(0, 8.5).zoom, MIN_FIT_ZOOM);
  assert.equal(pageFit(400, 8.5, 0.3, 8.4).left, 0.3);
  assert.equal(pageFit(400, 8.5, 0.3, 8.4).right, 8.5 - 8.4);
});

test("collapse threshold follows the gutters and the script's printed area", () => {
  const letter = readablePageRoom(8.5, 48);
  assert(needsSceneCollapse(900, 240, 306, letter));
  assert(!needsSceneCollapse(1280, 240, 332, letter));
  assert(!needsSceneCollapse(572 + letter, 240, 332, letter));
  assert(needsSceneCollapse(571 + letter, 240, 332, letter));
  assert(!needsSceneCollapse(900, 240, 306, 0));
  assert(readablePageRoom(11.7, 48, 0.5, 11) > letter);
  assert.equal(readablePageRoom(8.5, 24), letter - 24);
});

test("Plan leaves room for the printed area, the page edges and the scrollbar at Fit Width", () => {
  for (const paper of [8.5, 8.27]) for (const width of [900, 1000, 1001, 1100, 1280, 1920]) {
    const page = readablePageRoom(paper, (width <= 1000 ? 16 : 48) + 10);
    const plan = planWidthLimit(width, page);
    assert(plan >= 280 && plan <= 760 && plan <= width * 0.45);
    assert(width - plan >= page);
  }
  assert.equal(planWidthLimit(900, 0), 405); // Fixed zoom allows horizontal scrolling.
  assert.equal(planWidthLimit(900, 820), 280); // Oversized custom paper cannot fit.
  assert.equal(planWidthLimit(1920, 600), 760);
});

test("letter and A4 fit 900px with the right panel and scrollbar at over 13px", () => {
  const sidebar = Math.min(332, 900 * 0.34), gutters = 16;
  const available = 900 - sidebar - 10;
  for (const paper of [8.5, 8.27]) {
    const { zoom, left, right } = pageFit(available - gutters, paper);
    assert(16 * zoom >= 13);
    assert((paper - left - right) * 96 * zoom + gutters <= available);
    assert(paper - right >= 7.9 && left <= 0.92);
    assert(readablePageRoom(paper, gutters) <= available);
    assert(needsSceneCollapse(890, 240, sidebar, readablePageRoom(paper, gutters)));
  }
});
