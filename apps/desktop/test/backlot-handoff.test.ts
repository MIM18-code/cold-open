import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdir, realpath } from "node:fs/promises";
import { MAX_BACKLOT_PROJECT_BYTES } from "../src/main/backlot/limits.ts";
import { BacklotClient, connectProject, runFileFor, runningProjects, singleProjectFolder, stageDraft, withPreviewDraft, validateConnection, validateOptions } from "../src/main/backlot/client.ts";
test('Backlot connection and option validation refuse remote endpoints, duplicate matches and bad revisions', () => { assert.throws(() => validateConnection({ url: 'https://example.com', token: 'a'.repeat(32), pid: 22, project: '/x' }, '/x')); assert.match(runFileFor('/home/josh/Film/project.json', '/home/josh'), /Film-[a-f0-9]{64}\.json$/); assert.throws(() => validateOptions({ castMode: 'add', revisionLabel: 'Blue', omitSceneIds: [], sceneDecisions: [{ incomingNumber: '1', action: 'match', sceneId: 'x' }, { incomingNumber: '2', action: 'match', sceneId: 'x' }] }), /only once/); });
test('Backlot preview and apply send the exact same captured source and options with a server plan token', async () => { const calls: any[] = []; const fetcher = (async (url: any, init: any) => { calls.push([url, init]); return new Response(JSON.stringify({ revision: 7, planToken: 'token', plan: { unresolved: [] } }), { status: 201 }); }) as typeof fetch; const c = new BacklotClient({ url: 'http://127.0.0.1:4777', token: 'secret' }, fetcher); const options = validateOptions({ castMode: 'add', revisionLabel: 'Blue', omitSceneIds: [], sceneDecisions: [] }); await c.plan('/chosen/captured.fdx', options); await c.plan('/chosen/captured.fdx', options, 'token'); const preview = JSON.parse(calls[0][1].body), apply = JSON.parse(calls[1][1].body); assert.equal(preview.plan, true); assert.equal(apply.plan, false); assert.equal(apply.planToken, 'token'); assert.equal(preview.fdxPath, apply.fdxPath); assert.equal(apply.mode, 'merge'); assert.equal(calls[0][1].headers.authorization, 'Bearer secret'); assert.equal(calls[0][1].redirect, 'error'); });
test('immutable handoff files are reused and tampering or links are refused', async () => { const dir = await mkdtemp(join(tmpdir(), 'inklot-handoff-')); try {
    const project = join(dir, 'project.json'), xml = '<FinalDraft><Content/></FinalDraft>';
    await writeFile(project, '{}');
    const path = await stageDraft(project, xml);
    assert.equal(await readFile(path, 'utf8'), xml);
    assert.equal(await stageDraft(project, xml), path);
    await writeFile(path, 'changed');
    await assert.rejects(stageDraft(project, xml), /changed/);
    await rm(path);
    await symlink(project, path);
    await assert.rejects(stageDraft(project, xml));
    await assert.rejects(stageDraft(project, '<!DOCTYPE x><FinalDraft/>'));
}
finally {
    await rm(dir, { recursive: true, force: true });
} });

test('structured production changes travel beside FDX in both preview and apply', async () => {
    const bodies: any[] = [];
    const request = (async (_url: any, init: any) => {
        bodies.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ revision: 8, planToken: 'reviewed', plan: { unresolved: [] } }));
    }) as typeof fetch;
    const client = new BacklotClient({ url: 'http://127.0.0.1:4777', token: 'secret' }, request);
    const options = validateOptions({ castMode: 'add', revisionLabel: 'Blue', omitSceneIds: [], sceneDecisions: [] });
    const changes = { version: 1, baselineSentAt: null, scenes: [{ sceneId: 'stable', kinds: ['added'] }] };
    await client.plan('/draft.fdx', options, undefined, changes);
    await client.plan('/draft.fdx', options, 'reviewed', changes);
    assert.deepEqual(bodies[0].productionChanges, changes);
    assert.deepEqual(bodies[1].productionChanges, changes);
    assert.equal(bodies[1].fdxPath, '/draft.fdx');
});

test('Backlot replies up to 16 MB are read and errors that are not JSON are reported', async () => {
    const reply = (body: string, status = 200, type = 'application/json') => (async () => new Response(body, { status, headers: { 'content-type': type } })) as typeof fetch;
    const big = JSON.stringify({ id: 'p', formatVersion: 14, revision: 3, meta: { title: 'Big' }, pad: 'x'.repeat(9000000) });
    const value = await new BacklotClient({ url: 'http://127.0.0.1:4777', token: 'secret' }, reply(big)).call('/project');
    assert.equal(value.meta.title, 'Big');
    const huge = JSON.stringify({ pad: 'x'.repeat(16000001) });
    await assert.rejects(new BacklotClient({ url: 'http://127.0.0.1:4777', token: 'secret' }, reply(huge)).call('/project'), /too large/);
    await assert.rejects(new BacklotClient({ url: 'http://127.0.0.1:4777', token: 'secret' }, reply('<html>Bad gateway</html>', 502, 'text/html')).call('/health'), /refused the request \(502\)/);
    await assert.rejects(new BacklotClient({ url: 'http://127.0.0.1:4777', token: 'secret' }, reply('', 401)).call('/health'), /refused the request \(401\)/);
    await assert.rejects(new BacklotClient({ url: 'http://127.0.0.1:4777', token: 'secret' }, reply(JSON.stringify({ message: 'Project is locked.' }), 409)).call('/health'), /Project is locked\./);
    await assert.rejects(new BacklotClient({ url: 'http://127.0.0.1:4777', token: 'secret' }, reply('not json')).call('/health'), /unreadable response/);
});

/** Answers /health and /project?path= the way Backlot does; a request for the whole project fails the test. */
function backlotReplies(health: () => unknown, doc: any, seen: string[] = []): typeof fetch {
    return (async (input: any) => {
        const url = new URL(String(input));
        seen.push(url.pathname + url.search);
        if (url.pathname === '/health')
            return Response.json(health());
        const path = url.searchParams.get('path');
        assert.ok(url.pathname === '/project' && path && path !== '/', `unexpected request ${url}`);
        const value = path.split('/').filter(Boolean).reduce((at: any, key) => at?.[key], doc);
        return value === undefined ? Response.json({ message: `Nothing at ${path}.` }, { status: 404 }) : Response.json(value);
    }) as typeof fetch;
}

test('the handoff check reads only the fields it needs, so project size does not matter', async () => {
    const seen: string[] = [];
    const doc = { id: 'p', formatVersion: 14, revision: 9, meta: { title: 'Huge' }, pad: 'x'.repeat(20000000) };
    const client = new BacklotClient({ url: 'http://127.0.0.1:4777', token: 'secret', pid: 7 }, backlotReplies(() => ({ project: '/film/project.json', pid: 7 }), doc, seen));
    assert.deepEqual(await client.check('/film/project.json', 'p'), { title: 'Huge', revision: 9, contract: null });
    assert.ok(seen.every(path => path === '/health' || path.startsWith('/project?path=')), seen.join(', '));
    await assert.rejects(client.check('/film/project.json', 'other'), /can’t connect to this version of Backlot/);
});

test('import options need a revision label with text in it', () => {
    for (const revisionLabel of ['', '   '])
        assert.throws(() => validateOptions({ castMode: 'add', revisionLabel, omitSceneIds: [], sceneDecisions: [] }), /Invalid import options/);
    assert.equal(validateOptions({ castMode: 'add', revisionLabel: '  Blue ', omitSceneIds: [], sceneDecisions: [] }).revisionLabel, 'Blue');
});

test('a Backlot counts as open only when its pid is alive and /health reports the run file pid', async (t) => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'backlot-live-'))), home = process.env.HOME;
    try {
        process.env.HOME = dir;
        const project = join(dir, 'Film', 'project.json');
        await mkdir(join(dir, 'Film'));
        await writeFile(project, JSON.stringify({ id: 'p', formatVersion: 14 }));
        const run = runFileFor(project, dir);
        await mkdir(join(dir, '.backlot', 'run'), { recursive: true });
        await writeFile(run, JSON.stringify({ project, url: 'http://127.0.0.1:4777', token: 'a'.repeat(32), pid: 4242 }));
        let healthPid: unknown = 4242;
        t.mock.method(globalThis, 'fetch', backlotReplies(() => ({ project, pid: healthPid }), { id: 'p', formatVersion: 14, revision: 1, meta: { title: 'Owned' } }));
        const kill = t.mock.method(process, 'kill', () => true);
        assert.equal((await connectProject(project)).title, 'Owned');
        for (const pid of [5151, undefined]) {
            healthPid = pid;
            await assert.rejects(connectProject(project), /Open this project in Backlot first/);
        }
        healthPid = 4242;
        // The run file is in this user's home, so EPERM means its pid now belongs to another user's process.
        for (const code of ['EPERM', 'ESRCH']) {
            kill.mock.mockImplementation(() => { throw Object.assign(new Error(code), { code }); });
            await assert.rejects(connectProject(project), /Open this project in Backlot first/);
        }
    }
    finally {
        process.env.HOME = home;
        await rm(dir, { recursive: true, force: true });
    }
});

test('a project the AI can read can also be handed off', async (t) => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'backlot-size-'))), home = process.env.HOME;
    try {
        process.env.HOME = dir;
        const project = join(dir, 'Film', 'project.json');
        await mkdir(join(dir, 'Film'));
        const doc = { id: 'p', formatVersion: 14, revision: 2, meta: { title: 'Long shoot' }, pad: 'x'.repeat(17000000) };
        await writeFile(project, JSON.stringify(doc));
        await mkdir(join(dir, '.backlot', 'run'), { recursive: true });
        await writeFile(runFileFor(project, dir), JSON.stringify({ project, url: 'http://127.0.0.1:4777', token: 'a'.repeat(32), pid: 4242 }));
        t.mock.method(process, 'kill', () => true);
        t.mock.method(globalThis, 'fetch', backlotReplies(() => ({ project, pid: 4242 }), doc));
        assert.equal((await connectProject(project)).title, 'Long shoot');
        assert.equal(MAX_BACKLOT_PROJECT_BYTES, 80 * 1024 * 1024);
    }
    finally {
        process.env.HOME = home;
        await rm(dir, { recursive: true, force: true });
    }
});
test('a Backlot that quit, an empty health reply and a refusal with no body each get a plain message', async () => {
    const down = (async () => { throw new TypeError('fetch failed'); }) as typeof fetch;
    await assert.rejects(new BacklotClient({ url: 'http://127.0.0.1:4777', token: 'secret' }, down).plan('/chosen/captured.fdx', validateOptions({ castMode: 'add', revisionLabel: 'Blue', omitSceneIds: [], sceneDecisions: [] })), /Backlot is not answering\. Open this project in Backlot again\./);
    const nothing = (async () => new Response('null', { status: 200 })) as typeof fetch;
    await assert.rejects(new BacklotClient({ url: 'http://127.0.0.1:4777', token: 'secret' }, nothing).check('/film/project.json', 'id'), /unreadable response/);
    const bare = (async () => new Response(null, { status: 503 })) as typeof fetch;
    await assert.rejects(new BacklotClient({ url: 'http://127.0.0.1:4777', token: 'secret' }, bare).call('/health'), /refused the request \(503\)/);
});

test('a Backlot that disconnects partway through its reply gets a plain message', async () => {
    const cut = (async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"project":')); c.error(new TypeError('terminated')); } }), { status: 200 })) as typeof fetch;
    await assert.rejects(new BacklotClient({ url: 'http://127.0.0.1:4777', token: 'secret' }, cut).call('/health'), /Backlot stopped answering before it finished/);
});

import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { contractOf, NEWER_BACKLOT, productionReviewOf } from "../src/main/backlot/client.ts";
import { readBacklot } from "../src/main/ai/backlot.ts";

const contractFor = (projectId: string, extra: Record<string, unknown> = {}) => ({ api: 2, app: "backlot", appVersion: "0.8.0", formatVersion: 14, projectId,
  accepts: { breakdownImport: { planToken: 1, productionChanges: 1 } }, serves: { productionState: 1, projectPath: 1 }, awareness: { production: 1 }, sharing: "off", ...extra });

/** A temporary home with a project file and its run file; records every file Cold Open opens. */
async function runningProject(t: any, projectBytes: string) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'backlot-contract-'))), home = process.env.HOME;
  process.env.HOME = dir;
  const opened: string[] = [];
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', (path: any, ...rest: any[]) => { opened.push(String(path)); return (open as any)(path, ...rest); });
  syncBuiltinESMExports();
  t.after(async () => { t.mock.restoreAll(); syncBuiltinESMExports(); process.env.HOME = home; await rm(dir, { recursive: true, force: true }); });
  const project = join(dir, 'Film', 'project.json');
  await mkdir(join(dir, 'Film'));
  await writeFile(project, projectBytes);
  await mkdir(join(dir, '.backlot', 'run'), { recursive: true });
  await writeFile(runFileFor(project, dir), JSON.stringify({ project, url: 'http://127.0.0.1:4777', token: 'a'.repeat(32), pid: 4242 }));
  const kill = t.mock.method(process, 'kill', () => true);
  return { project, opened, kill };
}

test('with a contract the handoff connects without reading the project file, pinning its format or fetching the whole project', async (t) => {
  // The file on disk is not even JSON: a Backlot with a contract names its own project.
  const { project, opened } = await runningProject(t, 'not a project file');
  const seen: string[] = [];
  t.mock.method(globalThis, 'fetch', backlotReplies(() => ({ project, pid: 4242, revision: 31, contract: contractFor('p-contract', { formatVersion: 15 }) }),
    { id: 'p-contract', formatVersion: 15, revision: 31, meta: { title: 'Harbor Lights' } }, seen));
  const connected = await connectProject(project);
  assert.equal(connected.id, 'p-contract');
  assert.equal(connected.title, 'Harbor Lights');
  assert.equal(connected.contract?.serves.productionState, 1);
  assert.deepEqual(seen.filter(path => path !== '/health'), ['/project?path=%2Fmeta%2Ftitle']);
  assert.ok(!opened.includes(project), opened.join(', '));
  assert.deepEqual(await connected.client.check(project, 'p-contract'), { title: 'Harbor Lights', revision: 31, contract: connected.contract });
  await assert.rejects(connected.client.check(project, 'another-project'), /can’t connect to this version of Backlot/);
});

test('without a contract the handoff keeps reading the file and pinning format 14', async (t) => {
  const { project } = await runningProject(t, JSON.stringify({ id: 'p', formatVersion: 15 }));
  t.mock.method(globalThis, 'fetch', backlotReplies(() => ({ project, pid: 4242 }), { id: 'p', formatVersion: 15, revision: 1, meta: { title: 'Old' } }));
  await assert.rejects(connectProject(project), /Choose a current Backlot project\.json file/);
  await writeFile(project, JSON.stringify({ id: 'p', formatVersion: 14 }));
  await assert.rejects(connectProject(project), /can’t connect to this version of Backlot/);
});

test('a Backlot with an api Cold Open does not know is refused with the update message', async (t) => {
  const { project } = await runningProject(t, JSON.stringify({ id: 'p', formatVersion: 14 }));
  t.mock.method(globalThis, 'fetch', backlotReplies(() => ({ project, pid: 4242, contract: { api: 3, projectId: 'p' } }), { id: 'p', formatVersion: 14, revision: 1, meta: { title: 'Next' } }));
  await assert.rejects(connectProject(project), new RegExp(NEWER_BACKLOT.replace(/\./g, '\\.')));
  assert.equal(contractOf({ ok: true }), null);
  assert.equal(contractOf({ contract: { api: 1 } }), null);
  assert.throws(() => contractOf({ contract: { api: 2 } }), /unreadable/);
  assert.equal(contractOf({ contract: contractFor('p') })?.projectId, 'p');
});

test("a plan from a newer Backlot carries its own review of the changed scenes", async () => {
  // Recorded from Backlot's plan step for the shared fixture: a change to scene 16, whose split part 16A sits on an issued day.
  const recorded = [{ sceneId: 'cold-open-16', number: '16', heading: 'EXT. LIGHTHOUSE - NIGHT', kinds: ['heading'], scheduled: true, issuedCallSheet: true,
    backlotSceneIds: ['5ce00000-0000-4000-8000-000000000016', '5ce00000-0000-4000-8000-00000000016a'], issuedBacklotSceneIds: ['5ce00000-0000-4000-8000-000000000016'], issuedNumbers: ['16'] }];
  assert.deepEqual(productionReviewOf(recorded), [{ sceneId: 'cold-open-16', number: '16', heading: 'EXT. LIGHTHOUSE - NIGHT', kinds: ['heading'], scheduled: true, issuedCallSheet: true, issuedNumbers: ['16'], backlotSceneIds: recorded[0]!.backlotSceneIds }]);
  const open = { dayNumber: 2, label: "Day 2", firstStripId: "strip2", status: "none" };
  assert.deepEqual(productionReviewOf([{ ...recorded[0], days: [open] }])?.[0]?.days, [open]);
  assert.equal(productionReviewOf([{ ...recorded[0], days: [{ ...open, firstStripId: 3 }] }]), undefined);
  assert.deepEqual(productionReviewOf([]), []);
  assert.equal(productionReviewOf([{ ...recorded[0], scheduled: 'yes' }]), undefined);
  assert.equal(productionReviewOf(undefined), undefined);
});

test("a Backlot that says it reviews the change list but leaves the review out of its plan is refused, so a sent list cannot be ignored again", async () => {
  const changes = { version: 1, baselineSentAt: null, scenes: [{ sceneId: 'stable', kinds: ['added'] }] };
  const options = validateOptions({ castMode: 'add', revisionLabel: 'Blue', omitSceneIds: [], sceneDecisions: [] });
  // A Backlot that keeps the list signs it into the token and reviews it; one that drops it does neither.
  const fake = (keeps: boolean) => backlotWithPlans(keeps);
  const honest = new BacklotClient({ url: 'http://127.0.0.1:4777', token: 'secret' }, fake(true));
  await honest.check('/film/project.json', 'p');
  const plan = await honest.plan('/draft.fdx', options, undefined, changes);
  assert.deepEqual(plan.productionReview, []);
  await honest.plan('/draft.fdx', options, plan.planToken, changes);
  await assert.rejects(honest.plan('/draft.fdx', options, plan.planToken, { ...changes, scenes: [] }), /preview again/);
  const dropping = new BacklotClient({ url: 'http://127.0.0.1:4777', token: 'secret' }, fake(false));
  await dropping.check('/film/project.json', 'p');
  await assert.rejects(dropping.plan('/draft.fdx', options, undefined, changes), /did not check the changed scenes/);
});

/** A Backlot with a contract whose plan token covers the change list only when keeps is true. */
function backlotWithPlans(keeps: boolean): typeof fetch {
  return (async (input: any, init: any) => {
    const url = new URL(String(input));
    if (url.pathname === '/health') return Response.json({ project: '/film/project.json', revision: 5, contract: contractFor('p') });
    if (url.pathname === '/project') return Response.json('Harbor Lights');
    const body = JSON.parse(init.body), signed = 'token:' + JSON.stringify(keeps ? body.productionChanges ?? null : null);
    if (!body.plan && body.planToken !== signed) return Response.json({ message: 'The project, the script or the import choices changed since the preview; preview again with these choices and apply that plan.' }, { status: 400 });
    return Response.json({ revision: 5, planToken: signed, plan: { unresolved: [] }, ...(keeps && body.productionChanges ? { productionReview: [] } : {}) }, { status: 201 });
  }) as typeof fetch;
}

test("the AI summary reads a running Backlot's project through three subtree reads, and the file only when Backlot is closed", async (t) => {
  const doc = { meta: { title: 'Harbor Lights' }, script: { scenes: [{ id: 's1', number: '1', heading: 'EXT. PIER - NIGHT' }], characters: [] }, schedule: { items: [{ kind: 'strip', sceneId: 's1' }] } };
  const { project, opened, kill } = await runningProject(t, JSON.stringify({ ...doc, meta: { title: 'From the file' } }));
  const seen: string[] = [];
  t.mock.method(globalThis, 'fetch', backlotReplies(() => ({ project, pid: 4242, revision: 3, title: 'Harbor Lights', contract: contractFor('p') }), doc, seen));
  const live = await readBacklot(project);
  assert.equal(live.title, 'Harbor Lights');
  assert.match(live.text, /scheduled day 1/);
  assert.deepEqual(seen.filter(path => path !== '/health'), ['/project?path=%2Fmeta', '/project?path=%2Fscript', '/project?path=%2Fschedule%2Fitems']);
  assert.ok(!opened.includes(project));
  kill.mock.mockImplementation(() => { throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }); });
  assert.equal((await readBacklot(project)).title, 'From the file');
});

test("a plan whose production review cannot be shown as Backlot sent it is refused, not shown without it", async () => {
  const options = validateOptions({ castMode: 'add', revisionLabel: 'Blue', omitSceneIds: [], sceneDecisions: [] });
  const changes = { version: 1, baselineSentAt: null, scenes: [{ sceneId: 'stable', kinds: ['added'] }] };
  const row = { sceneId: 'a', number: '12', heading: 'EXT. PIER - NIGHT', kinds: ['heading'], scheduled: true, issuedCallSheet: true, issuedNumbers: ['12'] };
  for (const review of [[{}], [{ ...row, issuedNumbers: [] }], [{ ...row, issuedCallSheet: false }], [{ ...row, scheduled: false }], [{ ...row, issuedNumbers: undefined }]]) {
    const reply = (async (input: any) => new URL(String(input)).pathname === '/health' ? Response.json({ project: '/film/project.json', revision: 5, contract: contractFor('p') })
      : new URL(String(input)).pathname === '/project' ? Response.json('Harbor Lights')
      : Response.json({ revision: 5, planToken: 't', plan: { unresolved: [] }, productionReview: review }, { status: 201 })) as typeof fetch;
    const c = new BacklotClient({ url: 'http://127.0.0.1:4777', token: 'secret' }, reply);
    await c.check('/film/project.json', 'p');
    await assert.rejects(c.plan('/draft.fdx', options, undefined, changes), /schedule review Cold Open cannot read/, JSON.stringify(review));
  }
});

test("a contract api that is not a whole number is unreadable, not newer", () => {
  for (const api of [2.5, 1.5, Number.NaN, Infinity, "2"]) assert.throws(() => contractOf({ contract: { ...contractFor('p'), api } }), /unreadable/, String(api));
  assert.equal(contractOf({ contract: { api: 1 } }), null);
});

test("a stale run record pointing at another service says to open the project, before any contract is read", async (t) => {
  const { project } = await runningProject(t, JSON.stringify({ id: 'p', formatVersion: 15 }));
  t.mock.method(globalThis, 'fetch', backlotReplies(() => ({ project, pid: 9999, contract: { api: 9, projectId: 'p' } }), { id: 'p', formatVersion: 15, revision: 1, meta: { title: 'Other' } }));
  await assert.rejects(connectProject(project), /Open this project in Backlot first/);
});

test("a review row must name one number for each issued scene the plan covers", async () => {
  const options = validateOptions({ castMode: 'add', revisionLabel: 'Blue', omitSceneIds: [], sceneDecisions: [] });
  const changes = { version: 1, baselineSentAt: null, scenes: [{ sceneId: 'stable', kinds: ['added'] }] };
  const row = { sceneId: 'a', number: '16', heading: 'EXT. LIGHTHOUSE - NIGHT', kinds: ['heading'], scheduled: true, issuedCallSheet: true,
    backlotSceneIds: ['b16', 'b16a'], issuedBacklotSceneIds: ['b16', 'b16a'], issuedNumbers: ['16', '16A'] };
  assert.equal(productionReviewOf([row])?.length, 1);
  for (const review of [[{ ...row, issuedNumbers: ['16'] }], [{ ...row, issuedNumbers: ['16', ' '] }], [{ ...row, issuedBacklotSceneIds: undefined }]]) {
    const reply = (async (input: any) => new URL(String(input)).pathname === '/health' ? Response.json({ project: '/film/project.json', revision: 5, contract: contractFor('p') })
      : new URL(String(input)).pathname === '/project' ? Response.json('Harbor Lights')
      : Response.json({ revision: 5, planToken: 't', plan: { unresolved: [] }, productionReview: review }, { status: 201 })) as typeof fetch;
    const c = new BacklotClient({ url: 'http://127.0.0.1:4777', token: 'secret' }, reply);
    await c.check('/film/project.json', 'p');
    await assert.rejects(c.plan('/draft.fdx', options, undefined, changes), /schedule review Cold Open cannot read/, JSON.stringify(review));
  }
});

test("closed Backlot and invalid JSON files produce plain actionable errors", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "backlot-closed-"))), home = process.env.HOME;
  try {
    process.env.HOME = dir;
    await mkdir(join(dir, "Film"));
    const project = join(dir, "Film", "project.json");
    // Valid Backlot project (format 14 and newer format 15) with no run file -> ask to open in Backlot first.
    for (const formatVersion of [14, 15, 16]) {
      await writeFile(project, JSON.stringify({ id: "p", formatVersion }));
      await assert.rejects(connectProject(project), /^Error: Open this project in Backlot first, then try again\.$/);
    }
    // Invalid JSON -> plain JSON error, never a raw SyntaxError.
    await writeFile(project, "{not valid json");
    await assert.rejects(connectProject(project), /^Error: That file is not valid JSON\. Choose a Backlot project\.json file\.$/);
    // Valid JSON that is not a Backlot project -> ask for a Backlot project file.
    for (const content of ["{}", "[]", "null", JSON.stringify({ id: "p", formatVersion: 13 })]) {
      await writeFile(project, content);
      await assert.rejects(connectProject(project), /^Error: Choose a current Backlot project\.json file\.$/);
    }
  }
  finally {
    process.env.HOME = home;
    await rm(dir, { recursive: true, force: true });
  }
});

test("the project picker only suggests a single verified local run record", async (t) => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "backlot-picker-")));
    t.after(() => rm(home, { recursive: true, force: true }));
    const folder = join(home, "Harbor Lights"), project = join(folder, "project.json");
    await mkdir(join(home, ".backlot", "run"), { recursive: true });
    assert.equal(await singleProjectFolder(home), undefined);
    const path = runFileFor(project, home);
    const record = { project, url: "http://127.0.0.1:4777", pid: process.pid, token: "a".repeat(32) };
    await writeFile(path, JSON.stringify({ ...record, project: "/elsewhere/project.json" }));
    assert.equal(await singleProjectFolder(home), undefined);
    await writeFile(path, JSON.stringify(record));
    assert.equal(await singleProjectFolder(home), folder);
    const stale = join(home, "Stale", "project.json");
    await writeFile(runFileFor(stale, home), JSON.stringify({ ...record, project: stale, pid: 999_999_999 }));
    assert.equal(await singleProjectFolder(home), folder);
    const other = join(home, "Second", "project.json");
    await writeFile(runFileFor(other, home), JSON.stringify({ ...record, project: other }));
    assert.equal(await singleProjectFolder(home), undefined);
    const fetchMock = t.mock.method(globalThis, "fetch", (async () => new Response(JSON.stringify("Live Title"), { status: 200 })) as typeof fetch);
    const live = await runningProjects(home);
    assert.equal(live.length, 2);
    assert.ok(live.every(entry => entry.title === "Live Title"));
    // Unresponsive services time out quickly in parallel and fall back to the folder name.
    fetchMock.mock.mockImplementation(((_url: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
        const keepAlive = setTimeout(() => reject(new Error("timeout")), 5000);
        init?.signal?.addEventListener("abort", () => {
            clearTimeout(keepAlive);
            reject(init.signal?.reason ?? new Error("aborted"));
        }, { once: true });
    })) as typeof fetch);
    const start = Date.now();
    const fallback = await runningProjects(home, 40);
    assert.ok(Date.now() - start < 500, "title discovery must bound unresponsive services in parallel");
    assert.deepEqual(fallback.map(entry => entry.title).sort(), ["Harbor Lights", "Second"]);
});

test("preview removes the private draft after success or failure and never stages it in the project", async () => {
    const user = await mkdtemp(join(tmpdir(), "preview-")), xml = "<FinalDraft><Content/></FinalDraft>";
    try {
        for (const fail of [false, true]) {
            const preview = withPreviewDraft(user, xml, async path => {
                assert.equal(await readFile(path, "utf8"), xml);
                if (fail) throw new Error("Backlot disconnected");
                return 17;
            });
            if (fail) await assert.rejects(preview, /disconnected/);
            else assert.equal(await preview, 17);
            assert.deepEqual(await readdir(user), []);
        }
    } finally { await rm(user, { recursive: true, force: true }); }
});
