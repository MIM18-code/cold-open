import assert from "node:assert/strict";
import { test } from "node:test";
import { attachDocumentTab, performTabAction, TabGroups, type TabWindow } from "../src/main/native-tabs.ts";
function fake() {
  const calls: string[] = [];
  const window: TabWindow = { isDestroyed: () => false, addTabbedWindow: () => { calls.push("attach"); }, selectNextTab: () => { calls.push("next"); }, selectPreviousTab: () => { calls.push("previous"); }, toggleTabBar: () => { calls.push("toggle"); }, mergeAllWindows: () => { calls.push("merge"); }, moveTabToNewWindow: () => { calls.push("detach"); } };
  return { window, calls };
}
test("native tabs attach only on macOS to a living, different parent", () => {
  const a = fake(), b = fake();
  assert.equal(attachDocumentTab("linux", a.window, b.window), false);
  assert.equal(attachDocumentTab("darwin", a.window, a.window), false);
  assert.equal(attachDocumentTab("darwin", undefined, b.window), false);
  assert.equal(attachDocumentTab("darwin", a.window, b.window), true);
  a.window.isDestroyed = () => true;
  assert.equal(attachDocumentTab("darwin", a.window, b.window), false);
  assert.deepEqual(a.calls, ["attach"]);
});
test("tab actions are allowlisted; arbitrary IPC cannot invoke window methods", () => {
  const a = fake();
  for (const action of ["next", "previous", "toggle", "merge", "detach"]) performTabAction("darwin", a.window, action);
  assert.deepEqual(a.calls, ["next", "previous", "toggle", "merge", "detach"]);
  assert.throws(() => performTabAction("darwin", a.window, "close"), /Unknown/);
  performTabAction("linux", a.window, "next"); performTabAction("darwin", null, "next");
  assert.equal(a.calls.length, 5);
});

test("a window leaves room for the tab bar while its group has two tabs, or a lone window was told to show it", () => {
  const told: number[][] = [];
  const groups = new TabGroups((ids) => told.push(ids));
  for (const id of [1, 2, 3]) groups.add(id);
  assert.equal(groups.visible(1), false);
  groups.attach(1, 2);
  assert.deepEqual([groups.visible(1), groups.visible(2), groups.visible(3)], [true, true, false]);
  assert.deepEqual(told.at(-1)!.sort(), [1, 2]);
  const before = told.length;
  groups.toggle(2); // macOS ignores Show / Hide Tab Bar with two tabs open.
  assert.deepEqual([groups.visible(1), groups.visible(2), told.length], [true, true, before]);
  groups.attach(1, 3);
  groups.detach(3);
  assert.deepEqual([groups.visible(1), groups.visible(3)], [true, false]);
  assert.ok(told.at(-1)!.includes(3) && told.at(-1)!.includes(1));
  groups.remove(2); // Closing down to one tab drops the bar.
  assert.equal(groups.visible(1), false);
  groups.toggle(1); // A lone window shows it on request, and AppKit shows it on every lone window after that.
  assert.deepEqual([groups.visible(1), groups.visible(3)], [true, true]);
  groups.add(4);
  assert.equal(groups.visible(4), true);
  groups.attach(1, 4);
  groups.detach(4);
  groups.remove(1);
  assert.equal(groups.visible(4), true);
  groups.toggle(4);
  assert.deepEqual([groups.visible(3), groups.visible(4)], [false, false]);
  groups.merge([3, 4]);
  assert.deepEqual([groups.visible(3), groups.visible(4)], [true, true]);
});
