// The Safari page against the real phone HTTP service and durable inbox, exercised by a mobile-sized browser.
// On home Wi-Fi that page is the writer's opt-in, unencrypted link, which is what this starts over loopback.
// The iPhone app's sealed link and the HTTPS listener have separate unit coverage.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { PhoneServer } from '../src/main/phone/server.ts';
import { PhoneInboxStore } from '../src/main/phone/inbox.ts';

const root = await mkdtemp(join(tmpdir(), 'coldopen-phone-browser-'));
const output = resolve(process.env.SCREENPLAY_ACCEPTANCE_OUTPUT ?? 'apps/desktop/test-results/phone-browser');
await mkdir(output, { recursive: true });
const key = 'browser-acceptance-project';
const store = new PhoneInboxStore(join(root, 'inbox'));
const snapshot = { title: 'Phone acceptance fixture', revision: 'fixture:1', cues: [
  { id: 'cue-1', paragraphId: 'p1', speaker: 'MARA', heading: 'INT. KITCHEN - NIGHT', text: 'You said the door was locked.' },
  { id: 'cue-2', paragraphId: 'p2', speaker: 'ELI', heading: 'INT. KITCHEN - NIGHT', text: 'I said I locked it.' },
] };
let failNext = true, held = null;
const writes = [], commands = [];
const server = new PhoneServer(snapshot, command => commands.push(command), async item => {
  writes.push(item.id);
  if (held) { const wait = held; held = null; wait.arrived(); await wait.release; throw new Error('Simulated full disk'); }
  if (failNext) { failNext = false; throw new Error('Simulated full disk'); }
  await store.append(key, item);
});
const link = await server.start('127.0.0.1', undefined, undefined, undefined, undefined, true);
const browser = await chromium.launch({ headless: true,
  ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}),
  args: ['--no-sandbox'] });
const checks = [], errors = [];
const check = name => { checks.push(name); console.log(`PASS ${name}`); };
let success = false;
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  page.on('pageerror', error => errors.push(error.message));
  const loadPage = async () => {
    // Reopening the same link can otherwise change only the fragment and leave the old page alive.
    await page.goto('about:blank');
    return page.goto(link.url);
  };
  await loadPage();
  await expect(page.getByRole('heading', { name: snapshot.title, exact: true })).toBeVisible();
  assert.equal(new URL(page.url()).hash, '');
  assert.equal(await page.evaluate(() => JSON.stringify({ ...localStorage }).includes('Bearer')), false);
  assert.equal(await page.evaluate(async () => (await fetch('/api/snapshot')).status), 401);
  check('pairing secret leaves the URL and is not persisted; unauthenticated reading is refused');
  const send = page.getByRole('button', { name: 'Send to Review inbox', exact: true });
  const text = page.getByRole('textbox', { name: 'Note or dictated text' });
  const note = 'Preserve <script>literal text</script> and café. No automatic screenplay edits.';
  await text.fill(note);
  await send.click();
  await expect(page.getByRole('alert')).toContainText('could not be saved');
  await expect(text).toHaveValue(note);
  assert.equal((await store.list(key)).length, 0);
  await page.screenshot({ path: join(output, 'phone-unsent-retry.png'), fullPage: true });
  await send.click();
  await expect(text).toHaveValue('');
  await expect(page.getByRole('alert')).toBeEmpty();
  await expect(page.locator('#connection')).toContainText('Saved on the Mac. The script text is unchanged.');
  const rows = await store.list(key);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, note);
  assert.equal(writes[0], writes[1]);
  check('disk failures retain unsent text; a retry persists exactly once under the original receipt');

  const passage = page.getByRole('combobox', { name: 'Reading passage' });
  await passage.selectOption('1');
  await text.fill('Keep this pending note through a reading update.');
  server.publish({ ...snapshot, revision: 'fixture:2' });
  await send.click();
  await expect(text).toHaveValue('');
  await expect(page.getByRole('alert')).toBeEmpty();
  await expect(passage).toHaveValue('1');
  const updated = await store.list(key);
  assert.equal(updated.length, 2); assert.equal(updated[1].paragraphId, 'p2'); assert.equal(updated[1].revision, 'fixture:2');
  check('an edit elsewhere on the Mac neither refuses a note nor moves the reader off their passage');

  await text.fill('This passage is about to change.');
  const changed = { ...snapshot, revision: 'fixture:3', cues: [snapshot.cues[0], { ...snapshot.cues[1], text: 'I never had a key.' }] };
  server.publish(changed);
  await send.click();
  await expect(page.getByRole('alert')).toContainText('attach it to a current passage');
  await expect(text).toHaveValue('This passage is about to change.');
  await expect(passage).toHaveValue('1');
  await expect(page.locator('#line')).toHaveText('I never had a key.');
  assert.equal((await store.list(key)).length, 2);
  await page.getByRole('button', { name: 'Attach unsent text to current passage', exact: true }).click();
  await expect(page.getByRole('alert')).toBeEmpty();
  await expect(page.locator('#draft-status')).toContainText('attached to the current passage');
  await send.click();
  await expect(text).toHaveValue('');
  await expect(page.locator('#draft-status')).not.toContainText('attached to the current passage');
  const retargeted = await store.list(key);
  assert.equal(retargeted.length, 3); assert.equal(retargeted[2].revision, 'fixture:3'); assert.equal(retargeted[2].sourceText, 'I never had a key.');
  check('a note on a passage whose words changed waits for the reader to attach it again');

  // A Reload that lands while a send is in flight must not let the resend pass for words the reader never saw.
  await passage.selectOption('1');
  await text.fill('Written against the earlier words.');
  let arrived, release;
  held = { arrived: null, release: new Promise(resolve => { release = resolve; }) };
  const reached = new Promise(resolve => { arrived = resolve; }); held.arrived = arrived;
  await send.click();
  await Promise.race([reached, new Promise((_, reject) => setTimeout(() => reject(new Error('The send never reached the Mac.')), 10000).unref())]);
  server.publish({ ...changed, revision: 'fixture:3b', cues: [changed.cues[0], { ...changed.cues[1], text: 'I lost the key.' }] });
  await page.getByRole('button', { name: 'Reload shared reading', exact: true }).click();
  await expect(page.locator('#connection')).toContainText('fixture:3b');
  release();
  await expect(page.getByRole('alert')).toContainText('attach it to a current passage');
  await expect(text).toHaveValue('Written against the earlier words.');
  assert.equal((await store.list(key)).length, 3);
  await page.getByRole('button', { name: 'Clear unsent text', exact: true }).click();
  await expect(page.getByRole('alert')).toBeEmpty();
  await expect(text).toHaveValue('');
  check('a reload during a send does not let the note land on words the reader never saw');

  server.publish({ ...changed, revision: 'fixture:4' });

  await page.getByText('Control the Mac’s active table read', { exact: true }).click();
  await page.locator('[data-command="pause"]').click();
  await expect.poll(() => commands).toEqual(['pause']);
  check('remote transport emits the bounded command without changing script text');
  await text.fill('An unsent draft survives reopening its pairing link.');
  await loadPage();
  await expect(page.locator('#connection')).toContainText('fixture:4');
  await expect(text).toHaveValue('An unsent draft survives reopening its pairing link.');
  await expect(page.getByRole('alert')).toBeEmpty();
  const local = await page.evaluate(() => JSON.stringify({ ...localStorage }));
  assert(!local.includes(new URL(link.url).hash.slice(1)));
  check('browser reload retains unsent words but not the pairing secret');
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'Phone page must not scroll horizontally');
  await page.screenshot({ path: join(output, 'phone-mobile-reading.png'), fullPage: true });
  const ax = await (await page.context().newCDPSession(page)).send('Accessibility.getFullAXTree');
  const named = ax.nodes.filter(node => !node.ignored && ['button', 'combobox', 'textbox'].includes(node.role?.value));
  assert(named.length >= 12);
  assert(named.every(node => String(node.name?.value ?? '').trim()), 'Phone controls need accessible names');
  check('mobile layout fits 390px and exposed actionable controls have accessible names');
  // The saved draft referenced the previous revision. Bind it to this one so the next send
  // exercises a stopped server instead of failing the local passage check.
  await page.getByRole('button', { name: 'Attach unsent text to current passage', exact: true }).click();
  await server.stop();
  await send.click();
  await expect(page.getByRole('alert')).not.toBeEmpty();
  await expect(page.getByRole('alert')).not.toContainText('attach it to a current passage');
  await expect(text).toHaveValue('An unsent draft survives reopening its pairing link.');
  assert.deepEqual(errors, []);
  check('revoked session cannot clear unsent text or silently send it elsewhere');
  success = true;
} finally {
  await browser.close(); await server.stop(); await store.flush();
  await writeFile(join(output, 'result.json'), JSON.stringify({ success, checks, pageErrors: errors,
    scope: 'Real loopback HTTP server and durable inbox in mobile-sized Chromium; not an iPhone/Safari or VoiceOver test.' }, null, 2));
  await rm(root, { recursive: true, force: true });
}
