// Prepare the public source snapshot that accompanies each release, and that seeds the public repository: the app,
// packages, helpers, tests and required notices, with no Git history, internal planning notes or build output.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { prepareLicenses } from './prepare-licenses.mjs';
import { prepareNativeSource, nativeSources } from './prepare-native-source.mjs';

const root = resolve(import.meta.dirname, '..');
const PUBLIC_DOCS = ['NATIVE_SOURCE.md', 'OPTIONAL_DOWNLOADS.md', 'app-architecture.md', 'sync-protocol.md', 'templates.md', 'table-read.md'];

// The desktop app embeds this walkthrough and its tests use these two guide samples.
export const GUIDE_SAMPLES = new Map([
  ['docs/guide/videos/cowriting-tailscale.mp4', '7b9a40aec8065ea07c460fe8d81e58b963914ecfc434f82ab5b0041a399d90a6'],
  ['docs/guide/sample/Night-Ferry.fountain', '61db5aa7ab2141f48568dbe0446be6e922e8b944d22e153a3f1316e64b441826'],
  ['docs/guide/sample/Night-Ferry-tagged.fdx', '12ba3c98353cfbe4ec31a5027905680733e21543c696b55d8c8f4283fb6e46d5'],
]);

export function publicPath(path) {
  if (GUIDE_SAMPLES.has(path)) return true;
  const parts = path.split('/');
  if (parts.some((part) => ['.git', 'node_modules', 'dist', 'release', '.build', 'bench', 'test-results', 'playwright-report', '.claude', '__pycache__'].includes(part))) return false;
  if (/\.(tsbuildinfo|log)$/.test(path)) return false;
  if (/^(apps\/(desktop|mobile)|packages\/(engine|relay|dictation)|native\/(speech-helper|voice-helper|grammar-helper|window-tabs)|licenses)\//.test(path)) return true;
  if (/^docs\/phone-remote\//.test(path)) return true;
  if (parts[0] === 'docs' && parts.length === 2) return PUBLIC_DOCS.includes(parts[1]);
  if (/^scripts\/(prepare-licenses|prepare-native-source|release-source|verify-release|homebrew-cask)\.mjs$|^scripts\/build-helpers\.sh$/.test(path)) return true;
  return ['LICENSE', 'COPYRIGHT', 'THIRD_PARTY_NOTICES.md', 'package.json', 'package-lock.json', '.gitignore'].includes(path);
}

// Files that hold credentials or local config by their name. One that is tracked under a public path stops the export instead of
// being skipped: it means a secret was committed, and the release waits until someone removes it from the repository.
export function secretPath(path) {
  const name = path.split('/').pop();
  if (/^\.env(\..+)?$/.test(name)) return !/\.(example|sample|template)$/.test(name);
  if (/\.(pem|key|p8|p12|pfx|keystore|jks|mobileprovision|provisionprofile|ppk)$/i.test(name)) return true;
  if (/^id_(rsa|dsa|ecdsa|ed25519)$/.test(name)) return true;
  if (/^(credentials|service-account|client_secret).*\.json$/i.test(name) || /^\.?secrets?(\.(json|ya?ml|toml|txt|env))?$/i.test(name)) return true;
  return ['.npmrc', '.netrc', '.pypirc', 'settings.local.json', 'private-text.json'].includes(name);
}

// Text that looks like a live credential: a private key with its body, and OpenAI, Anthropic, AWS, GitHub, Slack and Google keys.
// Each pattern needs the key material itself, so a placeholder such as a bare key header in a test does not count.
export const SECRET_TEXT = new RegExp([
  '-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----\\s+[A-Za-z0-9+/=]{40}',
  '\\bsk-(?:ant-[a-z0-9]+-|proj-)?[A-Za-z0-9_-]{32,}',
  '\\bAKIA[0-9A-Z]{16}\\b',
  '\\bgh[pousr]_[A-Za-z0-9]{36,}',
  '\\bgithub_pat_[A-Za-z0-9_]{40,}',
  '\\bxox[abprs]-[0-9]{6,}-[A-Za-z0-9-]{10,}',
  '\\bAIza[0-9A-Za-z_-]{35}\\b',
].join('|'));
const BINARY = /\.(png|jpe?g|gif|icns|ico|webp|wasm|dylib|node|metallib|mlmodelc|bin|flac|wav|mp3|m4a|zip|gz|ttf|otf|woff2?|pdf|docx|onnx)$/i;

/** Public files under `base` that are credentials by name or hold text that looks like a live key. */
export function findSecrets(base, files) {
  const found = [];
  for (const file of files) {
    if (secretPath(file)) { found.push(`${file} (a credentials or local config file)`); continue; }
    if (BINARY.test(file)) continue;
    const match = readFileSync(join(base, file), 'latin1').match(SECRET_TEXT);
    if (match) found.push(`${file} (text that looks like a key: ${match[0].slice(0, 12)}…)`);
  }
  return found;
}

export function sourceVersion() {
  return JSON.parse(readFileSync(join(root, 'apps/desktop/package.json'))).version;
}

export async function releaseSource() {
  const version = sourceVersion();
  const output = join(root, 'release/public');
  const name = `ColdOpen-${version}-source`;
  const stage = join(output, name);
  mkdirSync(output, { recursive: true });
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage);
  // Only committed files are candidates: nothing untracked, ignored or local, and no Git metadata or history.
  const candidates = execFileSync('git', ['ls-files', '--cached', '-z'], { cwd: root }).toString().split('\0').filter(Boolean);
  const files = [...new Set(candidates)].filter((file) => publicPath(file) && existsSync(join(root, file)));
  for (const [file, hash] of GUIDE_SAMPLES) {
    if (!files.includes(file) || createHash('sha256').update(readFileSync(join(root, file))).digest('hex') !== hash) {
      throw new Error(`Missing or changed public guide sample: ${file}. Check it against the published guide before updating its hash.`);
    }
  }
  const secrets = findSecrets(root, [...files, 'docs/PUBLIC_README.md']);
  if (secrets.length) {
    rmSync(stage, { recursive: true, force: true });
    throw new Error(`The public source would publish credentials. Remove these from the repository (git rm --cached) and rotate any real key:\n  ${secrets.join('\n  ')}`);
  }
  // prepareLicenses rebuilds licenses/ from scratch. Add the tracked notices used by source
  // builds afterwards, keeping any freshly generated files when rebuilding a public checkout.
  await prepareLicenses(stage);
  for (const file of files) {
    const to = join(stage, file);
    if (file.startsWith('licenses/') && existsSync(to)) continue;
    mkdirSync(resolve(to, '..'), { recursive: true });
    cpSync(join(root, file), to, { dereference: false });
  }
  cpSync(join(root, 'docs/PUBLIC_README.md'), join(stage, 'README.md'));
  await prepareNativeSource(join(root, 'release/upstream-source'));
  for (const file of [...nativeSources.map((source) => source.file), 'sources.json']) {
    rmSync(join(output, file), { force: true });
    cpSync(join(root, 'release/upstream-source', file), join(output, file));
  }
  const inventory = [];
  const walk = (folder) => {
    for (const item of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, item.name);
      if (item.isSymbolicLink()) throw new Error(`Source snapshot contains a symlink: ${path}`);
      if (item.isDirectory()) walk(path);
      else inventory.push({ path: relative(stage, path), sha256: createHash('sha256').update(readFileSync(path)).digest('hex') });
    }
  };
  walk(stage);
  writeFileSync(join(stage, 'SOURCE_MANIFEST.json'), JSON.stringify(inventory, null, 2) + '\n');
  execFileSync('/usr/bin/tar', ['-czf', join(output, `${name}.tar.gz`), '-C', output, name]);
  const dmg = join(root, 'apps/desktop/release', `ColdOpen-${version}.dmg`);
  if (existsSync(dmg)) cpSync(dmg, join(output, `ColdOpen-${version}.dmg`));
  console.log(`Prepared ${stage}: internal notes, build output and Git history excluded.`);
}
if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) await releaseSource();
