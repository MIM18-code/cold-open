// The selection, the caret, Undo, pastes and compositions of a writer in the script editor while co-writers edit the
// same lines. The script is written out with the caret as | and a selection in [ ].
import { advance, begin, chance } from "./world.ts";

import assert from "node:assert/strict";
import { test } from "node:test";
import { moveScene, plainText, ScreenplayDoc, type ElementType } from "@screenplay/engine";
import * as Y from "yjs";

import { DocumentSession } from "../../src/renderer/core/session.ts";
import { openEditor } from "./page.ts";

const IDS = "abcdefgh";

/** A writer in a script of these lines; a line in capitals starts a scene. */
async function writer(script: string, types: ElementType[] = []) {
  begin(1);
  const ydoc = new Y.Doc();
  ydoc.clientID = 500;
  const lines = script.split("\n"), text = (line: string) => line.replace(/[[\]|]/g, "");
  const session = new DocumentSession(ScreenplayDoc.fromScript({
    titlePage: [], paragraphs: lines.map((line, i) => ({ id: IDS[i]!, type: types[i] ?? (/^[^a-z]+$/.test(line) ? "sceneHeading" : "action"), runs: text(line) ? [{ text: text(line) }] : [] })),
  }, ydoc));
  session.undo.clear();
  const { app, editor, view } = await openEditor(session), { doc } = session;
  const at = (mark: RegExp) => {
    const i = lines.findIndex((line) => mark.test(line));
    return { paragraphId: IDS[i]!, offset: text(lines[i]!.slice(0, lines[i]!.search(mark))).length };
  };
  if (/[[|]/.test(script)) editor.setSelection(at(/[[|]/), at(/[\]|]/));
  let clientID = 1000;
  return {
    app, editor, view, session, doc,
    show() {
      const selection = editor.getSelection()!, ends = [selection.anchor, selection.head].sort((a, b) => doc.bodyIndex(a) - doc.bodyIndex(b));
      const isCaret = doc.bodyIndex(ends[0]!) === doc.bodyIndex(ends[1]!);
      return doc.paragraphs().map(({ id, runs }) => {
        let line = plainText(runs);
        const mark = (end: number, sign: string) => { if (ends[end]!.paragraphId === id) line = line.slice(0, ends[end]!.offset) + sign + line.slice(ends[end]!.offset); };
        if (isCaret) mark(0, "|");
        else (mark(1, "]"), mark(0, "["));
        return line;
      }).join("\n");
    },
    /** What a co-writer did, in one update. */
    peer(edit: (doc: ScreenplayDoc) => void, seed = clientID++) {
      const copy = ScreenplayDoc.fromUpdate(doc.encodeState()), known = Y.encodeStateVector(copy.ydoc);
      copy.ydoc.clientID = seed;
      edit(copy);
      doc.applyUpdate(Y.encodeStateAsUpdate(copy.ydoc, known), "net");
    },
    close() { if (!view.isDestroyed) editor.destroy(); session.destroy(); advance(60_000); },
  };
}
type Writer = Awaited<ReturnType<typeof writer>>;
const insert = (id: string, offset: number, text: string) => (doc: ScreenplayDoc) => doc.insertText(id, offset, text);

test("what a co-writer types beside a selection or a caret stays out of it", async () => {
  const cases: [string, (doc: ScreenplayDoc) => void, string][] = [
    ["Hay [falls] slowly.", insert("a", 4, "wet "), "Hay wet [falls] slowly."],
    ["[Hay] falls.", insert("a", 0, "Dry "), "Dry [Hay] falls."],
    ["Hay [falls] slowly.", insert("a", 9, "X"), "Hay [falls]X slowly."],
    ["Hay [falls] slowly.", insert("a", 6, "X"), "Hay [faXlls] slowly."],
    ["Hay [falls] slowly.", (doc) => doc.splitParagraph("a", 4), "Hay \n[falls] slowly."],
    ["Hay [falls] slowly.", (doc) => doc.deleteText("a", 4, 5), "Hay | slowly."],
    ["Hay [falls.\nMilk] drips.", insert("a", 4, "wet "), "Hay wet [falls.\nMilk] drips."],
    ["Hay| falls.", insert("a", 3, "X"), "Hay|X falls."],
    ["Hay falls.|", (doc) => doc.splitParagraph("a", 10), "Hay falls.|\n"],
    ["|Hay falls.", insert("a", 0, "Dry "), "|Dry Hay falls."],
  ];
  for (const [before, edit, after] of cases) {
    const ana = await writer(before);
    ana.peer(edit);
    assert.equal(ana.show(), after);
    ana.view.type("é");
    assert.equal(ana.show(), after.replace(/\[[^\]]*\]|\|/, "é|"), "typed over");
    ana.close();
  }
  const ana = await writer("Hay falls slowly.");
  ana.editor.setSelection({ paragraphId: "a", offset: 9 }, { paragraphId: "a", offset: 4 });
  ana.peer(insert("a", 4, "wet "));
  assert.deepEqual(ana.editor.getSelection(), { anchor: { paragraphId: "a", offset: 13 }, head: { paragraphId: "a", offset: 8 } });
  ana.close();
});

test("a selection goes along with a scene, but never grows over what is between two", async () => {
  const script = "BARN\nHay [falls.\nDAIRY\nMilk] drips.\nSILO\nDust settles.";
  const cases: [string, (doc: ScreenplayDoc) => void, string][] = [
    ["BARN\nHay [falls].\nDAIRY\nMilk drips.", (doc) => moveScene(doc, "a", null), "DAIRY\nMilk drips.\nBARN\nHay [falls]."],
    ["BARN\nHay [falls].\nDAIRY\nMilk drips.", (doc) => { moveScene(doc, "a", null); doc.insertText("b", 6, "X"); }, "DAIRY\nMilk drips.\nBARN\nHay [faXlls]."],
    // Offline, a co-writer took out the end of the selection and moved the rest, or moved each half.
    ["BARN\nHay [falls].\nDAIRY\nMilk drips.", (doc) => { doc.deleteText("b", 8, 2); moveScene(doc, "a", null); }, "|DAIRY\nMilk drips.\nBARN\nHay fall"],
    [script, (doc) => { moveScene(doc, "a", null); moveScene(doc, "c", "a"); }, "|SILO\nDust settles.\nDAIRY\nMilk drips.\nBARN\nHay falls."],
  ];
  for (const [before, edit, after] of cases) {
    const ana = await writer(before);
    ana.peer(edit);
    assert.equal(ana.show(), after);
    ana.close();
  }
});

test("Undo and Redo put the caret back on its words, wherever a co-writer's edits took them", async () => {
  const undone = async (before: string, edit: (ana: Writer) => void, peer: (doc: ScreenplayDoc) => void) => {
    const ana = await writer(before);
    edit(ana);
    ana.peer(peer);
    ana.session.undo.undo();
    const after = ana.show();
    ana.session.undo.redo();
    const redone = ana.show();
    ana.close();
    return [after, redone];
  };
  const dry = insert("a", 0, "Dry "), type = (letter: string) => ({ view }: Writer) => view.type(letter);
  assert.deepEqual(await undone("Hay falls.|", type("X"), dry), ["Dry Hay falls.|", "Dry Hay falls.X|"]);
  assert.deepEqual(await undone("Hay [falls] slowly.", type("X"), dry), ["Dry Hay [falls] slowly.", "Dry Hay X| slowly."]);
  assert.deepEqual(await undone("Hay falls|.", type("X"), (doc) => doc.splitParagraph("a", 4)), ["Hay \nfalls|.", "Hay \nfallsX|."]);
  assert.deepEqual(await undone("Hay [falls.\nMilk] drips.", type("X"), dry), ["Dry Hay [falls.\nMilk] drips.", "Dry Hay X| drips."]);
  // Find and Replace changes only the words that differ, so one end of the selection stays.
  assert.equal((await undone("Hay [falls slowly].", ({ editor }) => editor.replaceText("a", 4, 16, "walls slowly"), dry))[0], "Dry Hay [falls slowly].");
  // Text of an input method: back to where it began.
  assert.deepEqual(await undone("Hay| falls.", ({ view }) => { view.compose("n"); view.compose("ni"); view.endComposition(); advance(50); }, dry), ["Dry Hay| falls.", "Dry Hayni| falls."]);
});

test("a caret the browser has moved is not put back by a redraw before the editor hears of it", async () => {
  const redraws: ((ana: Writer) => void)[] = [
    ({ peer }) => peer(insert("b", 0, "x")),
    ({ editor }) => editor.setRemoteCursors([{ clientId: 2, name: "Ben", color: "#345", anchor: { paragraphId: "b", offset: 1 }, head: { paragraphId: "b", offset: 1 } }]),
    ({ editor }) => editor.setDecorations("find", [{ paragraphId: "b", from: 0, to: 2, className: "found" }]),
  ];
  for (const redraw of redraws) {
    const ana = await writer("abcdef|\nMilk drips.");
    ana.view.arrow(-1);
    redraw(ana);
    ana.view.report();
    assert.equal(ana.show().split("\n")[0], "abcde|f");
    // Focus can put the browser's caret at the top for a moment; the writer didn't.
    ana.view.fire("blur");
    ana.view.caret = { anchor: 1, head: 1 };
    redraw(ana);
    assert.equal(ana.show().split("\n")[0], "abcde|f");
    ana.close();
  }
});

test("a paste goes in although a co-writer typed while the clipboard was read, and is refused aloud if the writer did", async () => {
  const text = "First.\nSecond.";
  const paste = async (before: string, meanwhile: (ana: Writer) => void, literal: boolean) => {
    const ana = await writer(before);
    let done = (_read: unknown) => {};
    const read = new Promise((resolve) => { done = resolve; });
    let pasted: Promise<void> | undefined;
    if (literal) pasted = ana.editor.pasteLiteral(read as Promise<string>);
    else {
      window.desktop!.invoke = (async () => read) as never;
      ana.view.fire("paste", { isTrusted: true, preventDefault() {}, clipboardData: { getData: (type: string) => (type === "text/plain" ? text : "") } });
    }
    meanwhile(ana);
    done(literal ? "First" : { text });
    await pasted;
    for (let i = 0; i < 10; i++) await null;
    const result = [ana.show(), ...ana.app.ui.toasts.map(({ message }) => message)];
    ana.close();
    return result;
  };
  const dry = ({ peer }: Writer) => peer(insert("a", 0, "Dry ")), refused = "The cursor moved before the text could be pasted. Paste again.";
  assert.deepEqual(await paste("Hay|.\nMilk.", ({ peer }) => peer(insert("b", 0, "x")), false), ["HayFirst.\nSecond.|.\nxMilk."]);
  assert.deepEqual(await paste("Hay [falls].", dry, false), ["Dry Hay First.\nSecond.|."]);
  assert.deepEqual(await paste("Hay [falls].", dry, true), ["Dry Hay First|."]);
  for (const literal of [false, true]) {
    assert.deepEqual(await paste("Hay|.", ({ view }) => view.type("X"), literal), ["HayX|.", refused]);
    assert.deepEqual(await paste("Hay [falls].", ({ peer }) => peer(insert("a", 6, "X")), literal), ["Hay [faXlls].", refused], "over a co-writer's letter");
    assert.deepEqual(await paste("Hay [falls].", ({ peer }) => peer((doc) => doc.replaceText("a", 5, 8, "XXX")), literal), ["Hay [fXXXs].", refused], "over a co-writer's word of the same length");
    assert.deepEqual(await paste("Hay [falls].", ({ editor }) => editor.setSelection({ paragraphId: "a", offset: 0 }), literal), ["|Hay falls.", refused]);
    assert.deepEqual(await paste("Hay [falls].", ({ view }) => { view.hasFocus = () => false; }, literal), ["Hay [falls].", refused], "after going to another field");
  }
});

test("only a change at the caret is news of the caret, and grey text stays until then", async () => {
  const ana = await writer("Knock|\nMilk drips.\nDust settles.");
  let news = 0, dismissed = 0;
  ana.editor.onSelectionChange(() => news++);
  ana.editor.setGhostText({ paragraphId: "a", offset: 5, text: " at the door.", onDismiss: () => dismissed++ });
  ana.peer(insert("b", 0, "x"));
  ana.peer((doc) => doc.insertParagraph(0, { type: "action", runs: [{ text: "New." }] }));
  // Lines on both sides in one update: what is between them is drawn again.
  ana.peer((doc) => { doc.insertText(doc.paragraphs()[0]!.id, 0, "x"); doc.insertText("b", 0, "x"); });
  assert.deepEqual([news, dismissed], [0, 0]);
  assert.equal((ana.editor as unknown as { decorations: { find(): unknown[] } }).decorations.find().length, 1);
  ana.view.key("ArrowRight");
  assert.equal(ana.show().split("\n")[1], "Knock at the door.|");
  news = 0;
  ana.peer(insert("a", 0, "x"));
  assert.equal(news, 1);
  ana.editor.setGhostText({ paragraphId: "a", offset: 19, text: " Again.", onDismiss: () => dismissed++ });
  dismissed = 0;
  ana.peer(insert("a", 0, "x"));
  assert.equal(dismissed, 1);
  ana.close();
});

test("the caret going to another empty line, and its empty line changing type, are news of the caret", async () => {
  const ana = await writer("|\nMilk.\n\n", ["action", "action", "action", "action"]), told: string[] = [];
  const caret = () => `${ana.editor.currentParagraphId()} ${ana.editor.currentElementType()}`;
  ana.editor.onSelectionChange(() => { told.push(caret()); });
  ana.view.key("Tab");
  assert.notEqual(caret(), "a action");
  assert.deepEqual(told, [caret()]);
  for (const id of ["c", "d"]) ana.editor.setSelection({ paragraphId: id, offset: 0 });
  assert.deepEqual(told.slice(1), ["c action", "d action"]);
  ana.close();
});

test("a paste or a new element right after a composition keeps its letters, and a paste during one is refused aloud", async () => {
  const after = async (isOpen: boolean, act: (ana: Writer) => void) => {
    const ana = await writer("Hay| falls.");
    ana.view.compose("ka");
    if (!isOpen) ana.view.endComposition();
    act(ana);
    await null;
    await null;
    if (isOpen) ana.view.endComposition();
    advance(50);
    const result = [ana.show(), ana.session.doc.paragraph("a").type, ...ana.app.ui.toasts.map(({ message }) => message)];
    ana.close();
    return result;
  };
  const paste = ({ view }: Writer) => view.fire("paste", { isTrusted: true, preventDefault() {}, clipboardData: { getData: (type: string) => (type === "text/plain" ? "XY" : "") } });
  const literal = ({ editor }: Writer) => void editor.pasteLiteral("XY"), refused = "The cursor moved before the text could be pasted. Paste again.";
  for (const act of [paste, literal]) {
    assert.deepEqual(await after(false, act), ["HaykaXY| falls.", "action"]);
    assert.deepEqual(await after(true, act), ["Hayka| falls.", "action", refused]);
  }
  for (const isOpen of [false, true]) assert.deepEqual(await after(isOpen, ({ editor }) => editor.setElementType("dialogue")), ["Hayka| falls.", "dialogue"]);
});

test("a cancelled composition leaves the caret where it was in the co-writer's text", async () => {
  const cancelled = async (edits: ((doc: ScreenplayDoc) => void)[], next: (ana: Writer) => void) => {
    const ana = await writer("abc|def\nMilk.");
    ana.view.compose("k");
    ana.view.compose("ka");
    for (const edit of edits) ana.peer(edit);
    ana.view.compose("");
    ana.view.endComposition();
    next(ana);
    const text = ana.show().split("\n")[0];
    ana.close();
    return text;
  };
  const type = ({ view }: Writer) => { advance(50); view.type("Z"); };
  assert.equal(await cancelled([], type), "abcZ|def");
  assert.equal(await cancelled([insert("a", 0, "XX")], type), "XXabcZ|def");
  assert.equal(await cancelled([insert("a", 0, "XX"), insert("a", 0, "YY")], type), "YYXXabcZ|def");
  assert.equal(await cancelled([insert("b", 0, "X")], type), "abcZ|def");
  assert.equal(await cancelled([insert("a", 6, "X")], type), "abcZ|defX");
  // A key pressed before the editor has redrawn.
  assert.equal(await cancelled([insert("a", 0, "XX")], ({ view }) => { view.key("Backspace"); }), "XXab|def");
  // A note is no change of the text; the next edit must not go by the caret of this composition.
  assert.equal(await cancelled([(doc) => doc.meta.set("note", 1)], ({ editor, peer }) => {
    advance(50);
    editor.setSelection({ paragraphId: "a", offset: 5 });
    peer(insert("a", 0, "X"));
  }), "Xabcde|f");
});

test("the place a writer left in the script is found again after edits", async () => {
  const ana = await writer("Hay [falls].");
  const held = ana.editor.hold();
  ana.editor.destroy();
  ana.peer(insert("a", 0, "Dry "));
  const { editor } = await openEditor(ana.session);
  editor.restore(held);
  assert.deepEqual(editor.getSelection(), { anchor: { paragraphId: "a", offset: 8 }, head: { paragraphId: "a", offset: 13 } });
  editor.destroy();
  ana.close();
});

/** Every letter is a different one, so that each can be followed. Selections, keys, Undo and compositions of one writer; edits of others, alone or several in an update. */
test("random edits by co-writers never move a selection or a caret off its words, nor get lost", async () => {
  for (let seed = 1; seed <= 60; seed++) {
    let next = 0x4e00;
    const pick = chance(seed), upTo = (n: number) => Math.floor(pick() * n), letters = (n: number) => Array.from({ length: n }, () => String.fromCharCode(next++)).join("");
    const ana = await writer([1, 6, 1, 4, 0, 1, 7].map((n) => letters(n)).join("\n"), ["sceneHeading", "action", "sceneHeading", "action", "action", "sceneHeading", "action"]);
    const { doc, editor, view, session } = ana, typed = new Set<string>();
    const size = (from: ScreenplayDoc, i: number) => plainText(from.paragraphs()[i]!.runs).length;
    const anywhere = (from = doc) => { const i = upTo(from.paragraphs().length); return { paragraphId: from.paragraphs()[i]!.id, offset: upTo(size(from, i) + 1) }; };
    const ends = () => { const { anchor, head } = editor.getSelection()!; return [doc.bodyIndex(anchor), doc.bodyIndex(head)].sort((a, b) => a - b) as [number, number]; };
    const selected = () => { const [from, to] = ends(); return doc.body.toString().slice(from, to); };
    const before = () => doc.body.toString()[ends()[0] - 1]!;
    /** The letters in the script, each with its Yjs ID: a move makes new ones. */
    const all = () => {
      const found = new Map<string, string>();
      for (let item = doc.body._start; item; item = item.right) if (!item.deleted && item.content instanceof Y.ContentString)
        [...item.content.str].forEach((letter, i) => found.set(letter, `${item!.id.client} ${item!.id.clock + i}`));
      return found;
    };
    const fail = (step: number, what: string) => `seed ${seed}, step ${step}: ${what}`;

    /** One to three edits, half of them right at an end of the selection. Returns what they were and what they typed. */
    const edit = (count: number, moves: boolean) => {
      const what: string[] = [], wrote: string[] = [];
      const near = view.composing ? [] : ends();
      ana.peer((peer) => {
        for (let i = 0; i < count; i++) {
          const at = (near.length && upTo(2) && peer.positionAt(near[upTo(2)]!)) || anywhere(peer), n = peer.indexOf(at.paragraphId), room = size(peer, n) - at.offset;
          const kind = ["type", "type", "split", "delete", "merge", "line", ...(moves ? ["move"] : [])][upTo(moves ? 7 : 6)]!;
          what.push(kind);
          if (kind === "type" || kind === "line") wrote.push(letters(1 + upTo(3)));
          if (kind === "type") peer.insertText(at.paragraphId, at.offset, wrote.at(-1)!);
          else if (kind === "split") peer.splitParagraph(at.paragraphId, at.offset);
          else if (kind === "delete" && room) peer.deleteText(at.paragraphId, at.offset, 1 + upTo(room));
          else if (kind === "merge" && n) peer.mergeWithPrevious(at.paragraphId);
          else if (kind === "line") peer.insertParagraph(n, { type: "action", runs: [{ text: wrote.at(-1)! }] });
          else if (kind === "move") {
            const scenes = peer.scenes(), scene = scenes[upTo(scenes.length)]!, target = scenes[upTo(scenes.length + 1)];
            if (scene && target !== scene) moveScene(peer, scene.sceneId, target?.sceneId ?? null);
          }
        }
      });
      for (const letter of wrote.join("")) typed.add(letter);
      return what;
    };
    /** Runs co-writers' edits, and says whether the selection is still on its words. */
    const check = (step: number, act: () => string[]) => {
      const words = selected(), left = before(), old = all();
      const what = act(), now = doc.body.toString(), kept = [...words].filter((letter) => letter !== "\n" && now.includes(letter));
      const shown = `${what.join()} with ${JSON.stringify(words)} selected gives ${JSON.stringify(selected())}`;
      if (!words) {
        if (left !== "\n" && now.includes(left)) assert.equal(before(), left, fail(step, `the caret stays after its letter, ${what.join()}`));
        assert.equal(selected(), "", fail(step, "a caret stays a caret"));
        return;
      }
      const still = all();
      assert.ok([...selected()].every((letter) => letter === "\n" || words.includes(letter) || old.get(letter) !== still.get(letter)), fail(step, `the selection doesn't grow: ${shown}`));
      if (what.includes("move")) return;
      assert.deepEqual([...selected()].filter((letter) => kept.includes(letter)), kept, fail(step, `the selection keeps its letters: ${shown}`));
      if (what.length > 1 || !kept.length || words[0] === "\n" || words.at(-1) === "\n") return;
      const inside = selected().replaceAll("\n", "");
      assert.deepEqual([inside[0], inside.at(-1)], [kept[0], kept.at(-1)], fail(step, `the selection ends at its letters: ${shown}`));
    };
    /** The writer's own edit may take out only what is selected or beside the caret. */
    const own = (step: number, name: string, taken: string, act: () => void) => {
      const had = doc.body.toString();
      act();
      const now = doc.body.toString();
      for (const letter of typed) if (had.includes(letter) && !now.includes(letter)) assert.ok(taken.includes(letter), fail(step, `${name} takes out a co-writer's letter`));
    };

    for (let step = 0; step < 40; step++) {
      const roll = upTo(12), co = () => edit(upTo(3) ? 1 : 2 + upTo(2), true);
      if (roll < 3) editor.setSelection(anywhere(), upTo(3) ? anywhere() : undefined);
      else if (roll < 7) check(step, co);
      else if (roll === 7) own(step, "typing", selected(), () => view.type(letters(1)));
      else if (roll === 8) own(step, "Backspace", selected() || before(), () => { view.key("Backspace"); });
      else if (roll === 9) {
        // Undo right after co-writers' edits: the caret is where it was before the letter.
        advance(1_000);
        const words = selected(), left = before(), letter = letters(1);
        own(step, "typing", words, () => view.type(letter));
        const what = edit(1, false);
        if (!doc.body.toString().includes(letter)) continue;
        own(step, "Undo", letter, () => { session.undo.undo(); });
        const now = doc.body.toString();
        if (words) assert.equal(selected(), words, fail(step, `Undo selects what was typed over, ${what.join()}`));
        else if (left !== "\n" && now.includes(left)) assert.equal(before(), left, fail(step, `Undo puts the caret back, ${what.join()}`));
        if (upTo(2)) {
          own(step, "Redo", words, () => { session.undo.redo(); });
          assert.equal(before(), letter, fail(step, `Redo puts the caret after the letter, ${what.join()}`));
        }
      } else {
        // An input method's text, confirmed or cancelled, with edits before and after its letters.
        editor.setSelection(anywhere());
        const left = before(), text = roll === 10 ? letters(2) : "";
        view.compose(letters(1));
        for (let i = upTo(3); i > 0; i--) edit(1, false);
        view.compose(text || letters(2));
        if (upTo(2)) edit(1, false);
        view.compose(text);
        view.endComposition();
        advance(50);
        const now = doc.body.toString();
        if (text) assert.equal(now.slice(ends()[0] - 2, ends()[0]), text, fail(step, "the caret is after the text of the input method"));
        else if (left !== "\n" && now.includes(left)) assert.equal(before(), left, fail(step, "a cancelled composition leaves the caret"));
      }
      assert.deepEqual(view.state.doc.textContent, doc.paragraphs().map(({ runs }) => plainText(runs)).join(""), fail(step, "the editor shows the script"));
    }
    ana.close();
  }
});
