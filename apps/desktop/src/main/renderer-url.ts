// Where the page comes from. No Electron in here, so it can be tested.
import { join, normalize, sep } from "node:path";

/**
 * The page is served from this origin, not from file://. A file:// page needs the grantFileProtocolExtraPrivileges
 * fuse on to load from inside app.asar, and that fuse also gives every file:// page more than a browser would.
 */
export const APP_HOST = "cold-open";
export const APP_PAGE = `app://${APP_HOST}/index.html`;

/** Whether a URL is the app's own page (any query or fragment), the only page that may call services. */
export function isAppPage(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "app:" && parsed.host === APP_HOST && parsed.pathname === "/index.html" && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

/** The file under `root` an app:// URL names, or null for any other host or a path that leaves `root`. */
export function rendererFile(root: string, url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "app:" || parsed.host !== APP_HOST) return null;
  let path: string;
  try {
    path = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
  if (path.includes("\0") || path.endsWith("/")) return null;
  const file = normalize(join(root, path));
  return file.startsWith(root + sep) ? file : null;
}
