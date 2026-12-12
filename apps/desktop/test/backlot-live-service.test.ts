// End to end on one Mac (INTEROP.md 8, T-io-8): a real Backlot service on a temporary copy of the shared fixture,
// its run file in a temporary HOME, and Cold Open's production-state reader finding it as the panel does. Cold Open's
// suites have no Backlot checkout, so this runs only with BACKLOT_CHECKOUT naming a built one:
//   BACKLOT_CHECKOUT=<backlot checkout> node --test --test-timeout=120000 apps/desktop/test/backlot-live-service.test.ts
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs, { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import * as client from "../src/main/backlot/client.ts";
import { PRODUCTION_SOURCE_LABELS } from "../src/renderer/features/backlot/plan-text.ts";
import { backlotService, projectGrant, testScript } from "./backlot-service-harness.ts";

const checkout = process.env.BACKLOT_CHECKOUT;
const cli = checkout ? join(checkout, "packages", "service", "dist", "cli.js") : "";
const skip = !checkout ? "BACKLOT_CHECKOUT is not set; skipping the live Backlot service test"
  : !existsSync(cli) ? `BACKLOT_CHECKOUT has no built ${cli}; skipping the live Backlot service test` : false;
const fixture = new URL("./fixtures/backlot-production-state-v1/", import.meta.url);

test("Cold Open's panel reads a real Backlot service on this Mac, and not the project file", { skip }, async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "backlot-live-home-"))), realHome = process.env.HOME;
  const project = join(home, "Film", "project.json");
  await mkdir(join(home, "Film"));
  await copyFile(new URL("project.json", fixture), project);
  // The service and Cold Open both find the run file under HOME, so neither touches the real one.
  const service = spawn(process.execPath, [cli, project, "--stop-on-stdin-close"], { env: { ...process.env, HOME: home }, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  service.stderr.on("data", (chunk) => { stderr += chunk; });
  t.after(async () => {
    service.kill("SIGTERM");
    process.env.HOME = realHome;
    await rm(home, { recursive: true, force: true });
  });
  const started = await new Promise<{ url: string; pid: number }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`The Backlot service did not start: ${stderr}`)), 60_000);
    service.on("exit", (code) => { clearTimeout(timer); reject(new Error(`The Backlot service exited (${code}): ${stderr}`)); });
    createInterface({ input: service.stdout }).once("line", (line) => { clearTimeout(timer); resolve(JSON.parse(line)); });
  });
  assert.match(started.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  process.env.HOME = home;

  const opened: string[] = [];
  const open = fs.promises.open;
  t.mock.method(fs.promises, "open", (path: any, ...rest: any[]) => { opened.push(String(path)); return (open as any)(path, ...rest); });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  const expected = JSON.parse(await readFile(new URL("expected.json", fixture), "utf8"));
  const handlers = await backlotService({ client: { ...client }, settings: projectGrant(project, expected.projectId) });
  const result = JSON.parse(JSON.stringify(await handlers.get("backlot:production-state")!({ sender: { id: 1 } }, testScript)));
  assert.equal(result.source, "service", JSON.stringify(result));
  assert.equal(PRODUCTION_SOURCE_LABELS[result.source as "service"], "From Backlot on this Mac");
  assert.equal(result.revision, expected.revision);
  assert.deepEqual(result.state, { projectId: expected.projectId, scenes: expected.scenes.map((s: any) => ({
    sceneId: s.sceneId, ...(s.headingId !== undefined ? { headingId: s.headingId } : {}), scheduled: s.scheduled, issuedCallSheet: s.issuedCallSheet })) });
  assert.ok(!opened.includes(project), `the project file was read: ${opened.join(", ")}`);
});
