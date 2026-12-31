// What writers do in a random session, as a list of plain numbers: a session that fails is a list that can be cut down
// until only the steps that matter are left. The numbers are read against the script as it is when the step runs, so
// taking a step out leaves the rest meaningful.
import { advance, begin, chance } from "./world.ts";

import assert from "node:assert/strict";
import {
  addSection, applyTag, changeScriptNote, follow, isOmitted, lockPages, moveParagraphs, moveScene, moveSection, newRevisionSet, numberScenes, omitScene, paginate,
  plainText, removeSceneNumbers, removeSection, removeTag, revisionState, sceneBlocks, sceneNumbersLocked, scriptNotes, setSceneColor, setSceneNumbersLocked,
  setSceneSynopsis, textAt, unlockPages, unomitScene, updateRevisionState, type ElementType, type MoveSpan, type Paragraph, type ScreenplayDoc, type Script,
} from "@screenplay/engine";
import * as Y from "yjs";

import type { DocumentSession } from "../../src/renderer/core/session.ts";
import { changes, decide, setTracking, tracking } from "../../src/renderer/features/track-changes/model.ts";
import { checkAgreement, checkCopy, checkPresence, Room, type Peer } from "./room.ts";

/** A step: what, who (an index into the peers), and three numbers it is free to read as it likes. */
export type Step = [what: string, who: number, a: number, b: number, c: number];

/** How likely each step is. Writers type most of the time. */
export type Mix = Partial<Record<keyof typeof STEPS, number>>;

const TYPES: ElementType[] = ["action", "character", "dialogue", "parenthetical", "transition", "sceneHeading", "general"];
const FIRST_LETTER = 0x4e00;

export class Session {
  readonly room: Room;
  /** Every letter typed is a different one, so each can be followed: who took it out, and whether Undo was involved. */
  readonly letters = new Map<string, Letter>();
  /** Two writers who move the same scene, or restore it, can leave two copies of it (documented in doc.ts). */
  readonly movers = new Set<Peer>();
  readonly restorers = new Set<Peer>();
  /** Every type, scene ID, color and the like that a line was ever given, as "ID key value". */
  readonly given = new Set<string>();
  /** A copy can regain its original ID when another move arrives. Follow the edited break, not every copy of its text. */
  private readonly onCopies: { doc: ScreenplayDoc; at: MoveSpan; field: string }[] = [];
  private next = FIRST_LETTER;

  constructor(room: Room) {
    this.room = room;
    const { doc, text } = room.peers[0]!;
    for (const letter of text) if (isLetter(letter)) this.letters.set(letter, { taken: false, undone: false, copiesTakenBy: new Set() });
    for (const field of fields(doc)) this.given.add(field);
  }

  letter(): string {
    const letter = String.fromCharCode(this.next++);
    this.letters.set(letter, { taken: false, undone: false, copiesTakenBy: new Set() });
    return letter;
  }

  /** One writer's edit, and what it did to the letters. */
  edit(peer: Peer, change: (session: DocumentSession) => void, isUndo = false, givesFields = !isUndo): void {
    const before = peer.text, had = givesFields ? fields(peer.doc) : undefined;
    change(peer.session);
    // Undo and Redo only bring back what was there.
    if (had) for (const field of fields(peer.doc)) if (!had.has(field)) {
      this.given.add(field);
      const id = field.split(" ", 1)[0]!;
      if (/^y\d+-/.test(id)) {
        const at = lineBreak(peer.doc, id);
        if (at) this.onCopies.push({ doc: peer.doc, at, field: field.slice(id.length) });
      }
    }
    const after = peer.text;
    if (after === before) return;
    const there = count(after), was = count(before);
    for (const [letter, copies] of was) {
      if (!there.has(letter)) mark(this.letters.get(letter), isUndo);
      else if (there.get(letter)! < copies) this.letters.get(letter)?.copiesTakenBy.add(peer);
    }
    if (isUndo) for (const letter of there.keys()) if (!was.has(letter)) mark(this.letters.get(letter), true);
  }

  /** What a writer gives a line or some words stays with them: no merge spreads it over other lines. */
  checkFormatting(): void {
    const { doc } = this.room.peers[0]!, known = new Set([...this.given].map((field) => field.split(" ", 1)[0]!));
    // The second copy of a line or scene gets an ID of its own when the rest arrives, and a scene between numbered ones a number.
    const strange = [...fields(doc)].filter((field) => {
      const id = field.split(" ", 1)[0]!;
      if (!known.has(id) || this.given.has(field) || /^y\d+-|^(\S+) sceneId "\1"$| sceneNumber /.test(field)) return false;
      const here = lineBreak(doc, id);
      return !this.onCopies.some((edit) => edit.field === field.slice(id.length) && follow(edit.doc, [edit.at]).some(({ live, to }) =>
        live && here && to[0] === here[0] && to[1] === here[1]));
    });
    assert.deepEqual(strange, [], "a line has a type or field that nobody gave it");
    // Bold and the like cover what others put in between. They must not go on after that, so whoever starts one also ends it.
    const open = new Set<string>();
    for (let item = doc.body._start; item; item = item.right) if (!item.deleted && item.content instanceof Y.ContentFormat) {
      const { key, value } = item.content;
      if (value === null) open.delete(`${key} of ${item.id.client}`); else open.add(`${key} of ${item.id.client}`);
    }
    assert.deepEqual([...open], [], "formatting goes on to the end of the script");
  }
}
interface Letter { taken: boolean; undone: boolean; /** Who took out one of its copies and left another. */ copiesTakenBy: Set<Peer> }
const isLetter = (letter: string) => letter > "\u2fff";
function count(text: string): Map<string, number> {
  const found = new Map<string, number>();
  for (const letter of text) found.set(letter, (found.get(letter) ?? 0) + 1);
  return found;
}
function lineBreak(doc: ScreenplayDoc, id: string): MoveSpan | undefined {
  const { start } = doc.range(id);
  return start > doc.lead() ? textAt(doc, start - 1, 1)[0] : undefined;
}
function fields(doc: ScreenplayDoc): Set<string> {
  // While part of the script is missing, a line can read as something else than what was written.
  const written = doc.isWaiting ? (doc.body.toDelta() as { insert: string; attributes?: { id: string } }[]).flatMap(({ insert, attributes }) => insert.includes("\n") && attributes || []) : [];
  return new Set([...doc.paragraphs(), ...written].flatMap(({ id, ...rest }) => Object.entries(rest).flatMap(([key, value]) => key === "runs" ? [] : `${id} ${key} ${JSON.stringify(value)}`)));
}
const mark = (letter: Letter | undefined, isUndo: boolean) => {
  if (!letter) return;
  letter.taken = true;
  letter.undone ||= isUndo;
};

type Run = (session: Session, peer: Peer, a: number, b: number, c: number) => void;
const at = <T>(list: readonly T[], n: number): T | undefined => list[n % list.length];
const line = ({ doc }: Peer, n: number): Paragraph | undefined => at(doc.paragraphs(), n);
const size = (p: Paragraph): number => plainText(p.runs).length;
const scenes = ({ doc }: Peer) => sceneBlocks(doc.paragraphs());

export const STEPS = {
  // The network.
  up: (_, { wire }, a) => void wire.carry("up", 1 + (a % 4)),
  down: (_, { wire }, a) => void wire.carry("down", 1 + (a % 4)),
  wait: (_s, _p, a) => advance([20, 300, 700, 5_000, 20_000, 45_000][a % 6]!),
  cut: (_, { wire }, a, b, c) => wire.cut({ sent: a % 4, writerHears: [0, 50, 4_000][b % 3]!, relayHears: [0, 2_000, 50_000][c % 3]! }),
  restore: (_, { wire }) => wire.restore(),
  restart: ({ room }) => room.restartRelay(),
  /** A sync folder brings someone's change, sooner or later than the relay, and in any order. */
  folder: ({ room }, peer, a, b) => {
    const recent = room.written.slice(-1 - (b % 40)), { by, update } = recent[a % recent.length] ?? {};
    if (update && by !== peer) peer.doc.applyUpdate(update, "folder");
  },
  join: ({ room }, _p, a) => { if (room.peers.length < 7) room.join(a % 4 === 0); },

  // Writing.
  type: (s, peer, a, b, c) => {
    const p = line(peer, a);
    if (!p) return;
    const offset = b % (size(p) + 1);
    // A key press at a time, as the editor does it.
    for (let i = 0; i <= c % 4; i++) s.edit(peer, (session) => session.edit(() => session.doc.insertText(p.id, offset + i, s.letter())));
  },
  enter: (s, peer, a, b, c) => {
    const p = line(peer, a);
    if (p) s.edit(peer, (session) => session.edit(() => session.doc.splitParagraph(p.id, b % (size(p) + 1), c % 3 ? undefined : at(TYPES, c >> 2))));
  },
  backspace: (s, peer, a, b) => {
    const p = line(peer, a);
    if (!p) return;
    const offset = b % (size(p) + 1);
    s.edit(peer, (session) => session.edit(() => { if (offset) session.doc.deleteText(p.id, offset - 1, 1); else session.doc.mergeWithPrevious(p.id); }));
  },
  cutText: (s, peer, a, b, c) => {
    const list = peer.doc.paragraphs(), first = a % list.length, last = Math.min(list.length - 1, first + (c % 4));
    if (!list.length) return;
    const from = { paragraphId: list[first]!.id, offset: b % (size(list[first]!) + 1) };
    const to = { paragraphId: list[last]!.id, offset: first === last ? size(list[last]!) : (b >> 4) % (size(list[last]!) + 1) };
    s.edit(peer, (session) => session.edit(() => session.doc.deleteRange(from, to)));
  },
  paste: (s, peer, a, b, c) => {
    const p = line(peer, a);
    if (!p) return;
    const pasted = Array.from({ length: 1 + (c % 3) }, (_, i): Paragraph => ({ id: `paste${i}`, type: at(TYPES, (c >> 2) + i)!, runs: [{ text: s.letter() + s.letter() }] }));
    s.edit(peer, (session) => session.edit(() => session.doc.insertParagraphsAt({ paragraphId: p.id, offset: b % (size(p) + 1) }, pasted)));
  },
  replace: (s, peer, a, b) => {
    const p = line(peer, a);
    if (p) s.edit(peer, (session) => session.edit(() => session.doc.rewriteText(p.id, s.letter() + s.letter(), b % (size(p) + 1), size(p))));
  },
  element: (s, peer, a, b) => {
    const p = line(peer, a), type = at(TYPES, b)!;
    if (!p) return;
    // It can look like that already, while the type a co-writer gave it is on its way.
    s.given.add(`${p.id} type "${type}"`);
    s.edit(peer, (session) => session.edit(() => session.doc.setType(p.id, type)));
  },
  bold: (s, peer, a, b, c) => {
    const p = line(peer, a);
    if (p && size(p)) s.edit(peer, (session) => session.edit(() => session.doc.format(p.id, b % size(p), 1 + (c % 3), { bold: c % 2 === 0 })));
  },
  pause: (_, { session }) => session.undo.stopCapturing(),
  undo: (s, peer) => { s.restorers.add(peer); s.edit(peer, ({ undo }) => undo.undo(), true); },
  redo: (s, peer) => { s.restorers.add(peer); s.edit(peer, ({ undo }) => undo.redo(), true); },

  // Structure.
  scene: (s, peer, a, b) => {
    const list = peer.doc.paragraphs(), index = b % (list.length + 1);
    s.edit(peer, (session) => session.edit(() => {
      session.doc.insertParagraph(index, { type: "sceneHeading", runs: [{ text: `INT. ${s.letter()}` }] });
      if (a % 2) session.doc.insertParagraph(index + 1, { type: "action", runs: [{ text: s.letter() }] });
    }));
  },
  moveScene: (s, peer, a, b) => {
    const blocks = scenes(peer), scene = at(blocks, a), before = at([...blocks.map(({ sceneId }) => sceneId), null], b);
    if (!scene || before === undefined || before === scene.sceneId) return;
    s.movers.add(peer);
    peer.session.undo.stopCapturing();
    s.edit(peer, (session) => session.edit(() => void moveScene(session.doc, scene.sceneId, before)));
    peer.session.undo.stopCapturing();
  },
  moveSection: (s, peer, a, b) => {
    const sections = peer.doc.paragraphs().filter((p) => p.type === "section"), section = at(sections, a), before = at([...sections.map(({ id }) => id), null], b);
    if (!section || before === undefined || before === section.id) return;
    s.movers.add(peer);
    peer.session.undo.stopCapturing();
    s.edit(peer, (session) => session.edit(() => void moveSection(session.doc, section.id, before)));
    peer.session.undo.stopCapturing();
  },
  moveLines: (s, peer, a, b, c) => {
    const list = peer.doc.paragraphs(), first = a % list.length, last = Math.min(list.length - 1, first + (b % 2)), before = c % (list.length + 1);
    if (!list.length || (before >= first && before <= last + 1)) return;
    s.movers.add(peer);
    s.edit(peer, (session) => session.edit(() => void moveParagraphs(session.doc, list[first]!.id, list[last]!.id, list[before]?.id ?? null)));
  },
  section: (s, peer, a) => {
    const before = at([...scenes(peer).map(({ sceneId }) => sceneId), null], a);
    s.edit(peer, (session) => session.edit(() => void addSection(session.doc, { title: s.letter(), depth: 1 + (a % 2), beforeId: before ?? null })));
  },
  unsection: (s, peer, a) => {
    const section = at(peer.doc.paragraphs().filter((p) => p.type === "section"), a);
    if (section) s.edit(peer, (session) => session.edit(() => removeSection(session.doc, section.id)));
  },
  synopsis: (s, peer, a, b) => {
    const scene = at(scenes(peer), a);
    if (scene) s.edit(peer, (session) => session.edit(() => setSceneSynopsis(session.doc, scene.sceneId, b % 4 ? s.letter() : "")));
  },
  color: (s, peer, a, b) => {
    const scene = at(scenes(peer), a);
    if (scene) s.edit(peer, (session) => session.edit(() => setSceneColor(session.doc, scene.sceneId, b % 3 ? "#336699" : null)));
  },
  titlePage: (s, peer, a) => s.edit(peer, (session) => session.edit(() => void session.doc.meta.set("titlePage", [{ key: "Title", values: [`Draft ${a % 100}`] }]))),

  // Production.
  number: (s, peer) => s.edit(peer, (session) => session.edit(() => void numberScenes(session.doc))),
  unnumber: (s, peer) => { if (!sceneNumbersLocked(peer.doc)) s.edit(peer, (session) => session.edit(() => void removeSceneNumbers(session.doc))); },
  lock: (s, peer, a) => s.edit(peer, (session) => session.edit(() => setSceneNumbersLocked(session.doc, a % 4 !== 0))),
  lockPages: (s, peer, a) => s.edit(peer, (session) => session.edit(() => { if (a % 4) lockPages(session.doc, paginate(session.doc.toScript())); else unlockPages(session.doc); })),
  revise: (s, peer, a) => s.edit(peer, (session) => session.edit(() => void updateRevisionState(session.doc, (state) => {
    if (a % 3 === 0) return { tracking: !state.tracking };
    const set = newRevisionSet(state);
    return { sets: [...state.sets, set], currentSetId: set.id, tracking: true };
  }))),
  omit: (s, peer, a) => {
    const scene = at(scenes(peer), a);
    if (!scene || isOmitted(peer.doc.paragraph(scene.headingId))) return;
    s.movers.add(peer);
    s.edit(peer, (session) => session.edit(() => omitScene(session.doc, scene.sceneId)), true, true);
  },
  unomit: (s, peer, a) => {
    const heading = at(peer.doc.paragraphs().filter(isOmitted), a);
    if (!heading) return;
    s.movers.add(peer);
    s.edit(peer, (session) => session.edit(() => void unomitScene(session.doc, heading.id)), true, true);
  },

  // Review.
  track: (_, { session }, a) => { if (tracking(session.doc) !== (a % 4 !== 0)) setTracking(session, a % 4 !== 0); },
  decide: (s, peer, a, b) => {
    const change = at(changes(peer.doc), a);
    if (!change) return;
    s.movers.add(peer);
    try { s.edit(peer, (session) => decide(session, [change], b % 2 ? "accept" : "reject"), true, true); }
    // The app shows this and changes nothing.
    catch (error) { if (!/overlapping edits/.test((error as Error).message)) throw error; }
  },
  tag: (s, peer, a, b) => {
    const p = line(peer, a);
    if (!p || !size(p) || ["section", "synopsis", "note"].includes(p.type)) return;
    const from = { paragraphId: p.id, offset: 0 }, to = { paragraphId: p.id, offset: size(p) };
    s.edit(peer, (session) => session.edit(() => { if (b % 4) applyTag(session.doc, from, to, "Props", `Prop ${b % 5}`, true); else removeTag(session.doc, from, to); }));
  },
  note: (s, peer, a, b) => {
    const p = line(peer, a), notes = scriptNotes(peer.doc);
    if (b % 4 === 0 && notes.length) return s.edit(peer, (session) => session.edit(() => changeScriptNote(session.doc, at(notes, a)!.key, null)));
    if (!p || !size(p) || ["section", "synopsis", "note"].includes(p.type)) return;
    s.edit(peer, (session) => session.edit(() => changeScriptNote(session.doc, null, { text: "Check this.", author: peer.name, color: "" },
      { from: { paragraphId: p.id, offset: b % size(p) }, to: { paragraphId: p.id, offset: size(p) } })));
  },
} satisfies Record<string, Run>;

export type StepName = keyof typeof STEPS;

const NETWORK: Mix = { up: 16, down: 16, wait: 5, cut: 2, restore: 4, restart: 0.3, join: 0.4 };
const WRITING: Mix = { type: 14, enter: 4, backspace: 4, cutText: 2, paste: 1, replace: 1, element: 2, bold: 1, pause: 4, undo: 4, redo: 2 };
/** What a session is about. Every mix writes over a network that comes and goes. */
export const MIXES = {
  writing: { ...NETWORK, ...WRITING },
  structure: { ...NETWORK, ...WRITING, scene: 2, moveScene: 5, moveSection: 1.5, moveLines: 1, section: 1, unsection: 0.5, synopsis: 1, color: 0.5, titlePage: 0.5 },
  production: { ...NETWORK, ...WRITING, scene: 3, number: 1, unnumber: 0.3, lock: 2, lockPages: 1, revise: 1, omit: 1.5, unomit: 1, moveScene: 1.5, tag: 1, note: 1 },
  review: { ...NETWORK, ...WRITING, track: 1.5, decide: 4, moveScene: 2, scene: 1 },
  folder: { ...NETWORK, ...WRITING, folder: 16, scene: 2, moveScene: 2, moveLines: 0.5, titlePage: 1, number: 0.5, lock: 0.5, revise: 0.5, track: 0.5, decide: 0.5, note: 1.5 },
} satisfies Record<string, Mix>;
export type MixName = keyof typeof MIXES;

/** A random plan. */
export function plan(seed: number, mix: Mix, length: number): Step[] {
  const next = chance(seed), entries = Object.entries(mix), total = entries.reduce((sum, [, weight]) => sum + weight, 0);
  const number = () => Math.floor(next() * 0x10000);
  return Array.from({ length }, (): Step => {
    let left = next() * total;
    const what = entries.find(([, weight]) => (left -= weight) < 0)?.[0] ?? entries[0]![0];
    return [what, number(), number(), number(), number()];
  });
}

export const SCRIPT: Script = { titlePage: [], paragraphs: ([
  ["one", "section", "One"], ["h1", "sceneHeading", "INT. BARN - DAY"], ["a1", "action", "Hay falls."], ["c1", "character", "MARA"], ["d1", "dialogue", "Not again."],
  ["h2", "sceneHeading", "EXT. DAIRY - DAY"], ["a2", "action", "Milk drips."], ["two", "section", "Two"], ["h3", "sceneHeading", "INT. SILO - NIGHT"], ["a3", "action", "Dust settles."],
  ["h4", "sceneHeading", "EXT. YARD - DAY"], ["a4", "action", "Hens scatter."],
] as [string, ElementType, string][]).map(([id, type, text], i) =>
  ({ id, type, runs: [{ text: text + String.fromCharCode(0xac00 + i) }], ...(type === "sceneHeading" ? { sceneId: id } : {}), ...(type === "section" ? { depth: 1 } : {}) })) };

/** Play a plan from the start, checking every copy as it goes and everyone's agreement at the end. */
export function play(seed: number, steps: readonly Step[]): void {
  begin(seed);
  const pick = chance(seed ^ 0x2545f491);
  const room = new Room(SCRIPT, { writers: 2 + (seed % 3), readers: seed % 2, pick }), session = new Session(room);
  try {
    steps.forEach(([what, who, a, b, c], index) => {
      const run = STEPS[what as StepName] as Run, isNetwork = what in NETWORK, peers = isNetwork ? room.peers : room.writers, peer = peers[who % peers.length]!;
      try {
        // Someone still waiting for the script has no editor to write in yet.
        if (!isNetwork && !peer.doc.paragraphs().length) return;
        run(session, peer, a, b, c);
        // A few milliseconds between one thing and the next.
        advance(isNetwork ? 0 : 5);
        checkCopy(peer);
      } catch (error) {
        (error as Error).message = `step ${index}, ${what} by ${peer.name}: ${(error as Error).message}`;
        throw error;
      }
    });
    room.settle();
    checkPresence(room);
    checkLetters(session);
    session.checkFormatting();
    checkAgreement(room, session.movers.size < 2);
  } finally { room.close(); }
}

/**
 * Nobody's typing is lost: a letter is gone only if someone took it out, or two writers each took out one of its copies.
 * It is there once, unless two writers moved it.
 */
function checkLetters({ letters, movers, restorers, room }: Session): void {
  const copies = count(room.peers[0]!.text), isOneCopy = new Set([...movers, ...restorers]).size < 2;
  for (const [letter, { taken, undone, copiesTakenBy }] of letters) {
    const found = copies.get(letter) ?? 0;
    if (!taken && copiesTakenBy.size < 2) assert.ok(found >= 1, `${letter} was typed, nobody deleted it, and it is gone`);
    else if (!undone && !movers.size && !restorers.size) assert.equal(found, 0, `${letter} was deleted and is back`);
    if (isOneCopy) assert.ok(found <= 1, `${letter} was typed once and is there ${found} times`);
  }
}

/** The error a plan ends in, or undefined. */
export function failure(seed: number, steps: readonly Step[]): Error | undefined {
  try { play(seed, steps); return undefined; } catch (error) { return error as Error; }
}

/** What went wrong, without the names, letters and numbers of one run. */
export const kind = (error: Error) => error.message.split("\n")[0]!.replace(/^step \d+, /, "").replace(/[\u3000-\ud7ff]/g, "x").replace(/\d+/g, "0").replace(/\b(Ana|Ben|Cleo|Dev|Eli|Fay|Gus|Hana|Reader 0)\b/g, "someone");

/** Take steps out for as long as the plan still fails in the same way. */
export function shrink(seed: number, steps: readonly Step[], tries = 600): Step[] {
  const first = failure(seed, steps);
  if (!first) return [...steps];
  const wanted = kind(first);
  let left = [...steps];
  for (let chunk = Math.ceil(left.length / 2); chunk >= 1 && tries > 0;) {
    let isShorter = false;
    for (let from = 0; from < left.length && tries-- > 0;) {
      const shorter = [...left.slice(0, from), ...left.slice(from + chunk)], error = failure(seed, shorter);
      if (error && kind(error) === wanted) (left = shorter), (isShorter = true);
      else from += chunk;
    }
    if (!isShorter || chunk > left.length) chunk = Math.floor(chunk / 2);
  }
  return left;
}
