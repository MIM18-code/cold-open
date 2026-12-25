// Backlot follows the live script with its own, older copy of our engine and relay client. Random sessions here, read there.
// Needs a built Backlot checkout, so `npm test` skips it. Run it before a release, and after any change to what is stored
// in the document or sent to the relay:
//   BACKLOT=~/backlot npm run test:backlot -w @screenplay/desktop
import { advance, begin, chance } from "./world.ts";

import assert from "node:assert/strict";
import { after, test } from "node:test";
import * as ours from "@screenplay/engine";
import type { ScreenplayDoc, Script } from "@screenplay/engine";

import { Backlot, engine, root } from "./backlot.ts";
import { MIXES, plan, SCRIPT, Session, STEPS, type MixName } from "./plan.ts";
import { relay, Room } from "./room.ts";

after(() => relay.close());

const words = (doc: ScreenplayDoc) => doc.paragraphs().map(({ runs }) => ours.plainText(runs));
/** All but the script notes, which Backlot doesn't use: its engine can't follow those of a scene that has moved. */
const printed = ({ titlePage, paragraphs }: Script) => ({ titlePage, paragraphs });
/** The lines of a Final Draft file, without the IDs that reading it makes up. */
const imported = (from: typeof engine, fdx: string) => from.parseFdx(fdx).paragraphs.map(({ id: _, ...rest }) => rest);
/** The script's pages and the length of each scene, which Backlot schedules by. */
function measure(from: typeof engine, doc: ScreenplayDoc) {
  const script = doc.toScript(), locks = from.pageLocks(doc);
  const pagination = from.paginate(script, from.scriptPaginationOptions(script, locks ? { locks } : {}));
  return { pages: pagination.pages.map(({ number }) => number), eighths: [...from.sceneEighths(script, pagination)] };
}

for (const mix of Object.keys(MIXES) as MixName[]) test(`Backlot reads what the writers have: ${mix}`, { skip: !root && "BACKLOT is not set" }, () => {
  for (let seed = 0; seed < 25; seed++) {
    begin(seed);
    const room = new Room(SCRIPT, { writers: 2 + (seed % 2), pick: chance(seed) }), session = new Session(room), followers = [new Backlot(room)];
    const settle = () => {
      for (let round = 0; ; round++) {
        assert.ok(round < 400, "Backlot never catches up");
        room.settle();
        if (followers.reduce((moved, { wire }) => moved + wire.carry("up") + wire.carry("down"), 0)) continue;
        if (followers.every(({ caughtUp }) => caughtUp)) return;
        advance(1000);
      }
    };
    try {
      settle();
      for (const [what, who, a, b, c] of plan(seed, MIXES[mix], 100)) {
        const { peers } = room, peer = peers[who % peers.length]!;
        if (what === "restart" || !peer.doc.paragraphs().length) continue;
        STEPS[what as "type"](session, peer, a, b, c);
        if (a % 3 === 0) followers[0]!.wire.carry("down");
      }
      settle();
      const { doc } = room.peers[0]!;
      // Only the words: a rare race costs a line its element there, until Backlot opens the script again.
      assert.deepEqual(words(followers[0]!.doc), words(doc), "linked since the start");
      followers.push(new Backlot(room));
      settle();
      const read = followers[1]!.doc;
      assert.deepEqual(printed(read.toScript()), printed(doc.toScript()), "linked now");
      assert.deepEqual(measure(engine, read), measure(ours, doc), "pages and lengths");
      const fdx = ours.writeFdx(doc.toScript());
      assert.deepEqual(imported(engine, fdx), imported(ours, fdx), "the Final Draft file");
    } catch (error) {
      (error as Error).message = `seed ${seed}: ${(error as Error).message}`;
      throw error;
    } finally {
      for (const follower of followers) follower.leave();
      room.close();
    }
  }
});
