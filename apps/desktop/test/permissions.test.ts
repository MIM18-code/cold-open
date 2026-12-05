import assert from "node:assert/strict";
import { test } from "node:test";

import { allowPermissionCheck, allowPermissionRequest } from "../src/main/permissions.ts";

const own = "app://cold-open/index.html";
const isOwn = (url: string) => url.startsWith("app://cold-open/");

test("the app's own page gets the microphone and nothing else that captures", () => {
  // Electron 45 reports a microphone request as media with ["audio"].
  assert.equal(allowPermissionRequest("media", { requestingUrl: own, isMainFrame: true, mediaTypes: ["audio"] }, isOwn), true);
  assert.equal(allowPermissionRequest("media", { requestingUrl: own, isMainFrame: true, mediaTypes: ["audio", "video"] }, isOwn), false, "no camera");
  assert.equal(allowPermissionRequest("media", { requestingUrl: own, isMainFrame: true, mediaTypes: ["video"] }, isOwn), false);
  // Electron 45 reports screen, window and tab capture as display-capture, with the kinds of capture in mediaTypes.
  for (const mediaTypes of [["video"], ["audio"], ["video", "audio"]]) {
    assert.equal(allowPermissionRequest("display-capture", { requestingUrl: own, isMainFrame: true, mediaTypes }, isOwn), false);
  }
  // Electron 44 reported screen capture as media with an empty list; that stays refused.
  assert.equal(allowPermissionRequest("media", { requestingUrl: own, isMainFrame: true, mediaTypes: [] }, isOwn), false);
  assert.equal(allowPermissionCheck("display-capture", own, { requestingUrl: own, isMainFrame: true }, isOwn), false);
  assert.equal(allowPermissionCheck("media", own, { requestingUrl: own, isMainFrame: true, mediaType: "audio" }, isOwn), true);
});

test("another page or a subframe gets no microphone, and the page keeps its clipboard and full screen", () => {
  assert.equal(allowPermissionRequest("media", { requestingUrl: "https://example.test/", isMainFrame: true, mediaTypes: ["audio"] }, isOwn), false);
  assert.equal(allowPermissionRequest("media", { requestingUrl: own, isMainFrame: false, mediaTypes: ["audio"] }, isOwn), false);
  assert.equal(allowPermissionCheck("media", own, { requestingUrl: own, isMainFrame: false, mediaType: "audio" }, isOwn), false);
  for (const permission of ["clipboard-sanitized-write", "clipboard-read", "fullscreen"]) {
    assert.equal(allowPermissionRequest(permission, { requestingUrl: own, isMainFrame: true }, isOwn), true, permission);
    assert.equal(allowPermissionCheck(permission, own, { requestingUrl: own, isMainFrame: true }, isOwn), true, permission);
    assert.equal(allowPermissionRequest(permission, { requestingUrl: "https://example.test/", isMainFrame: true }, isOwn), false, permission);
  }
  for (const permission of ["geolocation", "notifications", "midi", "openExternal"]) {
    assert.equal(allowPermissionRequest(permission, { requestingUrl: own, isMainFrame: true }, isOwn), false, permission);
  }
});

// What Electron 45.6.1 passes (shell/browser/electron_permission_manager.cc and web_contents_permission_helper.cc):
// a check for the microphone or camera is "media" with mediaType "audio" or "video" (camera pan-tilt-zoom is "media"
// with no mediaType); a getUserMedia request is "media", or "display-capture" for screen capture, always with a
// mediaTypes list.
test("the check and request handlers agree: microphone yes, camera and screen capture no", () => {
  const top = { requestingUrl: own, isMainFrame: true };
  assert.equal(allowPermissionCheck("media", own, { ...top, mediaType: "audio" }, isOwn), true, "microphone check");
  assert.equal(allowPermissionCheck("media", own, { ...top, mediaType: "video" }, isOwn), false, "camera check");
  assert.equal(allowPermissionCheck("media", own, top, isOwn), false, "camera pan-tilt-zoom check has no mediaType");
  assert.equal(allowPermissionCheck("display-capture", own, top, isOwn), false, "screen capture check");
  assert.equal(allowPermissionRequest("media", { ...top, mediaTypes: ["audio"] }, isOwn), true, "microphone request");
  assert.equal(allowPermissionRequest("media", { ...top, mediaTypes: ["video"] }, isOwn), false, "camera request");
  assert.equal(allowPermissionRequest("media", top, isOwn), false, "a media request without a list");
  assert.equal(allowPermissionRequest("display-capture", { ...top, mediaTypes: ["video"] }, isOwn), false, "screen capture request");
});

// Electron 45 sets isMainFrame on every request and check (electron_permission_manager.cc), so details without it
// did not come from Electron's handlers as described, and get nothing.
test("details without isMainFrame are refused by both handlers", () => {
  assert.equal(allowPermissionRequest("media", { requestingUrl: own, mediaTypes: ["audio"] }, isOwn), false);
  assert.equal(allowPermissionCheck("media", own, { requestingUrl: own, mediaType: "audio" }, isOwn), false);
  assert.equal(allowPermissionRequest("clipboard-read", { requestingUrl: own }, isOwn), false);
  assert.equal(allowPermissionCheck("fullscreen", own, { requestingUrl: own }, isOwn), false);
});
