// The page is served from app://cold-open/, and only that page may call services or use the microphone.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import { APP_PAGE, isAppPage, rendererFile } from "../src/main/renderer-url.ts";

test("only the app's own page counts as the app's page", () => {
  assert.equal(APP_PAGE, "app://cold-open/index.html");
  for (const url of [APP_PAGE, `${APP_PAGE}?open=%2FUsers%2Fw%2FPilot.screenplay`, `${APP_PAGE}#x`]) assert.equal(isAppPage(url), true, url);
  for (const url of ["app://cold-open/", "app://cold-open/assets/index.js", "app://other/index.html", "file:///Users/w/index.html",
    "https://cold-open/index.html", "app://user:pw@cold-open/index.html", "app://cold-open/index.html/..", "not a url"])
    assert.equal(isAppPage(url), false, url);
});

test("app:// requests map to files under the renderer folder and nowhere else", () => {
  const root = "/App/Contents/Resources/app.asar/dist/renderer";
  assert.equal(rendererFile(root, "app://cold-open/index.html"), join(root, "index.html"));
  assert.equal(rendererFile(root, "app://cold-open/assets/index-abc.js?v=1"), join(root, "assets/index-abc.js"));
  assert.equal(rendererFile(root, "app://cold-open/assets/a%20b.woff2"), join(root, "assets/a b.woff2"));
  // Dot segments, plain or encoded, never leave the folder: the URL parser resolves the plain ones inside it, and the
  // encoded ones are checked after decoding.
  for (const url of ["app://cold-open/../../../etc/passwd", "app://cold-open/%2e%2e/%2e%2e/secret", "app://cold-open/assets/..%2F..%2F..%2Fx"]) {
    const file = rendererFile(root, url);
    assert.ok(file === null || file.startsWith(root + "/"), `${url} -> ${file}`);
  }
  assert.equal(rendererFile(root, "app://cold-open/assets/..%2F..%2F..%2Fx"), null);
  for (const url of ["app://other/index.html", "file:///etc/passwd", "app://cold-open/", "app://cold-open/%00x", "app://cold-open/%E0%A4%A"])
    assert.equal(rendererFile(root, url), null, url);
});
