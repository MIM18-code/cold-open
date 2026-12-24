// Reading the public release list. Everything in the answer is untrusted: only a tag of the exact version shape is
// used, and the address to open is built here from that version, never taken from the answer.

const RELEASES_API = "https://api.github.com/repos/MIM18-code/cold-open/releases?per_page=10";
const RELEASE_PAGE = "https://github.com/MIM18-code/cold-open/releases/tag/";
export const WEBSITE = "https://mindinmotionsoftware.com/cold-open/";

const TIMEOUT_MS = 10_000;
/** Ten releases with their notes and file lists come to about 200 KB. */
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

const NUMBER = "(0|[1-9]\\d{0,5})";
// The Mac releases only: the Windows previews are tagged v0.1.0-beta.38-windows.1 and must not match.
const VERSION = new RegExp(`^${NUMBER}\\.${NUMBER}\\.${NUMBER}(?:-beta\\.${NUMBER})?$`);

export interface Release {
  version: string;
  title?: string;
}

function parts(version: string): number[] | null {
  const match = VERSION.exec(version);
  // A finished version comes after every beta of it.
  return match ? [Number(match[1]), Number(match[2]), Number(match[3]), match[4] === undefined ? Infinity : Number(match[4])] : null;
}

export const isVersion = (value: unknown): value is string => typeof value === "string" && VERSION.test(value);

/** Negative when `a` is older than `b`. Both must be versions. */
export function compareVersions(a: string, b: string): number {
  const left = parts(a), right = parts(b);
  if (!left || !right) throw new Error("Not a Cold Open version.");
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return left[i]! < right[i]! ? -1 : 1;
  return 0;
}

/** "0.1.0-beta.43" as people write it: "0.1.0 beta 43". */
export const versionLabel = (version: string): string => version.replace("-beta.", " beta ");

export function releaseUrl(version: string): string {
  return isVersion(version) ? `${RELEASE_PAGE}v${version}` : WEBSITE;
}

/** A release name safe to show as plain text, when it adds something to the version. */
export function releaseTitle(value: unknown, version: string): string | undefined {
  if (typeof value !== "string") return undefined;
  const title = value.trim();
  // Letters, digits and ordinary punctuation: no control or direction characters, markup or addresses.
  if (title.length > 80 || !/^[\p{L}\p{N} .,:;!?'’()&+–-]+$/u.test(title)) return undefined;
  return title === `Cold Open ${versionLabel(version)}` || title === `Cold Open ${version}` ? undefined : title;
}

/** The highest version published, whatever order the list is in. Null when it names none. */
export function newestRelease(list: unknown): Release | null {
  if (!Array.isArray(list)) throw new Error("Unexpected answer from GitHub.");
  let newest: Release | null = null;
  for (const entry of list.slice(0, 100)) {
    if (!entry || typeof entry !== "object") continue;
    const { tag_name: tag, draft, name } = entry as Record<string, unknown>;
    if (draft !== false || typeof tag !== "string" || !tag.startsWith("v")) continue;
    const version = tag.slice(1);
    if (!isVersion(version) || (newest && compareVersions(version, newest.version) <= 0)) continue;
    const title = releaseTitle(name, version);
    newest = { version, ...(title ? { title } : {}) };
  }
  return newest;
}

/** One request with no cookies, sign-in or anything that identifies the writer or the Mac. */
export async function fetchNewestRelease(request: typeof fetch): Promise<Release | null> {
  const response = await request(RELEASES_API, {
    headers: { "User-Agent": "Cold-Open", Accept: "application/vnd.github+json" },
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`GitHub answered ${response.status}.`);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Leaving the loop early cancels the rest of the download.
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_RESPONSE_BYTES) throw new Error("GitHub's answer was too large.");
    chunks.push(chunk);
  }
  return newestRelease(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}
