// The Electron, Chromium, FFmpeg and NASM sources that must accompany every binary release (docs/NATIVE_SOURCE.md).
// Pinned to the Electron in apps/desktop/package.json. Backlot may ship another Electron, so its cache can lack these.
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, writeFileSync, existsSync, createReadStream, createWriteStream, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { join, relative, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const root = resolve(import.meta.dirname, '..');
const run = promisify(execFile);
// The Electron these archives belong to. Electron's DEPS names the Chromium tag, and Chromium's DEPS the FFmpeg and NASM revisions.
export const electronVersion = '45.6.1';
// chromium.googlesource.com builds the FFmpeg and NASM archives on each request, so a fresh download can have another
// SHA-256 with the same files inside. Their sha256 pins are of the copies Backlot kept for the same Electron, and
// contentSha256 (see contentSha256 below) accepts a fresh download whose files match. A fresh FFmpeg download on
// 2026-12-03 had another SHA-256 and the same content hash.
export const nativeSources = [
  { file: 'electron-v45.6.1.tar.gz', url: 'https://codeload.github.com/electron/electron/tar.gz/refs/tags/v45.6.1', sha256: '686acf47108016b03fadfe283ba6a9a49ec2bf45db517975bcbdbb453f6f210a', prefix: 'electron-45.6.1/', required: ['DEPS', 'build/args/release.gn', 'patches/ffmpeg/.patches', 'patches/ffmpeg/link_with_loader_path.patch', 'patches/ffmpeg/cherry-pick-f4bee18dadeb.patch', 'patches/ffmpeg/cherry-pick-5eed87f44b0a.patch', 'patches/ffmpeg/cherry-pick-fb424c4f78d1.patch', 'patches/ffmpeg/cherry-pick-42a2a7a2b2ce.patch'] },
  { file: 'ffmpeg-9db86ce5b5b454dfc96c435f9f0723012980c37f.tar.gz', url: 'https://chromium.googlesource.com/chromium/third_party/ffmpeg/+archive/9db86ce5b5b454dfc96c435f9f0723012980c37f.tar.gz', sha256: 'f1619f9df26bb16f892d585080fdc301a9432cea56f85113732d3ffcd14c083b', contentSha256: '01c40b1a26a008f37bee2e262db2230e8bb99311ba8fd7e3a2a58473fa15aedc', prefix: '', required: ['BUILD.gn', 'COPYING.LGPLv2.1', 'libavcodec/libopus.c', 'chromium/config/Chrome/mac/arm64/config.h'] },
  { file: 'chromium-156.0.8078.129.tar.gz', url: 'https://codeload.github.com/chromium/chromium/tar.gz/refs/tags/156.0.8078.129', sha256: 'c6017e468570e185924504be47cdb6aed8561deec1927b4711f0f06992573510', prefix: 'chromium-156.0.8078.129/', required: ['LICENSE', 'DEPS', '.gn', 'BUILD.gn', 'third_party/opus/README.chromium', 'third_party/opus/BUILD.gn', 'third_party/opus/src/COPYING', 'third_party/opus/src/src/opus_decoder.c', 'third_party/opus/src/include/opus.h', 'build/buildflag_header.gni', 'build/config/compiler/compiler.gni', 'build/config/sanitizers/sanitizers.gni', 'build/config/BUILDCONFIG.gn', 'build/config/arm.gni', 'tools/generate_stubs/generate_stubs.py'] },
  { file: 'nasm-525a09a813be0f75b646ee93fc2a31c27b87d722.tar.gz', url: 'https://chromium.googlesource.com/chromium/deps/nasm/+archive/525a09a813be0f75b646ee93fc2a31c27b87d722.tar.gz', sha256: 'df44b947163f174b96fbdb4ced46b780d9b1fbf049c422b1486482e564d9b833', contentSha256: '09edf9ca0bd7d80d1076d00e32154869685f9e77b619cca905ef7c529e1610a5', prefix: '', required: ['LICENSE', 'BUILD.gn', 'nasm_assemble.gni'] },
];

export async function sha256File(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

/**
 * A hash of what an archive holds, not of its bytes: every file's path and SHA-256 and every symlink's target, sorted.
 * Two archives built at different times from the same tree share it, though their tar and gzip headers differ.
 */
export async function contentSha256(archive) {
  const tree = mkdtempSync(join(tmpdir(), 'native-source-content-'));
  try {
    await run('/usr/bin/tar', ['-xzf', archive, '-C', tree], { maxBuffer: 16 * 1024 * 1024 });
    const lines = [];
    const walk = async (folder) => {
      for (const item of readdirSync(folder, { withFileTypes: true })) {
        const path = join(folder, item.name), name = relative(tree, path);
        if (item.isSymbolicLink()) lines.push(`${name}\0->${readlinkSync(path)}`);
        else if (item.isDirectory()) await walk(path);
        else lines.push(`${name}\0${await sha256File(path)}`);
      }
    };
    await walk(tree);
    return createHash('sha256').update(lines.sort().join('\n')).digest('hex');
  } finally { rmSync(tree, { recursive: true, force: true }); }
}

/**
 * Accepts an archive whose bytes match the pinned SHA-256, or, for a source with a content pin, whose files match it.
 * Returns the archive's actual SHA-256 for sources.json. `placeAt` is where a kept copy would be picked up.
 */
export async function checkArchive(source, path, placeAt = path) {
  const bytes = await sha256File(path);
  const where = `Put the kept copy (SHA-256 ${source.sha256}) at ${placeAt}, or in the folder NATIVE_SOURCE_CACHE names, and run this again.`;
  if (bytes !== source.sha256) {
    if (!source.contentSha256) {
      const generated = /chromium\.googlesource\.com/.test(source.url ?? '')
        ? ' chromium.googlesource.com builds this archive on each request, so a fresh download can differ in its bytes while holding the same files.' : '';
      throw new Error(`${source.file} has SHA-256 ${bytes}, not the pinned ${source.sha256}.${generated} ${where}`);
    }
    const content = await contentSha256(path);
    if (content !== source.contentSha256) {
      throw new Error(`${source.file}: the files inside differ from the pinned contents (content SHA-256 ${content}, expected ${source.contentSha256}), so this is not the reviewed source. ${where}`);
    }
  }
  const { stdout } = await run('/usr/bin/tar', ['-tzf', path], { maxBuffer: 128 * 1024 * 1024 });
  checkArchiveMembers(source, stdout.trimEnd().split('\n'));
  return bytes;
}

export function checkArchiveMembers(source, members) {
  const paths = new Set(members);
  for (const required of source.required) {
    if (!paths.has(source.prefix + required)) throw new Error(`Native source missing ${source.file}: ${required}`);
  }
}

/** Checks every archive in `destination` and returns the source list with each archive's actual SHA-256. */
export async function verifyNativeSource(destination) {
  const checked = [];
  for (const source of nativeSources) {
    const path = join(destination, source.file);
    checked.push({ ...source, sha256: await checkArchive(source, path) });
  }
  return checked;
}

/** `cache` is a folder that may already hold verified archives (Backlot's dist/upstream-source), to skip a 1.5 GB download. */
export async function prepareNativeSource(destination, cache = process.env.NATIVE_SOURCE_CACHE) {
  const manifest = JSON.parse(readFileSync(join(root, 'apps/desktop/package.json')));
  if (manifest.devDependencies.electron !== electronVersion) throw new Error(`apps/desktop/package.json pins Electron ${manifest.devDependencies.electron}, but these native source pins are for ${electronVersion}. Update them when changing Electron.`);
  mkdirSync(destination, { recursive: true });
  for (const source of nativeSources) {
    const path = join(destination, source.file);
    // A hard link costs no disk on the same volume; the hash check below still verifies it.
    if (!existsSync(path) && cache && existsSync(join(cache, source.file))) {
      try { linkSync(join(cache, source.file), path); } catch { copyFileSync(join(cache, source.file), path); }
    }
    if (!existsSync(path)) {
      const temporary = path + '.part';
      try {
        const response = await fetch(source.url);
        if (!response.ok || !response.body) throw new Error(`Source download failed: ${source.url}: ${response.status}`);
        await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary));
        await checkArchive(source, temporary, path);
        renameSync(temporary, path);
      } finally {
        rmSync(temporary, { force: true });
      }
    }
  }
  // sources.json records the archives as they are here: a regenerated FFmpeg archive has its own SHA-256.
  writeFileSync(join(destination, 'sources.json'), JSON.stringify(await verifyNativeSource(destination), null, 2) + '\n');
}
if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  await prepareNativeSource(resolve(process.argv[2] ?? join(root, 'release/upstream-source')));
}
