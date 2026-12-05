// Reading Fountain emphasis spread each line's runs as call arguments, which throws RangeError past about 125,000
// of them, so a line of that many emphasized words could not be read.
import assert from "node:assert/strict";
import { test } from "node:test";

import { readInline } from "../src/index.ts";

test("a line of 150,000 italic words reads without overflowing the stack", () => {
  const runs = readInline("*a* ".repeat(150_000) + "\n**b** end");
  assert.equal(runs.filter((run) => run.italic && run.text === "a").length, 150_000);
  assert.equal(runs.map((run) => run.text).join(""), "a ".repeat(150_000) + "\nb end");
  assert.ok(runs.some((run) => run.bold && run.text === "b"));
});
