import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const guide = fileURLToPath(new URL("../../../docs/guide/", import.meta.url));
const slug = (heading: string) => heading.trim().toLowerCase().replace(/[^\w\s-]/g, "").replace(/\s/g, "-");
const headings = (path: string) => readFileSync(path, "utf8").split("\n").filter(line => /^#{1,6} /.test(line)).map(line => line.replace(/^#+ /, "").trim());

test("guide links point at pages, anchors and named sections that exist", () => {
  // The archive includes guide samples, but readers get the guide itself through the README links.
  const snapshot = new URL("../../../SOURCE_MANIFEST.json", import.meta.url);
  if (!existsSync(join(guide, "index.md")) && existsSync(snapshot)) {
    const readme = readFileSync(new URL("./README.md", snapshot), "utf8");
    for (const target of ["guides/cold-open/index.html", "downloads/ColdOpen-user-guide.zip"]) {
      assert.ok(readme.includes(`](https://mindinmotionsoftware.com/${target})`), `Missing guide link to ${target}`);
    }
    return;
  }
  assert.ok(existsSync(join(guide, "index.md")), "Missing guide index");
  const problems: string[] = [];
  for (const name of readdirSync(guide).filter(file => file.endsWith(".md"))) {
    const page = join(guide, name);
    readFileSync(page, "utf8").split("\n").forEach((line, index) => {
      const where = `${name}:${index + 1}`;
      for (const [, target] of line.matchAll(/\]\(([^)\s]+)\)/g)) {
        if (/^[a-z]+:/i.test(target!)) continue;
        const [file, anchor] = target!.split("#");
        const path = file ? join(dirname(page), file) : page;
        if (!existsSync(path)) { problems.push(`${where} links to missing ${file}`); continue; }
        if (anchor && path.endsWith(".md") && !headings(path).map(slug).includes(anchor)) problems.push(`${where} links to missing #${anchor}`);
      }
      for (const [, section, file] of line.matchAll(/see "([^"]+)" in (?:the )?\[[^\]]*\]\(([^)#\s]+\.md)\)/g)) {
        const path = join(dirname(page), file!);
        if (existsSync(path) && !headings(path).includes(section!)) problems.push(`${where} names section "${section}" missing from ${file}`);
      }
    });
  }
  assert.deepEqual(problems, []);
});
