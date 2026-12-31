import assert from "node:assert/strict";
import { test } from "node:test";
import { ScreenplayDoc, plainText, setSceneNumbersLocked, type Paragraph } from "@screenplay/engine";
import { DICTATION, EMPTY_CONTEXT, type TakeResult, type ProposedElement } from "../src/shared/channels/dictation.ts";
import type { DesktopBridge } from "../src/shared/api.ts";
import type { EditorBridge } from "../src/renderer/core/editor-bridge.ts";
import { DocumentSession } from "../src/renderer/core/session.ts";
import { applyDraftFormatting, captureDraftTarget, hasSelection, targetIsCurrent, MAX_DRAFT_CHARS } from "../src/renderer/features/format-draft/target.ts";
import { DraftFormatController } from "../src/renderer/features/format-draft/controller.ts";

function paragraph(id: string, text: string, type: Paragraph["type"] = "action"): Paragraph { return { id, type, runs: [{ text }] }; }
function session(paragraphs = [paragraph("rough", "Maya says, No.")]) { return new DocumentSession(ScreenplayDoc.fromScript({ titlePage: [], paragraphs })); }
const formatted: ProposedElement[] = [{ type: "character", text: "MAYA", uncertainty: "" }, { type: "dialogue", text: "No.", uncertainty: "" }];
const source = (s: DocumentSession) => s.script().paragraphs.map((p) => [p.type, plainText(p.runs)]);

test("cross-paragraph selections with equal offsets are not collapsed", () => {
  assert.equal(hasSelection({ anchor: { paragraphId: "a", offset: 2 }, head: { paragraphId: "b", offset: 2 } }), true);
  assert.equal(hasSelection({ anchor: { paragraphId: "a", offset: 2 }, head: { paragraphId: "a", offset: 2 } }), false);
  assert.equal(hasSelection(null), false);
});
test("caret formats only the current paragraph, not the whole screenplay", () => {
  const s = session([paragraph("before", "Earlier."), paragraph("rough", "Maya says, No."), paragraph("after", "Later.")]);
  const target = captureDraftTarget(s, null, "rough");
  assert.equal(target.text, "Maya says, No.");
  applyDraftFormatting(s, target, formatted);
  assert.deepEqual(source(s), [["action", "Earlier."], ["character", "MAYA"], ["dialogue", "No."], ["action", "Later."]]);
  assert.equal(s.doc.paragraph("before").id, "before");
  assert.equal(s.doc.paragraph("after").id, "after");
});
test("one undo restores exact text/IDs; redo restores formatted elements", () => {
  const s = session(); const before = structuredClone(s.script());
  s.edit(() => s.doc.insertText("rough", 14, "!"));
  const typed = structuredClone(s.script());
  const target = captureDraftTarget(s, null, "rough");
  const caret = applyDraftFormatting(s, target, formatted);
  assert.equal(s.doc.paragraph(caret.paragraphId).type, "dialogue");
  s.undo.undo(); assert.deepEqual(s.script(), typed);
  s.undo.undo(); assert.deepEqual(s.script(), before);
  s.undo.redo(); s.undo.redo(); assert.deepEqual(source(s), [["character", "MAYA"], ["dialogue", "No."]]);
});
test("a partial selection keeps the surrounding words and marks", () => {
  const s = session([{ id: "rough", type: "action", runs: [{ text: "Before ", bold: true }, { text: "Maya says, No." }, { text: " After", italic: true }] }]);
  const target = captureDraftTarget(s, { anchor: { paragraphId: "rough", offset: 7 }, head: { paragraphId: "rough", offset: 21 } }, null);
  assert.equal(target.text, "Maya says, No.");
  applyDraftFormatting(s, target, formatted);
  const all = s.script().paragraphs;
  assert.equal(plainText(all[0]!.runs), "Before "); assert.equal(all[0]!.runs[0]!.bold, true);
  assert.equal(plainText(all.at(-1)!.runs), " After"); assert.equal(all.at(-1)!.runs[0]!.italic, true);
});
test("reversed selection ending at next paragraph's start excludes that paragraph", () => {
  const s = session([paragraph("a", "Maya says, No."), paragraph("b", "INT. ROOM - DAY", "sceneHeading")]);
  const target = captureDraftTarget(s, { anchor: { paragraphId: "b", offset: 0 }, head: { paragraphId: "a", offset: 0 } }, null);
  assert.deepEqual(target.paragraphIds, ["a"]);
  applyDraftFormatting(s, target, formatted);
  assert.equal(s.doc.paragraph("b").type, "sceneHeading");
});
test("a heading formatted together with an empty line below it keeps its scene", () => {
  const s = session([{ ...paragraph("h", "int room day", "sceneHeading"), sceneId: "room" }, paragraph("rough", "Maya waits."), { id: "blank", type: "action", runs: [] }, paragraph("after", "Later.")]);
  const target = captureDraftTarget(s, { anchor: { paragraphId: "h", offset: 0 }, head: { paragraphId: "after", offset: 0 } }, null);
  applyDraftFormatting(s, target, [{ type: "sceneHeading", text: "INT. ROOM - DAY", uncertainty: "" }, { type: "action", text: "Maya waits.", uncertainty: "" }]);
  assert.deepEqual(source(s), [["sceneHeading", "INT. ROOM - DAY"], ["action", "Maya waits."], ["action", "Later."]]);
  assert.equal(s.doc.paragraphs()[0]!.sceneId, "room");
});
test("a changed source is rejected; changes in other paragraphs are safe", () => {
  const s = session([paragraph("rough", "Maya says, No."), paragraph("other", "A door.")]);
  const target = captureDraftTarget(s, null, "rough");
  s.edit(() => s.doc.insertText("other", 0, "Outside: "));
  assert.equal(targetIsCurrent(s, target), true);
  s.edit(() => s.doc.insertText("rough", 0, "Wait. "));
  assert.equal(targetIsCurrent(s, target), false);
  const before = structuredClone(s.script());
  assert.throws(() => applyDraftFormatting(s, target, formatted), /passage changed/);
  assert.deepEqual(s.script(), before);
});
test("document swap, read-only and production locking prevent late apply", () => {
  const s = session(); const target = captureDraftTarget(s, null, "rough");
  assert.equal(targetIsCurrent(session(), target), false);
  s.setReadOnly(true); assert.equal(targetIsCurrent(s, target), false);
  s.setReadOnly(false); setSceneNumbersLocked(s.doc, true);
  assert.equal(targetIsCurrent(s, target), false);
});
test("inline notes, dual dialogue and numbered scenes are not silently destroyed", () => {
  for (const p of [
    { ...paragraph("rough", "No."), runs: [{ text: "No." }, { text: "keep me", note: true as const }] },
    { ...paragraph("rough", "No."), dual: { block: "duo", side: 1 as const } },
    { ...paragraph("rough", "INT. ROOM - NIGHT", "sceneHeading"), sceneNumber: "12A" },
  ]) { const s = session([p]); assert.throws(() => captureDraftTarget(s, null, "rough")); }
});
test("oversize, blank and invalid model output leave the original unchanged", () => {
  assert.throws(() => captureDraftTarget(session([paragraph("rough", "x".repeat(MAX_DRAFT_CHARS + 1))]), null, "rough"), /shorter passage/);
  assert.throws(() => captureDraftTarget(session([paragraph("rough", "  ")]), null, "rough"), /Click in the text/);
  const s = session(), target = captureDraftTarget(s, null, "rough"), before = structuredClone(s.script());
  assert.throws(() => applyDraftFormatting(s, target, []), /invalid/);
  assert.throws(() => applyDraftFormatting(s, target, [{ type: "bad" as any, text: "a", uncertainty: "" }]), /invalid/);
  assert.deepEqual(s.script(), before);
});
test("an existing scene's identity is preserved or replacement is refused", () => {
  const s = session([{ ...paragraph("heading", "Interior room night.", "sceneHeading"), sceneId: "scene-stable" }]);
  const target = captureDraftTarget(s, null, "heading");
  assert.throws(() => applyDraftFormatting(s, target, formatted), /scene heading/);
  applyDraftFormatting(s, target, [{ type: "sceneHeading", text: "INT. ROOM - NIGHT", uncertainty: "" }]);
  assert.equal(s.doc.paragraph("heading").sceneId, "scene-stable");
});

function harness(extra: Partial<TakeResult> = {}, manual = false) {
  let current = session(); const notices: string[] = [], channels: string[] = []; let review = 0;
  let finish!: (value: TakeResult) => void; let requested = 0;
  const controller = new DraftFormatController({
    session: () => current,
    editor: () => ({ getSelection: () => null, currentParagraphId: () => "rough", setSelection() {}, focus() {} }) as unknown as EditorBridge,
    context: () => EMPTY_CONTEXT,
    invoke: (async (channel: string, request: any) => {
      channels.push(channel);
      if (channel === DICTATION.cancelFormat) return undefined;
      requested = request.takeId;
      assert.equal(request.extractCommands, false);
      return new Promise<TakeResult>((resolve) => { finish = resolve; });
    }) as DesktopBridge["invoke"],
    alwaysReview: () => manual, offerFormatterSetup: () => notices.push("formatter setup"), review: () => { review++; }, applied: (m) => notices.push(m), notify: (m) => notices.push(m),
  });
  return { controller, notices, channels, session: () => current, swap: () => { current = session(); }, reviews: () => review,
    finish: () => finish({ takeId: requested, source: "text", transcript: "Maya says, No.", elements: formatted, diagnostics: [], warnings: [], commands: [], timings: { transcribeMs: 0, formatMs: 1, totalMs: 1 }, autoApplyErrors: [], ...extra }) };
}
test("a safe response formats directly in place without the sidebar or preview", async () => {
  const h = harness(); const done = h.controller.format(); h.finish(); await done;
  assert.equal(h.reviews(), 0); assert.equal(h.controller.snapshot().phase, "idle");
  assert.deepEqual(source(h.session()), [["character", "MAYA"], ["dialogue", "No."]]);
});
test("wording changes or absent fidelity checks require explicit central review", async () => {
  for (const extra of [{ autoApplyErrors: ["Words were dropped"] }, { autoApplyErrors: undefined }]) {
    const h = harness(extra); const done = h.controller.format(); h.finish(); await done;
    assert.equal(h.reviews(), 1); assert.equal(source(h.session())[0]![1], "Maya says, No.");
    assert.equal(h.controller.apply(), true); assert.equal(source(h.session()).length, 2);
  }
});
test("always-preview preference and cancellation keep the source intact", async () => {
  const h = harness({}, true); const done = h.controller.format(); h.finish(); await done;
  assert.equal(h.reviews(), 1); h.controller.cancel(); assert.equal(source(h.session()).length, 1);
});
test("cancellation aborts the owned request and discards a late response", async () => {
  const h = harness(); const done = h.controller.format(); h.controller.cancel(); h.finish(); await done;
  assert.ok(h.channels.includes(DICTATION.cancelFormat)); assert.equal(source(h.session()).length, 1); assert.equal(h.reviews(), 0);
});
test("document changes while the model runs are not overwritten", async () => {
  for (const swapped of [true, false]) {
    const h = harness(); const done = h.controller.format();
    if (swapped) h.swap(); else h.session().edit(() => h.session().doc.insertText("rough", 0, "New. "));
    h.finish(); await done; assert.equal(source(h.session()).length, 1); assert.match(h.notices[0]!, /changed/);
  }
});
test("model failure leaves the text and makes retry possible", async () => {
  const h = harness({ error: "Start your local model." }); const done = h.controller.format(); h.finish(); await done;
  assert.equal(h.controller.snapshot().phase, "idle"); assert.equal(source(h.session()).length, 1); assert.match(h.notices[0]!, /local model/);
});

test("missing formatter notifies clearly and opens formatter setup without altering the draft", async () => {
  const h = harness({ needsFormatterSetup: true, elements: [], error: "Set up the local formatting model, then try again." });
  const done = h.controller.format(); h.finish(); await done;
  assert.equal(h.controller.snapshot().phase, "idle");
  assert.equal(source(h.session()).length, 1);
  assert.match(h.notices[0]!, /Format Draft needs an AI provider or local formatting model/);
  assert.equal(h.notices[1], "formatter setup");
});

test("rough text typed into a new document's default heading can become dialogue", () => {
  const s = session([{ ...paragraph("rough", "Maya says, No.", "sceneHeading"), sceneId: "rough" }]);
  const target = captureDraftTarget(s, null, "rough");
  applyDraftFormatting(s, target, formatted);
  assert.deepEqual(source(s), [["character", "MAYA"], ["dialogue", "No."]]);
});

test("a line formatted right under its speaker's cue doesn't repeat the cue", () => {
  const under = (cue: string, elements: ProposedElement[]) => {
    const s = session([paragraph("cue", cue, "character"), paragraph("rough", "maya says no", "dialogue"), paragraph("after", "Later.")]);
    const before = structuredClone(s.script());
    applyDraftFormatting(s, captureDraftTarget(s, null, "rough"), elements);
    const result = source(s).slice(0, -1);
    s.undo.undo();
    assert.deepEqual(s.script(), before);
    return result;
  };
  const line = formatted[1]!, as = (text: string) => [{ type: "character" as const, text, uncertainty: "" }, line];
  assert.deepEqual(under("MAYA", formatted), [["character", "MAYA"], ["dialogue", "No."]]);
  assert.deepEqual(under("MAYA (CONT'D)", formatted), [["character", "MAYA (CONT'D)"], ["dialogue", "No."]]);
  // The cue on the page says who speaks when the formatter can't tell.
  assert.deepEqual(under("MAYA", as("UNKNOWN")), [["character", "MAYA"], ["dialogue", "No."]]);
  // Another speaker, or a (V.O.) that the page doesn't have, stays.
  assert.deepEqual(under("MAYA", as("JUNE")), [["character", "MAYA"], ["character", "JUNE"], ["dialogue", "No."]]);
  assert.deepEqual(under("MAYA", as("MAYA (V.O.)")), [["character", "MAYA"], ["character", "MAYA (V.O.)"], ["dialogue", "No."]]);

  const aside = session([paragraph("cue", "MAYA", "character"), paragraph("aside", "(quietly)", "parenthetical"), paragraph("rough", "maya says no")]);
  applyDraftFormatting(aside, captureDraftTarget(aside, null, "rough"), formatted);
  assert.deepEqual(source(aside), [["character", "MAYA"], ["parenthetical", "(quietly)"], ["dialogue", "No."]]);
  // A selection that starts inside the cue deletes the end of the name, so the formatter's cue stays.
  const partial = session([paragraph("cue", "MAYA", "character"), paragraph("rough", "maya says no")]);
  applyDraftFormatting(partial, captureDraftTarget(partial, { anchor: { paragraphId: "cue", offset: 2 }, head: { paragraphId: "rough", offset: 12 } }, null), formatted);
  assert.deepEqual(source(partial), [["character", "MA"], ["character", "MAYA"], ["dialogue", "No."]]);
});
test("Format Draft doesn't stop for a speaker that the cue above settles", async () => {
  const run = async (above: Paragraph) => {
    const s = session([above, paragraph("rough", "no")]);
    let reviews = 0;
    const elements: ProposedElement[] = [{ type: "character", text: "UNKNOWN", uncertainty: "Nobody is named." }, { type: "dialogue", text: "No.", uncertainty: "" }];
    const controller = new DraftFormatController({
      session: () => s, editor: () => ({ getSelection: () => null, currentParagraphId: () => "rough", setSelection() {}, focus() {} }) as unknown as EditorBridge,
      context: () => EMPTY_CONTEXT, alwaysReview: () => false, review: () => { reviews++; }, offerFormatterSetup() {}, applied() {}, notify() {},
      invoke: (async () => ({ takeId: 1, source: "text", transcript: "no", elements, warnings: [], autoApplyErrors: [], commands: [],
        diagnostics: [{ code: "unknown_speaker", severity: "error", message: "This line has no speaker.", elementIndex: 0 }],
        timings: { transcribeMs: 0, formatMs: 0, totalMs: 0 } }) satisfies TakeResult) as unknown as DesktopBridge["invoke"],
    });
    await controller.format();
    return { reviews, rows: source(s) };
  };
  assert.deepEqual(await run(paragraph("cue", "MAYA", "character")), { reviews: 0, rows: [["character", "MAYA"], ["dialogue", "No."]] });
  assert.equal((await run(paragraph("before", "Maya waits."))).reviews, 1);
});

test("a cue that a co-writer changes during the review doesn't get the line", async () => {
  const s = session([paragraph("cue", "MAYA", "character"), paragraph("rough", "maya says no")]);
  const notices: string[] = [];
  const controller = new DraftFormatController({
    session: () => s, editor: () => ({ getSelection: () => null, currentParagraphId: () => "rough", setSelection() {}, focus() {} }) as unknown as EditorBridge,
    context: () => EMPTY_CONTEXT, alwaysReview: () => true, review() {}, offerFormatterSetup() {}, applied: (message) => notices.push(message), notify: (message) => notices.push(message),
    invoke: (async () => ({ takeId: 1, source: "text", transcript: "maya says no", elements: formatted, warnings: [], autoApplyErrors: [], commands: [], diagnostics: [],
      timings: { transcribeMs: 0, formatMs: 0, totalMs: 0 } }) satisfies TakeResult) as unknown as DesktopBridge["invoke"],
  });
  await controller.format();
  s.edit(() => { s.doc.deleteRange({ paragraphId: "cue", offset: 0 }, { paragraphId: "cue", offset: 4 }); s.doc.insertText("cue", 0, "JUNE"); });
  assert.equal(controller.apply(), true);
  assert.deepEqual(source(s), [["character", "JUNE"], ["character", "MAYA"], ["dialogue", "No."]]);
  s.undo.undo();
  s.edit(() => { s.doc.deleteRange({ paragraphId: "cue", offset: 0 }, { paragraphId: "cue", offset: 4 }); s.doc.insertText("cue", 0, "MAYA"); });
  await controller.format();
  controller.apply();
  assert.deepEqual(source(s), [["character", "MAYA"], ["dialogue", "No."]]);
  assert.deepEqual(notices, ["Formatted 2 screenplay elements. Undo restores the rough draft.", "Formatted 1 screenplay element. Undo restores the rough draft."]);
});

function writing(extra: Partial<TakeResult> = {}) {
  const s = session([paragraph("rough", "Maya says, No."), paragraph("later", "A door.")]);
  const at = (paragraphId: string, offset: number) => ({ anchor: { paragraphId, offset }, head: { paragraphId, offset } });
  let selection = at("rough", 4), finish!: () => void;
  const seen: string[] = [];
  const editor = { getSelection: () => selection, currentParagraphId: () => selection.head.paragraphId,
    setSelection: (to: { paragraphId: string }) => { seen.push(`caret to ${s.doc.paragraph(to.paragraphId).type}`); }, focus: () => { seen.push("focus"); } } as unknown as EditorBridge;
  const controller = new DraftFormatController({
    session: () => s, editor: () => editor, context: () => EMPTY_CONTEXT, alwaysReview: () => false, offerFormatterSetup() {},
    review: () => { seen.push("review"); }, reviewLater: (earlier) => { seen.push(earlier ? "earlier review later" : "review later"); },
    announce: (message, to) => { seen.push(`announce ${s.doc.paragraph(to.paragraphId).type}: ${message}`); }, applied: (message) => { seen.push(message); }, notify: (message) => { seen.push(message); },
    invoke: ((_channel: string, request: any) => new Promise<TakeResult>((resolve) => { finish = () => resolve({ takeId: request.takeId, source: "text", transcript: "", elements: formatted,
      warnings: [], autoApplyErrors: [], commands: [], diagnostics: [], timings: { transcribeMs: 0, formatMs: 0, totalMs: 0 }, ...extra }); })) as unknown as DesktopBridge["invoke"],
  });
  return { s, seen, controller, moveTo: (id: string, offset: number) => { selection = at(id, offset); }, finish: () => finish() };
}
const DONE = "Formatted 2 screenplay elements. Undo restores the rough draft.";
test("formatting that finishes while the writer types in another line leaves their caret alone and offers the result", async () => {
  const moved = writing(), waiting = moved.controller.format();
  moved.moveTo("later", 7); moved.finish(); await waiting;
  assert.deepEqual(moved.seen, [`announce dialogue: ${DONE}`]);
  assert.deepEqual(source(moved.s), [["character", "MAYA"], ["dialogue", "No."], ["action", "A door."]]);

  // Anywhere in the passage itself, the caret goes to its end as before.
  const stayed = writing(), done = stayed.controller.format();
  stayed.moveTo("rough", 9); stayed.finish(); await done;
  assert.deepEqual(stayed.seen, ["caret to dialogue", "focus", DONE]);
});
test("a review never opens over a writer who has moved on; the result waits until they ask for it", async () => {
  const h = writing({ autoApplyErrors: ["Words were dropped"] }), done = h.controller.format();
  h.moveTo("later", 7); h.finish(); await done;
  assert.deepEqual(h.seen, ["review later"]);
  assert.equal(h.controller.snapshot().phase, "review");
  h.s.edit(() => h.s.doc.insertText("later", 7, " It opens."));
  h.controller.showReview();
  assert.deepEqual(h.seen, ["review later", "review"]);
  assert.equal(h.controller.apply(), true);
  assert.deepEqual(h.seen.at(-1), `announce dialogue: ${DONE}`);
  assert.deepEqual(source(h.s), [["character", "MAYA"], ["dialogue", "No."], ["action", "A door. It opens."]]);
});
test("Format Draft on another passage formats that one and keeps the waiting result for its own review", async () => {
  const h = writing({ autoApplyErrors: ["Words were dropped"] }), first = h.controller.format();
  h.moveTo("later", 7); h.finish(); await first;
  const waiting = h.controller.snapshot().take;
  const second = h.controller.format();
  assert.equal(h.controller.snapshot().phase, "working");
  assert.deepEqual(h.controller.snapshot().target!.paragraphIds, ["later"]);
  h.finish(); await second;
  assert.deepEqual(h.seen, ["review later", "review"]);
  assert.equal(h.controller.apply(), true);
  assert.deepEqual(h.seen.slice(-2), [DONE, "earlier review later"]);
  assert.equal(h.controller.snapshot().take, waiting);
  // Asked for again on its own passage, it opens instead of being formatted twice.
  h.moveTo("rough", 4);
  await h.controller.format();
  assert.equal(h.seen.at(-1), "review");
  assert.equal(h.controller.apply(), true);
  assert.deepEqual(source(h.s), [["character", "MAYA"], ["dialogue", "No."], ["character", "MAYA"], ["dialogue", "No."]]);
  assert.equal(h.controller.snapshot().phase, "idle");
});
test("a waiting review whose passage changed is dropped and the writer's words stay", async () => {
  const h = writing({ autoApplyErrors: ["Words were dropped"] }), done = h.controller.format();
  h.moveTo("later", 7); h.finish(); await done;
  h.s.edit(() => h.s.doc.insertText("rough", 0, "Wait. "));
  h.controller.showReview();
  assert.equal(h.controller.snapshot().phase, "idle");
  assert.match(h.seen.at(-1)!, /The passage changed before you reviewed it/);
  assert.equal(source(h.s)[0]![1], "Wait. Maya says, No.");
});
test("each warning is listed once and names the line it is about", async () => {
  const h = writing({ warnings: ["Two speakers may be mixed."], elements: [formatted[0]!, { ...formatted[1]!, text: "No, I will not go back there.", uncertainty: "Could be Dana." }],
    diagnostics: [{ code: "mixed", severity: "error", message: "Two speakers may be mixed.", elementIndex: 0 }, { code: "who", severity: "error", message: "Could be Dana.", elementIndex: 1 }] });
  const done = h.controller.format(); h.finish(); await done;
  assert.deepEqual(h.controller.snapshot().warnings, ["“No, I will not go…”: Could be Dana.", "“MAYA”: Two speakers may be mixed."]);
});
