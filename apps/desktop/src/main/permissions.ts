// The whole app's permission answers, kept free of Electron so tests can run them in Node. services/dictation.ts installs
// them as the default session's request and check handlers.

/**
 * Permissions other features use from the app's own page: copying an invite or a report goes through the async
 * clipboard, and the window may go full screen. The handlers below are the whole app's (they replace Electron's
 * allow-everything default), so they must grant these; anything not listed is denied.
 */
const OWN_PAGE_PERMISSIONS: ReadonlySet<string> = new Set(["clipboard-sanitized-write", "clipboard-read", "fullscreen"]);

/** Electron 45 sets mediaType ("audio" or "video") on a media check, and mediaTypes on a media or display-capture request. */
export interface PermissionDetails { isMainFrame?: boolean; requestingUrl?: string; mediaType?: string; mediaTypes?: readonly string[] }

/**
 * The permission request handler's answer. `media` is the microphone and camera only: since Electron 45, capturing the
 * screen, a window or a tab is asked as `display-capture`, which is not in the list and so is refused. Electron 44
 * asked screen capture as `media` with an empty mediaTypes list, so an empty list is refused here too.
 */
export function allowPermissionRequest(permission: string, details: PermissionDetails, isOwn: (url: string) => boolean): boolean {
  // Only the window's own top frame: the same page shown in a subframe gets nothing, as the service bridge requires.
  // Electron 45 sets isMainFrame on every request and check, so a missing value is refused too.
  if (details.isMainFrame !== true) return false;
  const url = details.requestingUrl ?? "";
  if (permission === "media") {
    // Electron 45 always sends the list with a getUserMedia request; no list, or an empty one, is not the microphone.
    const types = details.mediaTypes;
    return isOwn(url) && !!types && types.length > 0 && types.every((type) => type === "audio");
  }
  return OWN_PAGE_PERMISSIONS.has(permission) && isOwn(url);
}

/**
 * The permission check handler's answer: the microphone and the listed permissions, for the app's own top frame. A
 * camera check ("media" with mediaType "video", or with none for pan-tilt-zoom) is refused, as the request handler
 * refuses the camera.
 */
export function allowPermissionCheck(permission: string, requestingOrigin: string, details: PermissionDetails, isOwn: (url: string) => boolean): boolean {
  if (details.isMainFrame !== true) return false;
  const url = details.requestingUrl ?? requestingOrigin;
  if (permission === "media") return details.mediaType === "audio" && isOwn(url);
  return OWN_PAGE_PERMISSIONS.has(permission) && isOwn(url);
}
