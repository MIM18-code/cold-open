import assert from "node:assert/strict";
import { test } from "node:test";
import { plainText, ScreenplayDoc } from "@screenplay/engine";
import { DICTATION, EMPTY_CONTEXT, type TakeResult } from "../src/shared/channels/dictation.ts";
import type { DesktopBridge } from "../src/shared/api.ts";
import type { EditorBridge, NewParagraph, Position, Selection } from "../src/renderer/core/editor-bridge.ts";
import { DocumentSession } from "../src/renderer/core/session.ts";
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
  const s = new DocumentSession(ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [{ id: "old", type: "action", runs: [{ text: "Keep this." }] }] }));
  let selection: Selection = { anchor: { paragraphId: "old", offset: 10 }, head: { paragraphId: "old", offset: 10 } };
  let enabled = true;
  const requests: { text: string; finish(extra?: Partial<TakeResult>): void }[] = [];
  const channels: string[] = [], notices: string[] = [];
  const editor = {
    getSelection: () => selection,
    insertParagraphs(list: NewParagraph[], at: Position) {
      let ids: string[] = [];
      s.edit(() => { ids = s.doc.insertParagraphsAt(at, list.map(p => ({ id: "", type: p.type, runs: [{ text: p.text ?? "" }] }))); });
      const end = { paragraphId: ids.at(-1)!, offset: 0 };
      selection = { anchor: end, head: end };
      return ids;
    },
  } as unknown as EditorBridge;
  const controller = new IncomingFormatter({
    session: () => s, editor: () => editor, context: () => EMPTY_CONTEXT, enabled: () => enabled, notify: m => notices.push(m),
    invoke: (async (channel: string, request: any) => {
      channels.push(channel);
      if (channel === DICTATION.cancelFormat) return;
      assert.equal(request.extractCommands, false);
      return new Promise<TakeResult>(resolve => requests.push({ text: request.text, finish: (extra = {}) => resolve({
        takeId: request.takeId, source: "text", transcript: request.text,
        elements: [{ type: "character", text: "MAYA", uncertainty: "" }, { type: "dialogue", text: "No.", uncertainty: "" }],
        diagnostics: [], warnings: [], autoApplyErrors: [], commands: [], timings: { transcribeMs: 0, formatMs: 1, totalMs: 1 }, ...extra,
      }) }));
    }) as DesktopBridge["invoke"],
  });
  return { s, controller, requests, channels, notices, selection: () => selection, select: (value: Selection) => { selection = value; },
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
    assert.match(h.notices[0]!, "error" in extra ? /Local model unavailable/ : /kept as dictated/);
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
    { code: "source_quote", severity: "error" as const, elementIndex: 0, message: "Line 1 isn't in what you said." },
  ]) {
    const stopped = harness();
    stopped.controller.accept("Maya says, No.");
    await until(() => stopped.requests.length === 1);
    const before = structuredClone(stopped.s.script());
    stopped.requests[0]!.finish({ diagnostics: [note, other] });
    await until(() => stopped.controller.snapshot() === 0);
    assert.deepEqual(stopped.s.script(), before);
    assert.match(stopped.notices[0]!, /kept as dictated/);
  }
});

test("slips in the dictation are formatted and noted; a dropped line still waits, and the notice says why", async () => {
  // The writer never said a time of day. The model formats the scene and says so twice: on the heading and as a warning.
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
  // The note is a line in the script, under the heading it is about, until the writer deletes it. It says the point once.
  assert.deepEqual(rows(h.s), [["action", "Keep this."], ["sceneHeading", "INT. MAYA'S BEDROOM"],
    ["note", "CHECK: Time of day not specified."], ["character", "MAYA"], ["dialogue", "No."], ["action", ""]]);
  assert.deepEqual(h.notices, ["Formatted. 1 line is marked CHECK in the script. Delete each note when you've dealt with it. Undo restores what you dictated."]);

  // "She says" with two women in the scene: the model picks one and says it is unsure. The scene is still formatted.
  const guessed = harness();
  guessed.controller.accept("She says, No.");
  await until(() => guessed.requests.length === 1);
  guessed.requests[0]!.finish({ elements: [{ ...cue, uncertainty: "The speaker may be Maya or June." }, line],
    diagnostics: [{ code: "uncertain", severity: "warning" as const, elementIndex: 0, message: "The speaker may be Maya or June." }] });
  await until(() => guessed.controller.snapshot() === 0);
  assert.deepEqual(rows(guessed.s), [["action", "Keep this."], ["note", "CHECK: The speaker may be Maya or June."], ["character", "MAYA"], ["dialogue", "No."], ["action", ""]]);

  // A line with no speaker at all. The cue reads UNKNOWN and the note sits above the cue, never between it and the line.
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
  // The model's "no speaker" on the cue and on the take say what the app's note says. Its doubt about a word is a second point.
  assert.deepEqual(rows(nobody.s), [["action", "Keep this."], ["action", "MAYA walks in."],
    ["note", "CHECK: This line has no speaker. Put the character's name in the cue. The last word may be \"mouse\"."],
    ["character", "UNKNOWN"], ["dialogue", "Get out of my house."], ["character", "JUNE"], ["dialogue", "No."], ["action", ""]]);
  assert.match(nobody.notices[0] ?? "", /^Formatted\. 1 line is marked CHECK/);

  // The model dropped a line of dialogue. That is damage, not a slip: the text stays as dictated and the notice says why.
  const stopped = harness();
  stopped.controller.accept("Maya says, No. June says, Yes.");
  await until(() => stopped.requests.length === 1);
  const before = structuredClone(stopped.s.script());
  stopped.requests[0]!.finish({ diagnostics: [{ code: "missing_speech", severity: "warning" as const, elementIndex: null, message: "A line of dialogue may have been dropped." }] });
  await until(() => stopped.controller.snapshot() === 0);
  assert.deepEqual(stopped.s.script(), before);
  assert.deepEqual(stopped.notices, ["Incoming text kept as dictated: A line of dialogue may have been dropped. Use Format Draft to review it."]);
});

test("explicit highlights use normal paste rather than expanding an automatic replacement", () => {
  const h = harness();
  h.select({ anchor: { paragraphId: "old", offset: 0 }, head: { paragraphId: "old", offset: 4 } });
  assert.equal(h.controller.accept("New text."), false);
  assert.deepEqual(rows(h.s), [["action", "Keep this."]]);
});
