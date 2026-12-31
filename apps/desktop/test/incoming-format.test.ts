import assert from "node:assert/strict";
import { test } from "node:test";
import { plainText, ScreenplayDoc } from "@screenplay/engine";
import { DICTATION, EMPTY_CONTEXT, type TakeResult } from "../src/shared/channels/dictation.ts";
import type { DesktopBridge } from "../src/shared/api.ts";
import type { EditorBridge, NewParagraph, Position, Selection } from "../src/renderer/core/editor-bridge.ts";
import { DocumentSession } from "../src/renderer/core/session.ts";
import { DraftFormatController } from "../src/renderer/features/format-draft/controller.ts";
import { IncomingFormatter } from "../src/renderer/features/format-draft/incoming.ts";

const rows = (s: DocumentSession) => s.script().paragraphs.map(p => [p.type, plainText(p.runs)]);
async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Incoming formatter did not settle");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
function harness() {
  let s = new DocumentSession(ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [{ id: "old", type: "action", runs: [{ text: "Keep this." }] }] }));
  let selection: Selection = { anchor: { paragraphId: "old", offset: 10 }, head: { paragraphId: "old", offset: 10 } };
  let enabled = true;
  let reviews = 0;
  const requests: { text: string; finish(extra?: Partial<TakeResult>): void }[] = [];
  const channels: string[] = [], notices: string[] = [];
  const editor = {
    getSelection: () => selection,
    currentParagraphId: () => selection.head.paragraphId,
    setSelection(at: Position) { selection = { anchor: at, head: at }; },
    focus() {},
    insertParagraphs(list: NewParagraph[], at: Position) {
      let ids: string[] = [];
      s.edit(() => { ids = s.doc.insertParagraphsAt(at, list.map(p => ({ id: "", type: p.type, runs: [{ text: p.text ?? "" }] }))); });
      const end = { paragraphId: ids.at(-1)!, offset: 0 };
      selection = { anchor: end, head: end };
      return ids;
    },
  } as unknown as EditorBridge;
  const invoke = (async (channel: string, request: any) => {
    channels.push(channel);
    if (channel === DICTATION.cancelFormat) return;
    assert.equal(request.extractCommands, false);
    return new Promise<TakeResult>(resolve => requests.push({ text: request.text, finish: (extra = {}) => resolve({
      takeId: request.takeId, source: "text", transcript: request.text,
      elements: [{ type: "character", text: "MAYA", uncertainty: "" }, { type: "dialogue", text: "No.", uncertainty: "" }],
      diagnostics: [], warnings: [], autoApplyErrors: [], commands: [], timings: { transcribeMs: 0, formatMs: 1, totalMs: 1 }, ...extra,
    }) }));
  }) as DesktopBridge["invoke"];
  const controller = new IncomingFormatter({
    session: () => s, editor: () => editor, context: () => EMPTY_CONTEXT, enabled: () => enabled, notify: m => notices.push(m), settleDelayMs: 0, invoke,
  });
  const draft = new DraftFormatController({
    session: () => s, editor: () => editor, context: () => EMPTY_CONTEXT, invoke,
    alwaysReview: () => false, offerFormatterSetup: () => notices.push("formatter setup"),
    review: () => { reviews++; }, applied: m => notices.push(m), notify: m => notices.push(m),
    takeHeld: (session, target) => controller.takeHeld(session, target),
    heldContinuation: (session, selection, caret) => controller.heldContinuation(session, selection, caret),
    clearHeld: (target) => controller.clearHeld(target),
  });
  return { get s() { return s; }, controller, draft, requests, channels, notices,
    reviews: () => reviews,
    selection: () => selection, select: (value: Selection) => { selection = value; },
    setEnabled: (value: boolean) => { enabled = value; },
    swap: () => { s = new DocumentSession(ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [{ id: "other", type: "action", runs: [{ text: "Other." }] }] })); },
    disable: () => { enabled = false; controller.cancel(); } };
}

test("only the incoming passage formats; earlier text and later typing remain outside the target", async () => {
  const h = harness();
  assert.equal(h.controller.accept("Maya says, No."), true);
  const caret = h.selection().head;
  h.s.edit(() => h.s.doc.insertText(caret.paragraphId, 0, "Keep typing."));
  await until(() => h.requests.length === 1);
  h.requests[0]!.finish();
  await until(() => h.controller.snapshot() === 0);
  assert.deepEqual(rows(h.s), [["action", "Keep this."], ["character", "MAYA"], ["dialogue", "No."], ["action", "Keep typing."]]);
  h.s.undo.undo();
  assert.deepEqual(rows(h.s), [["action", "Keep this."], ["action", "Maya says, No."], ["action", "Keep typing."]]);
});

test("successive takes queue and format in order without moving the continuation caret", async () => {
  const h = harness();
  h.controller.accept("Maya says, No.");
  await until(() => h.requests.length === 1);
  h.controller.accept("Maya says, Again.");
  const caret = h.selection();
  h.requests[0]!.finish();
  await until(() => h.requests.length === 2);
  assert.equal(h.requests[1]!.text, "Maya says, Again.");
  h.requests[1]!.finish({ elements: [{ type: "character", text: "MAYA", uncertainty: "" }, { type: "dialogue", text: "Again.", uncertainty: "" }] });
  await until(() => h.controller.snapshot() === 0);
  assert.deepEqual(rows(h.s), [["action", "Keep this."], ["character", "MAYA"], ["dialogue", "No."], ["character", "MAYA"], ["dialogue", "Again."], ["action", ""]]);
  assert.deepEqual(h.selection(), caret);
});

test("pasting in the middle preserves the words and styling before and after it", async () => {
  const h = harness();
  h.s.edit(() => h.s.doc.format("old", 0, 10, { bold: true }));
  h.select({ anchor: { paragraphId: "old", offset: 5 }, head: { paragraphId: "old", offset: 5 } });
  h.controller.accept("Maya says, No.");
  await until(() => h.requests.length === 1);
  h.requests[0]!.finish();
  await until(() => h.controller.snapshot() === 0);
  assert.deepEqual(rows(h.s), [["action", "Keep "], ["character", "MAYA"], ["dialogue", "No."], ["action", ""], ["action", "this."]]);
  assert.equal(h.s.script().paragraphs[0]!.runs[0]!.bold, true);
  assert.equal(h.s.script().paragraphs.at(-1)!.runs[0]!.bold, true);
});

test("edited or undone incoming text is never replaced by a late answer", async () => {
  for (const undo of [false, true]) {
    const h = harness();
    h.controller.accept("Maya says, No.");
    await until(() => h.requests.length === 1);
    if (undo) h.s.undo.undo();
    else {
      const id = h.s.script().paragraphs[1]!.id;
      h.s.edit(() => h.s.doc.insertText(id, 0, "Changed. "));
    }
    const before = structuredClone(h.s.script());
    h.requests[0]!.finish();
    await until(() => h.controller.snapshot() === 0);
    assert.deepEqual(h.s.script(), before);
  }
});

test("switching off cancels active and queued formatting and keeps all dictated text", async () => {
  const h = harness();
  h.controller.accept("Maya says, No.");
  await until(() => h.requests.length === 1);
  h.controller.accept("Another take.");
  const before = structuredClone(h.s.script());
  h.disable();
  h.requests[0]!.finish();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(h.controller.snapshot(), 0);
  assert.equal(h.requests.length, 1);
  assert.ok(h.channels.includes(DICTATION.cancelFormat));
  assert.deepEqual(h.s.script(), before);
  assert.equal(h.controller.accept("Still off."), false);
});

test("uncertain output or model failure keeps the original incoming text", async () => {
  for (const extra of [{ autoApplyErrors: ["Wording changed"] }, { error: "Local model unavailable" }]) {
    const h = harness();
    h.controller.accept("Maya says, No.");
    await until(() => h.requests.length === 1);
    const before = structuredClone(h.s.script());
    h.requests[0]!.finish(extra);
    await until(() => h.controller.snapshot() === 0);
    assert.deepEqual(h.s.script(), before);
    assert.match(h.notices[0]!, "error" in extra ? /Local model unavailable/ : /kept unchanged/);
  }
});

test("a note about dropped cue words does not stop automatic formatting; any other note does", async () => {
  // What the checks say about a scene dictated with a heading and four "X says": the cue words went, as intended.
  const note = { code: "omitted_words", severity: "warning" as const, elementIndex: null,
    message: "5 spoken words are not in the result. Dictation cues such as 'interior' or 'says' are expected to go; compare the rest with your transcript. Missing: interior, says" };
  const h = harness();
  h.controller.accept("Interior, Maya's bedroom, day. Maya says, No.");
  await until(() => h.requests.length === 1);
  h.requests[0]!.finish({ diagnostics: [note] });
  await until(() => h.controller.snapshot() === 0);
  assert.deepEqual(rows(h.s), [["action", "Keep this."], ["character", "MAYA"], ["dialogue", "No."], ["action", ""]]);
  assert.deepEqual(h.notices, []);

  // A note that points at lost dialogue, and an error, each still send the take to review.
  for (const other of [
    { code: "correction_in_dialogue", severity: "warning" as const, elementIndex: 1, message: "A correction was removed from inside a line of dialogue." },
    { code: "source_quote", severity: "error" as const, elementIndex: 0, message: "Line 1 isn't in your original text." },
  ]) {
    const stopped = harness();
    stopped.controller.accept("Maya says, No.");
    await until(() => stopped.requests.length === 1);
    const before = structuredClone(stopped.s.script());
    stopped.requests[0]!.finish({ diagnostics: [note, other] });
    await until(() => stopped.controller.snapshot() === 0);
    assert.deepEqual(stopped.s.script(), before);
    assert.match(stopped.notices[0]!, /kept unchanged/);
  }
});

test("slips in the dictation format cleanly without CHECK notes; a dropped line still waits, and the notice says why", async () => {
  // The writer never said a time of day. The model formats the scene directly without inserting CHECK notes or toasts.
  const heading = { type: "sceneHeading" as const, text: "INT. MAYA'S BEDROOM", uncertainty: "Time of day not specified." };
  const cue = { type: "character" as const, text: "MAYA", uncertainty: "" }, line = { type: "dialogue" as const, text: "No.", uncertainty: "" };
  const h = harness();
  h.controller.accept("Interior, Maya's bedroom. Maya says, No.");
  await until(() => h.requests.length === 1);
  h.requests[0]!.finish({ elements: [heading, cue, line], warnings: ["The scene heading has no time of day."], diagnostics: [
    { code: "uncertain", severity: "warning" as const, elementIndex: 0, message: "Time of day not specified." },
    { code: "model_warning", severity: "warning" as const, elementIndex: null, message: "The scene heading has no time of day." },
  ] });
  await until(() => h.controller.snapshot() === 0);
  assert.deepEqual(rows(h.s), [["action", "Keep this."], ["sceneHeading", "INT. MAYA'S BEDROOM"],
    ["character", "MAYA"], ["dialogue", "No."], ["action", ""]]);
  assert.deepEqual(h.notices, []);

  // "She says" with two women in the scene: the model picks one and formats cleanly without inserting a note.
  const guessed = harness();
  guessed.controller.accept("She says, No.");
  await until(() => guessed.requests.length === 1);
  guessed.requests[0]!.finish({ elements: [{ ...cue, uncertainty: "The speaker may be Maya or June." }, line],
    diagnostics: [{ code: "uncertain", severity: "warning" as const, elementIndex: 0, message: "The speaker may be Maya or June." }] });
  await until(() => guessed.controller.snapshot() === 0);
  assert.deepEqual(rows(guessed.s), [["action", "Keep this."], ["character", "MAYA"], ["dialogue", "No."], ["action", ""]]);
  assert.deepEqual(guessed.notices, []);

  // A line with no speaker at all formats cleanly with an UNKNOWN cue and no CHECK note or toast.
  const nobody = harness();
  nobody.controller.accept("Maya walks in. Says, get out of my house. June says, No.");
  await until(() => nobody.requests.length === 1);
  nobody.requests[0]!.finish({ elements: [
    { type: "action" as const, text: "MAYA walks in.", uncertainty: "" },
    { type: "character" as const, text: "UNKNOWN", uncertainty: "No speaker is identified for this line." },
    { type: "dialogue" as const, text: "Get out of my house.", uncertainty: "The last word may be \"mouse\"." },
    { type: "character" as const, text: "JUNE", uncertainty: "" }, line,
  ], diagnostics: [
    { code: "unknown_speaker", severity: "error" as const, elementIndex: 1, message: "This line has no speaker. Put the character's name in the cue." },
    { code: "uncertain", severity: "warning" as const, elementIndex: 1, message: "No speaker is identified for this line." },
    { code: "uncertain", severity: "warning" as const, elementIndex: 2, message: "The last word may be \"mouse\"." },
    { code: "model_warning", severity: "warning" as const, elementIndex: null, message: "One line has no identified speaker." },
  ] });
  await until(() => nobody.controller.snapshot() === 0);
  assert.deepEqual(rows(nobody.s), [["action", "Keep this."], ["action", "MAYA walks in."],
    ["character", "UNKNOWN"], ["dialogue", "Get out of my house."], ["character", "JUNE"], ["dialogue", "No."], ["action", ""]]);
  assert.deepEqual(nobody.notices, []);

  // The model dropped a line of dialogue. That is damage, not a slip: the text stays as dictated and the notice says why.
  const stopped = harness();
  stopped.controller.accept("Maya says, No. June says, Yes.");
  await until(() => stopped.requests.length === 1);
  const before = structuredClone(stopped.s.script());
  stopped.requests[0]!.finish({ diagnostics: [{ code: "missing_speech", severity: "warning" as const, elementIndex: null, message: "A line of dialogue may have been dropped." }] });
  await until(() => stopped.controller.snapshot() === 0);
  assert.deepEqual(stopped.s.script(), before);
  assert.deepEqual(stopped.notices, ["Incoming text kept unchanged: A line of dialogue may have been dropped. Use Format Draft to review it."]);

  // A held pasted passage never calls itself a "dictated scene" in the notice.
  const reordered = harness();
  reordered.controller.accept("Maya says, No.");
  await until(() => reordered.requests.length === 1);
  reordered.requests[0]!.finish({ autoApplyErrors: ["The formatter changed the order of the dictated scene."] });
  await until(() => reordered.controller.snapshot() === 0);
  assert.deepEqual(reordered.notices, ["Incoming text kept unchanged: The formatter changed the order of the scene. Use Format Draft to review it."]);
});

test("explicit highlights use normal paste rather than expanding an automatic replacement", () => {
  const h = harness();
  h.select({ anchor: { paragraphId: "old", offset: 0 }, head: { paragraphId: "old", offset: 4 } });
  assert.equal(h.controller.accept("New text."), false);
  assert.deepEqual(rows(h.s), [["action", "Keep this."]]);
});

test("Format Draft reuses a held incoming take for review without calling the model again", async () => {
  for (const extra of [
    { autoApplyErrors: ["Wording changed"] },
    { diagnostics: [{ code: "missing_speech", severity: "warning" as const, elementIndex: null, message: "A line of dialogue may have been dropped." }] },
  ]) {
    const h = harness();
    h.controller.accept("Maya says, No.");
    await until(() => h.requests.length === 1);
    h.requests[0]!.finish(extra);
    await until(() => h.controller.snapshot() === 0);
    const heldId = h.s.script().paragraphs[1]!.id;
    h.select({ anchor: { paragraphId: heldId, offset: 0 }, head: { paragraphId: heldId, offset: 0 } });
    await h.draft.format();
    assert.equal(h.requests.length, 1);
    assert.equal(h.reviews(), 1);
    assert.equal(h.draft.snapshot().phase, "review");
    assert.ok((h.draft.snapshot().warnings?.length ?? 0) > 0);
    assert.equal(h.draft.apply(), true);
    assert.deepEqual(rows(h.s), [["action", "Keep this."], ["character", "MAYA"], ["dialogue", "No."], ["action", ""]]);
  }
});

test("held cache matches an explicit full selection, ignores partial selections, and keeps only the latest held take", async () => {
  const h = harness();
  h.controller.accept("Maya says, First.");
  await until(() => h.requests.length === 1);
  h.requests[0]!.finish({ autoApplyErrors: ["Wording changed"] });
  await until(() => h.controller.snapshot() === 0);
  const firstId = h.s.script().paragraphs[1]!.id;

  h.controller.accept("Maya says, Second.");
  await until(() => h.requests.length === 2);
  h.requests[1]!.finish({ autoApplyErrors: ["Wording changed"],
    elements: [{ type: "character", text: "MAYA", uncertainty: "" }, { type: "dialogue", text: "Second.", uncertainty: "" }] });
  await until(() => h.controller.snapshot() === 0);
  const secondId = h.s.script().paragraphs[2]!.id;

  // Partial selection inside the held paragraph does not reuse the whole-paragraph take.
  h.select({ anchor: { paragraphId: secondId, offset: 0 }, head: { paragraphId: secondId, offset: 4 } });
  const partial = h.draft.format();
  await until(() => h.requests.length === 3);
  h.draft.cancel();
  h.requests[2]!.finish();
  await partial;

  // Older held take was evicted when the newer take was held.
  h.select({ anchor: { paragraphId: firstId, offset: 0 }, head: { paragraphId: firstId, offset: 0 } });
  const older = h.draft.format();
  await until(() => h.requests.length === 4);
  h.draft.cancel();
  h.requests[3]!.finish();
  await older;

  // Exact full-paragraph selection reuses the newest held take.
  h.select({ anchor: { paragraphId: secondId, offset: 0 }, head: { paragraphId: secondId, offset: "Maya says, Second.".length } });
  await h.draft.format();
  assert.equal(h.requests.length, 4);
  assert.equal(h.reviews(), 1);
  assert.equal(h.draft.snapshot().take?.elements[1]?.text, "Second.");
});

test("held cache invalidates on discard, edit, cancel, disabling Auto-format, document switch, and non-reviewable holds", async () => {
  // Discarding review ("Keep original" -> draft.cancel()) clears the cache so a retry calls the model.
  {
    const h = harness();
    h.controller.accept("Maya says, No.");
    await until(() => h.requests.length === 1);
    h.requests[0]!.finish({ autoApplyErrors: ["Wording changed"] });
    await until(() => h.controller.snapshot() === 0);
    const heldId = h.s.script().paragraphs[1]!.id;
    h.select({ anchor: { paragraphId: heldId, offset: 0 }, head: { paragraphId: heldId, offset: 0 } });
    await h.draft.format();
    assert.equal(h.requests.length, 1);
    h.draft.cancel();
    const retry = h.draft.format();
    await until(() => h.requests.length === 2);
    h.requests[1]!.finish();
    await retry;
    assert.deepEqual(rows(h.s), [["action", "Keep this."], ["character", "MAYA"], ["dialogue", "No."], ["action", ""]]);
  }

  // Editing the held paragraph invalidates the cache.
  {
    const h = harness();
    h.controller.accept("Maya says, No.");
    await until(() => h.requests.length === 1);
    h.requests[0]!.finish({ autoApplyErrors: ["Wording changed"] });
    await until(() => h.controller.snapshot() === 0);
    const heldId = h.s.script().paragraphs[1]!.id;
    h.s.edit(() => h.s.doc.insertText(heldId, 0, "Wait. "));
    h.select({ anchor: { paragraphId: heldId, offset: 0 }, head: { paragraphId: heldId, offset: 0 } });
    const done = h.draft.format();
    await until(() => h.requests.length === 2);
    h.requests[1]!.finish();
    await done;
  }

  // Disabling Auto-format or cancelling incomingFormatter invalidates the cache even if re-enabled later.
  for (const mode of ["disable", "cancel", "toggleSetting"] as const) {
    const h = harness();
    h.controller.accept("Maya says, No.");
    await until(() => h.requests.length === 1);
    h.requests[0]!.finish({ autoApplyErrors: ["Wording changed"] });
    await until(() => h.controller.snapshot() === 0);
    const heldId = h.s.script().paragraphs[1]!.id;
    if (mode === "disable") { h.disable(); h.setEnabled(true); }
    else if (mode === "cancel") h.controller.cancel();
    else h.setEnabled(false);
    h.select({ anchor: { paragraphId: heldId, offset: 0 }, head: { paragraphId: heldId, offset: 0 } });
    const done = h.draft.format();
    await until(() => h.requests.length === 2);
    h.requests[1]!.finish();
    await done;
  }

  // Document switch invalidates the cached take.
  {
    const h = harness();
    h.controller.accept("Maya says, No.");
    await until(() => h.requests.length === 1);
    h.requests[0]!.finish({ autoApplyErrors: ["Wording changed"] });
    await until(() => h.controller.snapshot() === 0);
    h.swap();
    h.select({ anchor: { paragraphId: "other", offset: 0 }, head: { paragraphId: "other", offset: 0 } });
    const done = h.draft.format();
    await until(() => h.requests.length === 2);
    h.requests[1]!.finish();
    await done;
  }

  // Errors, setup-needed takes, and empty elements are never cached.
  for (const extra of [
    { error: "Local model unavailable" },
    { needsFormatterSetup: true as const, error: "Set up the local formatting model, then try again." },
    { elements: [], autoApplyErrors: ["Nothing formatted"] },
  ]) {
    const h = harness();
    h.controller.accept("Maya says, No.");
    await until(() => h.requests.length === 1);
    h.requests[0]!.finish(extra);
    await until(() => h.controller.snapshot() === 0);
    if ("needsFormatterSetup" in extra) {
      assert.deepEqual(h.notices, ["Incoming text kept. Set up the local formatting model, then try again."]);
    }
    const heldId = h.s.script().paragraphs[1]!.id;
    h.select({ anchor: { paragraphId: heldId, offset: 0 }, head: { paragraphId: heldId, offset: 0 } });
    const done = h.draft.format();
    await until(() => h.requests.length === 2);
    h.requests[1]!.finish();
    await done;
  }
});

test("Format Draft from the untouched continuation paragraph opens the held take; typing there or manual warnings keep existing behavior", async () => {
  // Leaving the caret on the blank continuation paragraph after a held take opens review directly without a second call.
  {
    const h = harness();
    h.controller.accept("Maya says, No.");
    await until(() => h.requests.length === 1);
    h.requests[0]!.finish({ autoApplyErrors: ["Wording changed"] });
    await until(() => h.controller.snapshot() === 0);
    // Caret is still on the blank continuation paragraph inserted by accept().
    assert.equal(h.selection().head.paragraphId, h.s.script().paragraphs[2]!.id);
    await h.draft.format();
    assert.equal(h.requests.length, 1);
    assert.equal(h.reviews(), 1);
    assert.equal(h.draft.snapshot().phase, "review");
    assert.equal(h.draft.apply(), true);
    assert.deepEqual(rows(h.s), [["action", "Keep this."], ["character", "MAYA"], ["dialogue", "No."], ["action", ""]]);
  }

  // Typing into the continuation paragraph formats that new paragraph instead of reusing the older held take.
  {
    const h = harness();
    h.controller.accept("Maya says, No.");
    await until(() => h.requests.length === 1);
    h.requests[0]!.finish({ autoApplyErrors: ["Wording changed"] });
    await until(() => h.controller.snapshot() === 0);
    const contId = h.s.script().paragraphs[2]!.id;
    h.s.edit(() => h.s.doc.insertText(contId, 0, "New draft line."));
    const done = h.draft.format();
    await until(() => h.requests.length === 2);
    assert.equal(h.requests[1]!.text, "New draft line.");
    h.requests[1]!.finish();
    await done;
    assert.equal(h.reviews(), 0);
  }

  // Fresh manual Format Draft with a warning-severity diagnostic still applies directly (autoApplyHold only applies to cached takes).
  {
    const h = harness();
    h.select({ anchor: { paragraphId: "old", offset: 0 }, head: { paragraphId: "old", offset: 0 } });
    const done = h.draft.format();
    await until(() => h.requests.length === 1);
    h.requests[0]!.finish({
      diagnostics: [{ code: "missing_speech", severity: "warning", elementIndex: null, message: "A line of dialogue may have been dropped." }],
    });
    await done;
    assert.equal(h.reviews(), 0);
    assert.equal(h.draft.snapshot().phase, "idle");
  }
});

test("two takes in a row into the empty line under a typed cue keep one cue and one line for each speaker", async () => {
  const h = harness();
  h.s.edit(() => { h.s.doc.insertParagraph(1, { id: "cue", type: "character", runs: [{ text: "MAYA" }] }); h.s.doc.insertParagraph(2, { id: "line", type: "dialogue", runs: [] }); });
  const at = { paragraphId: "line", offset: 0 };
  h.select({ anchor: at, head: at });
  h.controller.accept("the bus is late");
  h.controller.accept("June says it always is");
  await until(() => h.requests.length === 1);
  h.requests[0]!.finish({ elements: [{ type: "character", text: "MAYA", uncertainty: "" }, { type: "dialogue", text: "The bus is late.", uncertainty: "" }] });
  await until(() => h.requests.length === 2);
  h.requests[1]!.finish({ elements: [{ type: "character", text: "JUNE", uncertainty: "" }, { type: "dialogue", text: "It always is.", uncertainty: "" }] });
  await until(() => h.controller.snapshot() === 0);
  assert.deepEqual(rows(h.s), [["action", "Keep this."], ["character", "MAYA"], ["dialogue", "The bus is late."],
    ["character", "JUNE"], ["dialogue", "It always is."], ["action", ""]]);
});
