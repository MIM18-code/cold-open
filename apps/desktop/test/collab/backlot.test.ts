// Backlot follows the live script with its own copy of our engine and relay client. Random sessions here, read there.
// Needs a built Backlot checkout, so `npm test` skips it. Run it before a release, and after any change to what is stored
// in the document or sent to the relay:
//   BACKLOT=~/backlot npm run test:backlot -w @screenplay/desktop
import { advance, begin, chance } from "./world.ts";

import assert from "node:assert/strict";
import { after, test } from "node:test";
import * as ours from "@screenplay/engine";
import type { ScreenplayDoc, Script } from "@screenplay/engine";

import { ProductionScript } from "../../src/renderer/features/collab/production-script.ts";
import { Backlot, engine, root } from "./backlot.ts";
import { MIXES, plan, SCRIPT, Session, STEPS, type MixName } from "./plan.ts";
import { relay, Room } from "./room.ts";

after(() => relay.close());

/** All but the script notes, which Backlot doesn't use. */
const printed = ({ titlePage, paragraphs }: Script) => ({ titlePage, paragraphs });
/** The lines of a Final Draft file, without the IDs that reading it makes up. */
const imported = (from: typeof engine, fdx: string) => from.parseFdx(fdx).paragraphs.map(({ id: _, ...rest }) => rest);
/** The script's pages and the length of each scene, which Backlot schedules by. An omitted scene has no length here, but
 * Backlot 0.8.0 beta 5 still counts it as an eighth, so those stay out until it copies this engine. */
function measure(from: typeof engine, doc: ScreenplayDoc) {
  const script = doc.toScript(), locks = from.pageLocks(doc);
  const omitted = new Set(script.paragraphs.filter(ours.isOmitted).map(({ id, sceneId }) => sceneId ?? id));
  const pagination = from.paginate(script, from.scriptPaginationOptions(script, locks ? { locks } : {}));
  return { pages: pagination.pages.map(({ number }) => number), eighths: [...from.sceneEighths(script, pagination)].filter(([id]) => !omitted.has(id)) };
}

function settle(room: Room, followers: readonly Backlot[]) {
  for (let round = 0; ; round++) {
    assert.ok(round < 400, "Backlot never catches up");
    room.settle();
    if (followers.reduce((moved, { wire }) => moved + wire.carry("up") + wire.carry("down"), 0)) continue;
    if (followers.every(({ caughtUp }) => caughtUp)) return;
    advance(1000);
  }
}

test("Backlot sees one line when both writers restore its break and change it", { skip: !root && "BACKLOT is not set" }, () => {
  begin(346);
  const room = new Room({ titlePage: [], paragraphs: [{ id: "p", type: "action", runs: [{ text: "Hello" }] }] },
    { writers: 2, pick: chance(2) });
  const live = new Backlot(room), a = room.writers[0]!, b = room.writers[1]!;
  try {
    settle(room, [live]);
    a.session.edit(() => a.doc.deleteParagraph("p"));
    b.session.edit(() => b.doc.insertText("p", 5, " world"));
    settle(room, [live]);
    const id = a.doc.paragraphs()[0]!.id;
    b.session.undo.stopCapturing();
    a.session.edit(() => {
      a.doc.setType(id, "dialogue");
      a.doc.insertText(id, 0, "Hello");
    });
    b.session.edit(() => b.doc.insertText(id, 6, "!"));
    for (const step of ["edit", "undo", "redo"] as const) {
      if (step !== "edit") b.session.undo[step]();
      settle(room, [live]);
      const text = step === "undo" ? "Hello world" : "Hello world!";
      assert.deepEqual(live.doc.paragraphs(), [{ id, type: "dialogue", runs: [{ text }] }]);
      assert.deepEqual(live.doc.paragraphs(), a.doc.paragraphs());
    }
  } finally {
    live.leave();
    room.close();
  }
});

for (const mix of Object.keys(MIXES) as MixName[]) test(`Backlot reads what the writers have: ${mix}`, { skip: !root && "BACKLOT is not set" }, () => {
  for (let seed = 0; seed < 25; seed++) {
    begin(seed);
    const room = new Room(SCRIPT, { writers: 2 + (seed % 2), pick: chance(seed) }), session = new Session(room), followers = [new Backlot(room)];
    const production = new ProductionScript();
    const watching = new engine.ScreenplayDoc(undefined, { repair: false });
    production.doc.ydoc.on("update", update => watching.applyUpdate(update));
    const publish = () => {
      const source = room.peers[0]!.doc;
      production.update(source);
      assert.deepEqual(printed(watching.toScript()), printed(source.toScript()), "following the script invite");
    };
    try {
      settle(room, followers);
      publish();
      for (const [what, who, a, b, c] of plan(seed, MIXES[mix], 100)) {
        const { peers } = room, peer = peers[who % peers.length]!;
        if (what === "restart" || !peer.doc.paragraphs().length) continue;
        STEPS[what as "type"](session, peer, a, b, c);
        if (a % 3 === 0) {
          followers[0]!.wire.carry("down");
          publish();
        }
      }
      settle(room, followers);
      const { doc } = room.peers[0]!;
      assert.deepEqual(printed(followers[0]!.doc.toScript()), printed(doc.toScript()), "linked since the start");
      followers.push(new Backlot(room));
      settle(room, followers);
      const read = followers[1]!.doc;
      assert.deepEqual(printed(read.toScript()), printed(doc.toScript()), "linked now");
      assert.deepEqual(measure(engine, read), measure(ours, doc), "pages and lengths");
      publish();
      assert.deepEqual(measure(engine, watching), measure(ours, doc), "live script invite pages and lengths");
      const scriptOnly = engine.ScreenplayDoc.fromUpdate(production.doc.encodeState());
      try {
        assert.deepEqual(printed(scriptOnly.toScript()), printed(doc.toScript()), "Backlot script invite");
        assert.deepEqual(measure(engine, scriptOnly), measure(ours, doc), "script invite pages and lengths");
      } finally { scriptOnly.ydoc.destroy(); }
      const fdx = ours.writeFdx(doc.toScript());
      assert.deepEqual(imported(engine, fdx), imported(ours, fdx), "the Final Draft file");
    } catch (error) {
      (error as Error).message = `seed ${seed}: ${(error as Error).message}`;
      throw error;
    } finally {
      production.doc.ydoc.destroy();
      watching.ydoc.destroy();
      for (const follower of followers) follower.leave();
      room.close();
    }
  }
});
