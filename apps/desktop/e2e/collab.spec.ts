// Co-writing and folder sync between hidden app instances: one shares, another joins with the invite, both edit,
// and the scripts match. Every test also checks that no window ever became visible on screen.
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";

import { confirmNextPrompt, launch, quit, runCommand } from "./helpers.ts";
import { encodeHeader, encodeRecords } from "../src/main/sync/folder-log.ts";
import type { HostInfo } from "../src/shared/channels/sync.ts";
import { ScreenplayDoc } from "@screenplay/engine";
import { RelayClient } from "@screenplay/relay/client";
import { parseInvite } from "@screenplay/relay/protocol";

/** Tests must never put a window on the writer's screen. */
async function expectHidden(electronApp: ElectronApplication): Promise<void> {
  const visible = await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => w.isVisible()).length);
  expect(visible).toBe(0);
}

const paragraphs = (page: Page) => page.evaluate(() => JSON.stringify((window as any).__app.session.doc.toScript().paragraphs));
const wholeScript = (page: Page) => page.evaluate(() => JSON.stringify((window as any).__app.session.doc.toScript()));

async function appendParagraph(page: Page, type: string, text: string): Promise<void> {
  await page.evaluate(([type, text]) => {
    const session = (window as any).__app.session;
    const count = session.doc.toScript().paragraphs.length;
    session.edit(() => session.doc.insertParagraph(count, { type, runs: [{ text }] }));
  }, [type, text] as const);
}

async function share(page: Page): Promise<string> {
  await runCommand(page, "collab.share");
  await page.getByRole("radio", { name: "On this Mac only" }).check();
  const field = page.locator(".collab-invite-write");
  await expect(field).toHaveValue(/^screenplay:\/\/join\?/);
  return field.inputValue();
}

async function join(page: Page, invite: string): Promise<void> {
  await runCommand(page, "collab.join");
  await page.locator(".collab-join-input").fill(invite);
  await page.locator(".collab-join-submit").click();
}

/** A switch for this window's connections. While it's offline they go nowhere, as if the network dropped; the client keeps retrying. */
async function network(page: Page): Promise<(isOn: boolean) => Promise<void>> {
  await page.evaluate(() => {
    const W = window.WebSocket, w = window as any; w.__sockets = []; w.__offline = false;
    w.WebSocket = class extends W { constructor(url: string | URL, p?: string | string[]) { super(w.__offline ? "ws://127.0.0.1:9/" : url, p); w.__sockets.push(this); } };
  });
  return (isOn) => page.evaluate((isOn) => { const w = window as any; w.__offline = !isOn; if (!isOn) for (const s of w.__sockets) s.close(); }, isOn);
}

test("a change that never arrives in full is named, and the script says so until the rest is there", async () => {
  test.setTimeout(60_000);
  const host = await launch(), { page } = host, doc = new ScreenplayDoc();
  let writer: RelayClient | undefined;
  try {
    await appendParagraph(page, "action", "The boat leaves.");
    writer = new RelayClient({ ...parseInvite(await share(page)), doc: doc.ydoc });
    await writer.whenSynced();
    const status = page.locator(".collab-status-text");
    // What a co-writer wrote in two steps comes without the first.
    const elsewhere = new ScreenplayDoc(), steps: Uint8Array[] = [];
    elsewhere.applyUpdate(doc.encodeState());
    elsewhere.ydoc.on("update", (update: Uint8Array) => void steps.push(update));
    for (const text of ["A gull lands.", "It looks around."]) elsewhere.insertParagraph(elsewhere.paragraphs().length, { type: "action", runs: [{ text }] });
    doc.applyUpdate(steps.at(-1)!);
    await expect(status).toHaveText("Script incomplete", { timeout: 20_000 });
    await expect(page.locator(".collab-panel, .panel").getByText("haven’t arrived, so this script is incomplete").first()).toBeVisible();
    await appendParagraph(page, "action", "Fog.");
    for (const step of steps) doc.applyUpdate(step);
    await expect(status).not.toHaveText("Script incomplete");
    await expect.poll(() => paragraphs(page)).toContain("It looks around.");
    for (const text of ["A gull lands.", "Fog."]) expect(await paragraphs(page)).toContain(text);
    await expect.poll(() => JSON.stringify(doc.toScript().paragraphs)).toBe(await paragraphs(page));
    await expectHidden(host.electronApp);
  } finally {
    writer?.destroy();
    await quit(host.electronApp);
  }
});

test("a Backlot invite follows text without sending a full board, and stops with its host", async () => {
  const host = await launch(), { page } = host;
  const doc = new ScreenplayDoc();
  let reader: RelayClient | undefined;
  try {
    await page.evaluate(() => {
      const session = (window as any).__app.session;
      Object.defineProperty(navigator, "clipboard", { value: { writeText: async (invite: string) => { (window as any).testInvite = invite; } } });
      session.edit(() => {
        session.doc.load({ titlePage: [], paragraphs: [
          { type: "sceneHeading", id: "h", sceneId: "ferry", runs: [{ text: "EXT. FERRY - DAWN" }] },
          { type: "action", id: "a", runs: [{ text: "The boat leaves." }] },
        ] });
        const picture = "data:image/jpeg;base64,/9j/".padEnd(38_699, "A");
        for (let i = 0; i < 428; ++i) {
          const key = "workbench.shot." + i;
          session.doc.meta.set(key, true);
          session.doc.meta.set(key + ".image", picture);
        }
        session.doc.meta.set("brainstorm", "Private idea");
      });
    });
    const original = parseInvite(await share(page));
    await page.getByRole("button", { name: "Copy script invite for Backlot" }).click();
    const copied = () => page.evaluate(() => (window as any).testInvite as string);
    await expect.poll(copied).toMatch(/^screenplay:/);
    const invite = parseInvite(await copied());
    expect(invite.readOnly).toBe(true);
    expect(invite.room).not.toBe(original.room);
    reader = new RelayClient({ ...invite, doc: doc.ydoc });
    await reader.whenSynced();
    await expect.poll(() => doc.scenes()[0]?.sceneId).toBe("ferry");
    await expect(page.getByText("1 reader is following through the Backlot invite.")).toBeVisible();
    await page.evaluate(() => { (window as any).testInvite = ""; });
    await page.getByRole("button", { name: "Copy script invite for Backlot" }).click();
    await expect.poll(copied).toMatch(/^screenplay:/);
    expect(parseInvite(await copied()).room).toBe(invite.room);
    expect(doc.encodeState().byteLength).toBeLessThan(8000);
    expect(doc.meta.has("brainstorm")).toBe(false);
    await appendParagraph(page, "action", "A gull lands.");
    await expect.poll(() => JSON.stringify(doc.toScript())).toContain("A gull lands.");
    expect(doc.meta.has("workbench.shot.0.image")).toBe(false);
    await confirmNextPrompt(host.electronApp);
    await runCommand(page, "collab.stop");
    await expect.poll(() => reader?.status).toBe("ended");
    await expectHidden(host.electronApp);
  } finally {
    reader?.destroy();
    doc.ydoc.destroy();
    await quit(host.electronApp);
  }
});

test("closing the host's window says who will be disconnected, and Keep leaves everyone connected", async () => {
  const host = await launch(), guest = await launch();
  const asked = () => host.electronApp.evaluate(() => (globalThis as any).asked as { message: string; detail: string }[]);
  const closeHost = () => host.electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
  try {
    await host.page.evaluate(() => {
      const session = (window as any).__app.session;
      session.edit(() => session.doc.insertText(session.doc.toScript().paragraphs[0].id, 0, "INT. WRITERS ROOM - NIGHT"));
    });
    await join(guest.page, await share(host.page));
    await expect(host.page.locator(".collab-statusbar .collab-count")).toHaveText("2");
    await host.electronApp.evaluate(() => {
      const g = globalThis as any;
      g.asked = [];
      g.e2eMessageBox = (options: any) => { g.asked.push({ message: options.message, detail: options.detail }); return options.cancelId; };
    });
    await closeHost();
    await expect.poll(async () => (await asked())[0]?.detail).toContain("1 person is connected and will be disconnected.");
    // Nothing to save: the same question Stop Sharing asks.
    await host.page.evaluate(() => { (window as any).__app.session.dirty = false; });
    await closeHost();
    await expect.poll(async () => (await asked())[1]).toEqual({ message: "Stop sharing with your co-writers?", detail: "1 person is connected and will be disconnected." });
    await host.page.waitForTimeout(300);
    await expect(guest.page.locator(".collab-status-text")).toHaveText("Connected");
    await host.electronApp.evaluate(() => { (globalThis as any).e2eMessageBox = () => 1; });
    await closeHost();
    await expect(guest.page.locator(".collab-ended")).toContainText("The host stopped sharing.");
  } finally { await quit(host.electronApp); await quit(guest.electronApp); }
});

test("two instances share, join, edit in both and converge", async () => {
  const host = await launch();
  const guest = await launch();
  try {
    const errors: string[] = [];
    for (const page of [host.page, guest.page]) page.on("pageerror", (error) => errors.push(error.message));

    // The host writes a heading, then shares.
    await host.page.evaluate(() => {
      const session = (window as any).__app.session;
      const id = session.doc.toScript().paragraphs[0].id;
      session.edit(() => session.doc.insertText(id, 0, "INT. WRITERS ROOM - NIGHT"));
    });
    const invite = await share(host.page);
    expect(invite).toMatch(/^screenplay:\/\/join\?host=127\.0\.0\.1%3A\d+&room=/);
    await expect(host.page.locator(".collab-invite-read")).toHaveValue(/&access=read$/);
    await expect(host.page.getByText("File > Join Co-writing Session…")).toBeVisible();
    await expect(host.page.locator(".collab-status-text")).toHaveText("Waiting for a co-writer");
    await expect(host.page.locator(".collab-statusbar")).toContainText("Waiting for a co-writer");
    await expect(host.page.locator(".collab-watch")).toHaveCount(0);

    // The guest joins through the dialog and gets the host's script, not its own blank page.
    await join(guest.page, invite);
    await expect.poll(() => paragraphs(guest.page)).toBe(await paragraphs(host.page));
    expect(JSON.parse(await paragraphs(guest.page))).toHaveLength(1);

    // Both write at once.
    await Promise.all([
      appendParagraph(guest.page, "action", "Coffee cups everywhere."),
      appendParagraph(host.page, "character", "MAYA"),
    ]);
    await expect.poll(async () => {
      const [a, b] = await Promise.all([paragraphs(host.page), paragraphs(guest.page)]);
      return a === b && a.includes("Coffee cups everywhere.") && a.includes("MAYA");
    }, { timeout: 10_000 }).toBe(true);

    // Presence: two people in each status bar and panel.
    await expect(host.page.locator(".collab-statusbar .collab-count")).toHaveText("2");
    await expect(host.page.locator(".collab-statusbar")).toContainText("Connected");
    await expect(guest.page.locator(".collab-statusbar .collab-count")).toHaveText("2");
    await expect(guest.page.locator(".collab-person")).toHaveCount(2);
    await expect(guest.page.locator(".collab-status-text")).toHaveText("Connected");
    await expect(host.page.locator(".collab-status-text")).toHaveText("Connected");

    // Undo on the guest takes back only the guest's own line, never the host's.
    await guest.page.evaluate(() => (window as any).__app.session.undo.undo());
    await expect.poll(async () => {
      const [a, b] = await Promise.all([paragraphs(host.page), paragraphs(guest.page)]);
      return a === b && !a.includes("Coffee cups everywhere.") && a.includes("MAYA") && a.includes("INT. WRITERS ROOM");
    }, { timeout: 10_000 }).toBe(true);

    // Stopping ends the guest's session and leaves the script open there.
    await confirmNextPrompt(host.electronApp);
    await runCommand(host.page, "collab.stop");
    await expect(guest.page.locator(".collab-panel")).toContainText("Share for Co-writing");
    // Someone who looked away can still see that nobody is getting their changes, until they put it away.
    await expect(guest.page.locator(".collab-statusbar")).toHaveText("Co-writing ended");
    await expect(guest.page.locator(".collab-ended")).toContainText("The host stopped sharing. The script stays open here.");
    await expect(host.page.locator(".collab-statusbar")).toHaveCount(0);
    await guest.page.locator(".collab-ended").getByRole("button", { name: "Dismiss" }).click();
    await expect(guest.page.locator(".collab-ended")).toHaveCount(0);
    await expect(guest.page.locator(".collab-statusbar")).toHaveCount(0);
    expect(await paragraphs(guest.page)).toContain("MAYA");
    expect(errors).toEqual([]);
    await expectHidden(host.electronApp);
    await expectHidden(guest.electronApp);
  } finally {
    await quit(host.electronApp);
    await quit(guest.electronApp);
  }
});

test("a clicked relay invite opens a separate preview and joins only after confirmation", async () => {
  const host = await launch(), guest = await launch();
  const { createRelay } = await import("@screenplay/relay");
  const relay = await createRelay({ host: "127.0.0.1", allowClaim: true });
  try {
    await host.page.evaluate(url => (window as any).__app.setSetting("collab.relayUrl", url), `ws://127.0.0.1:${relay.port}`);
    await appendParagraph(host.page, "action", "The relay’s shared draft.");
    await runCommand(host.page, "collab.share");
    const field = host.page.locator(".collab-invite-read");
    await expect(field).toHaveValue(/access=read/);
    await appendParagraph(guest.page, "action", "My unsaved draft.");
    const openInvite = async () => {
      const opened = guest.electronApp.waitForEvent("window");
      await guest.electronApp.evaluate(({ app }, link) => app.emit("open-url", { preventDefault() {} } as any, link), await field.inputValue());
      return opened;
    };
    const first = await openInvite();
    await expect(first.getByRole("dialog")).toContainText("invited to read");
    await expect(first.getByRole("dialog")).toContainText(`127.0.0.1:${relay.port}`);
    await first.getByRole("button", { name: "Cancel" }).click();
    expect(relay.stats().connections).toBe(1);
    const second = await openInvite();
    await second.getByRole("button", { name: "Join", exact: true }).click();
    await expect.poll(() => paragraphs(second)).toBe(await paragraphs(host.page));
    expect(await second.evaluate(() => (window as any).__app.session.readOnly)).toBe(true);
    expect(await paragraphs(guest.page)).toContain("My unsaved draft.");
    expect(await paragraphs(host.page)).not.toContain("My unsaved draft.");
    await confirmNextPrompt(host.electronApp);
    await host.page.getByRole("button", { name: "Leave session" }).click();
    await expect(second.locator(".collab-status-text")).toHaveText("Connected");
  } finally {
    await quit(host.electronApp);
    await quit(guest.electronApp);
    await relay.close();
  }
});

test("a team relay that can't be reached reads as connecting, with help that names the button on screen", async () => {
  const { electronApp, page } = await launch();
  try {
    await page.evaluate(() => (window as any).__app.setSetting("collab.relayUrl", "ws://127.0.0.1:9"));
    await page.evaluate(() => { const w = window as any; w.tries = 0; const W = WebSocket; w.WebSocket = class extends W { constructor(url: string, p?: string) { super(url, p); w.tries++; } }; });
    await runCommand(page, "collab.share");
    // A second try is what used to read as Reconnecting.
    await expect.poll(() => page.evaluate(() => (window as any).tries)).toBeGreaterThan(1);
    await expect(page.locator(".collab-status-text")).toHaveText("Connecting");
    await expect(page.getByText("If this continues, leave the session and check the relay address")).toBeVisible();
    await expect(page.getByRole("button", { name: "Leave session" })).toBeVisible();
  } finally { await quit(electronApp); }
});

for (const lan of [true, false]) {
  test(`sharing offers a Tailscale invite ${lan ? "alongside the local-network invite" : "when no LAN address exists"}`, { tag: "@alone" }, async () => {
    const host = await launch();
    try {
      const info: HostInfo = await host.page.evaluate(() => (window as any).desktop.invoke("sync:host-start"));
      const port = new URL(info.relay).port;
      const withAddress = (text: string, address: string) => {
        const url = new URL(text);
        url.searchParams.set("host", address);
        return url.href;
      };
      const tailscale = {
        address: `100.114.165.59:${port}`,
        invite: withAddress(info.invite, `100.114.165.59:${port}`),
        readOnlyInvite: withAddress(info.readOnlyInvite, `100.114.165.59:${port}`),
      };
      const address = lan ? `192.168.1.20:${port}` : tailscale.address;
      const advertised: HostInfo = { ...info, lan, tailscale, address,
        invite: withAddress(info.invite, address), readOnlyInvite: withAddress(info.readOnlyInvite, address) };
      // Keep the real loopback relay and room; replace only the advertised interfaces at the IPC boundary.
      await host.electronApp.evaluate(({ ipcMain }, info) => {
        ipcMain.removeHandler("sync:host-start");
        ipcMain.handle("sync:host-start", () => info);
      }, advertised);
      await runCommand(host.page, "collab.share");
      const local = host.page.getByRole("radio", { name: "On the same Wi-Fi or local network" });
      const remote = host.page.getByRole("radio", { name: "In a different location (over the internet)" });
      const writer = host.page.locator(".collab-invite-write");
      const reader = host.page.locator(".collab-invite-read");
      await expect(writer).toHaveCount(0);
      if (lan) {
        await local.check();
        await expect(writer).toHaveValue(advertised.invite);
        await expect(reader).toHaveValue(advertised.readOnlyInvite);
      } else await expect(local).toBeDisabled();
      await remote.check();
      await expect(writer).toHaveValue(tailscale.invite);
      await expect(reader).toHaveValue(tailscale.readOnlyInvite);
      await runCommand(host.page, "collab.copyInvite");
      await expect.poll(() => host.electronApp.evaluate(({ clipboard }) => clipboard.readText())).toBe(tailscale.invite);
      await runCommand(host.page, "collab.copyReadOnlyInvite");
      await expect.poll(() => host.electronApp.evaluate(({ clipboard }) => clipboard.readText())).toBe(tailscale.readOnlyInvite);
      const setup = host.page.locator(".collab-remote");
      await expect(setup.getByRole("status")).toHaveText("Tailscale is on for this Mac.");
      await expect(setup).toContainText("separate accounts");
      await expect(setup.getByRole("heading")).toHaveText(["1. Send the Tailscale link", "2. Send the Cold Open invite"]);
      await expect(setup.getByText("100.114.165.59", { exact: true })).toBeVisible();
      await expect(setup.getByRole("link", { name: "Tailscale Machines" })).toHaveAttribute("href", "https://console.tailscale.com/admin/machines");
      await expect(host.page.locator(".collab-status-text")).toHaveText("Waiting for a co-writer");
      await expectHidden(host.electronApp);
    } finally { await quit(host.electronApp); }
  });
}

test("remote setup withholds local invites and detects Tailscale when the host checks again", async () => {
  const host = await launch();
  try {
    await runCommand(host.page, "collab.share");
    await host.page.getByRole("radio", { name: "In a different location (over the internet)" }).check();
    await expect(host.page.getByRole("link", { name: "install Tailscale" })).toBeVisible();
    await expect(host.page.locator(".collab-invite-write, .collab-invite-read")).toHaveCount(0);
    const canCopy = () => host.page.evaluate(() => {
      const app = (window as any).__app;
      return app.commands.filter((c: { id: string }) => ["collab.copyInvite", "collab.copyReadOnlyInvite"].includes(c.id))
        .some((c: { enabled: (app: unknown) => boolean }) => c.enabled(app));
    });
    expect(await canCopy()).toBe(false);
    const info: HostInfo = await host.page.evaluate(() => (window as any).desktop.invoke("sync:host-start"));
    await host.electronApp.evaluate(({ ipcMain }, info) => {
      // Only the advertised interface changes. Keep the room and server from the real host.
      const address = "100.80.0.1:" + new URL(info.relay).port;
      const remote = (invite: string) => {
        const url = new URL(invite);
        url.searchParams.set("host", address);
        return url.href;
      };
      ipcMain.removeHandler("sync:host-start");
      ipcMain.handle("sync:host-start", () => ({ ...info, tailscale: { address, invite: remote(info.invite), readOnlyInvite: remote(info.readOnlyInvite) } }));
    }, info);
    await host.page.getByRole("button", { name: "Check Tailscale on this Mac" }).click();
    await expect(host.page.locator(".collab-invite-write")).toHaveValue(/host=100\.80\.0\.1/);
    expect(await canCopy()).toBe(true);
  } finally { await quit(host.electronApp); }
});

test("the remote setup video plays locally before Tailscale is installed and closes back to setup", async () => {
  const host = await launch();
  try {
    const { page } = host;
    await runCommand(page, "collab.share");
    await page.getByRole("radio", { name: /In a different location/ }).check();
    const watch = page.getByRole("button", { name: /Watch setup/ });
    await expect(page.locator("video")).toHaveCount(0);
    await watch.focus();
    await watch.press("Enter");
    const video = page.locator(".collab-video video");
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0);
    await expect(video).toHaveJSProperty("controls", true);
    await expect(video).toHaveJSProperty("duration", 48);
    await video.evaluate((v: HTMLVideoElement) => { v.pause(); v.currentTime = v.duration - 2; });
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => !v.seeking && v.currentTime === 46 && v.readyState >= 2 && !v.error)).toBe(true);
    await page.keyboard.press("Escape");
    await expect(video).toHaveCount(0);
    await expect(watch).toBeFocused();
    await watch.click();
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0);
    await video.dispatchEvent("error");
    await expect(page.locator(".collab-video [role=alert]")).toBeVisible();
    await expect(page.locator(".collab-steps")).toBeVisible();
    await expect(page.locator(".collab-steps")).toContainText("Join Co-writing Session");
    await page.keyboard.press("Escape");
    await expect(watch).toBeFocused();
    await expect(page.locator(".collab-invite-write")).toHaveCount(0);
  } finally { await quit(host.electronApp); }
});

test("Join explains a misplaced Tailscale link and lets the writer replace it with a script invite", async () => {
  const host = await launch();
  const guest = await launch();
  try {
    const invite = await share(host.page);
    await runCommand(guest.page, "collab.join");
    const field = guest.page.locator(".collab-join-input");
    const submit = guest.page.locator(".collab-join-submit");
    await field.fill("https://login.tailscale.com/example");
    await expect(submit).toBeDisabled();
    await expect(guest.page.getByRole("alert")).toContainText("screenplay://");
    await field.fill(invite);
    await expect(submit).toBeEnabled();
    await expect(guest.page.locator(".collab-error")).toHaveCount(0);
    await submit.click();
    await expect(host.page.locator(".collab-person")).toHaveCount(2);
  } finally {
    await quit(guest.electronApp);
    await quit(host.electronApp);
  }
});

/** A stand-in editor: reports a caret the test sets and records the remote cursors it is asked to draw. */
async function fakeEditor(page: Page): Promise<void> {
  await page.evaluate(() => {
    const app = (window as any).__app;
    const listeners = new Set<(selection: unknown) => void>();
    const state = { selection: null as unknown, cursors: [] as unknown[] };
    (window as any).__editor = {
      state,
      move(paragraphId: string, offset: number) {
        state.selection = { anchor: { paragraphId, offset }, head: { paragraphId, offset } };
        for (const listener of listeners) listener(state.selection);
      },
    };
    const noop = () => undefined;
    app.setEditor({
      focus: noop, setSelection: noop, revealParagraph: noop, currentParagraphId: () => null, currentElementType: () => null,
      setElementType: noop, toggleMark: noop, activeMarks: () => ({}), insertParagraphs: () => [], replaceText: noop, setDecorations: noop, setPageBreaks: noop,
      getSelection: () => state.selection,
      setRemoteCursors: (cursors: unknown[]) => void (state.cursors = cursors),
      onSelectionChange: (listener: (selection: unknown) => void) => (listeners.add(listener), () => listeners.delete(listener)),
      onPlainTextPaste: () => noop,
    });
  });
}

test("carets reach the other writer's editor, including an editor that mounts after joining", async () => {
  const host = await launch();
  const guest = await launch();
  try {
    await host.page.evaluate(() => (window as any).__app.setSetting("collab.name", "Ana Host"));
    await fakeEditor(host.page);
    const invite = await share(host.page);
    await join(guest.page, invite);
    await expect.poll(() => paragraphs(guest.page)).toBe(await paragraphs(host.page));
    const id = await host.page.evaluate(() => (window as any).__app.session.doc.toScript().paragraphs[0].id);
    await host.page.evaluate((paragraphId) => (window as any).__editor.move(paragraphId, 0), id);
    // The guest's editor mounts late and still gets the host's caret, with the host's chosen name.
    await fakeEditor(guest.page);
    await expect.poll(() => guest.page.evaluate(() => JSON.stringify((window as any).__editor.state.cursors))).toContain("Ana Host");
    await guest.page.evaluate((paragraphId) => (window as any).__editor.move(paragraphId, 0), id);
    await expect.poll(() => host.page.evaluate(() => (window as any).__editor.state.cursors.length)).toBe(1);
    // Leaving clears the cursors on both sides.
    await confirmNextPrompt(guest.electronApp);
    await runCommand(guest.page, "collab.leave");
    await expect.poll(() => host.page.evaluate(() => (window as any).__editor.state.cursors.length)).toBe(0);
    expect(await guest.page.evaluate(() => (window as any).__editor.state.cursors.length)).toBe(0);
  } finally {
    await quit(host.electronApp);
    await quit(guest.electronApp);
  }
});

test("a refused or closed invite is reported in the dialog and leaves the guest's script alone", async () => {
  const host = await launch();
  const guest = await launch();
  try {
    const before = await paragraphs(guest.page);
    const invite = await share(host.page);
    const forged = invite.replace(/key=[\w-]+/, "key=AAAAAAAAAAAAAAAAAAAAAA");
    await join(guest.page, forged);
    await expect(guest.page.locator(".collab-error")).toContainText(/refused/);
    expect(await paragraphs(guest.page)).toBe(before);
    await expect(host.page.locator(".collab-person")).toHaveCount(1);

    // The host stops, so its relay stops listening; the old invite gives up after a while and says why.
    await runCommand(host.page, "collab.stop");
    await guest.page.locator(".collab-join-input").fill(invite);
    await guest.page.locator(".collab-join-submit").click();
    await expect(guest.page.locator(".collab-join-submit")).toHaveText("Connecting…");
    await expect(guest.page.locator(".collab-error")).toContainText(/send an invite for your location/, { timeout: 20_000 });
    expect(await paragraphs(guest.page)).toBe(before);
    expect(await guest.page.evaluate(() => (window as any).__app.session.pristine)).toBe(true);
    await expectHidden(guest.electronApp);
  } finally {
    await quit(host.electronApp);
    await quit(guest.electronApp);
  }
});

test("dismissing the Join dialog while it connects stops the join", async () => {
  const guest = await launch();
  try {
    // Nothing listens on this port, so the join keeps trying until the dialog goes away.
    const invite = "screenplay://join?host=127.0.0.1%3A9&room=AAAAAAAAAAAAAAAAAAAAAA&key=AAAAAAAAAAAAAAAAAAAAAA";
    const joinEnabled = () => guest.page.evaluate(() => {
      const app = (window as any).__app;
      return app.commands.find((c: any) => c.id === "collab.join").enabled(app);
    });
    await join(guest.page, invite);
    await expect(guest.page.locator(".collab-join-submit")).toHaveText("Connecting…");
    expect(await joinEnabled()).toBe(false);
    await guest.page.keyboard.press("Escape");
    await expect(guest.page.locator(".collab-join-submit")).toHaveCount(0);
    await expect.poll(joinEnabled, { timeout: 3_000 }).toBe(true);
    await expectHidden(guest.electronApp);
  } finally {
    await quit(guest.electronApp);
  }
});

test("when the host quits or opens another script, the guest's session ends and keeps the script", async () => {
  const host = await launch();
  const guest = await launch();
  const third = await launch();
  try {
    await appendParagraph(host.page, "action", "The last line before the host leaves.");
    await join(guest.page, await share(host.page));
    await expect.poll(() => paragraphs(guest.page)).toContain("The last line before the host leaves.");

    // Opening another script in the host's window stops sharing.
    await host.page.evaluate(() => {
      const app = (window as any).__app;
      app.setSession(app.session.constructor.untitled());
    });
    await expect(guest.page.locator(".collab-statusbar")).toHaveText("Co-writing ended");
    // The open panel says it; no message repeats it.
    await expect(guest.page.locator(".collab-ended")).toContainText("The host stopped sharing. The script stays open here.");
    await expect(guest.page.locator(".toast")).toHaveCount(0);
    await expect(host.page.locator(".collab-statusbar")).toHaveCount(0);
    expect(await paragraphs(guest.page)).toContain("The last line before the host leaves.");

    // Share again and quit the host's app: the guest stops instead of reconnecting forever.
    await appendParagraph(host.page, "action", "Second session.");
    await join(third.page, await share(host.page));
    await expect.poll(() => paragraphs(third.page)).toContain("Second session.");
    await quit(host.electronApp);
    await expect(third.page.locator(".collab-statusbar")).toHaveText("Co-writing ended", { timeout: 10_000 });
    expect(await paragraphs(third.page)).toContain("Second session.");
    // It belongs to that script: another one in the window starts clean.
    await third.page.evaluate(() => { const app = (window as any).__app; app.setSession(app.session.constructor.untitled()); });
    await expect(third.page.locator(".collab-statusbar")).toHaveCount(0);
    await expectHidden(guest.electronApp);
    await expectHidden(third.electronApp);
  } finally {
    await quit(host.electronApp);
    await quit(guest.electronApp);
    await quit(third.electronApp);
  }
});

test("a guest receives an FDX script whole, with its kept Final Draft data", async () => {
  const dir = mkdtempSync(joinPath(tmpdir(), "screenplay-collab-"));
  const fdx = joinPath(dir, "Synthetic.fdx");
  copyFileSync(joinPath(import.meta.dirname, "../../../packages/engine/test/fixtures/synthetic.fdx"), fdx);
  const host = await launch([fdx]);
  const guest = await launch();
  try {
    await expect(host.page.locator(".titlebar-name")).toHaveText("Synthetic");
    await join(guest.page, await share(host.page));
    await expect.poll(() => wholeScript(guest.page)).toBe(await wholeScript(host.page));
    expect(await guest.page.evaluate(() => !!(window as any).__app.session.doc.toScript().fdx)).toBe(true);
    // The guest's window takes the host's document name.
    await expect(guest.page.locator(".titlebar-name")).toHaveText(/Synthetic/);
  } finally {
    await quit(host.electronApp);
    await quit(guest.electronApp);
  }
});

test("a 3,000-paragraph script: joining and live edits stay quick", { tag: "@alone" }, async () => {
  const host = await launch();
  const guest = await launch();
  try {
    await host.page.evaluate(() => {
      const session = (window as any).__app.session;
      const kinds = ["sceneHeading", "action", "character", "dialogue", "action", "character", "parenthetical", "dialogue"];
      session.edit(() => {
        for (let i = 0; i < 3000; i++) {
          const type = kinds[i % kinds.length];
          const text = type === "sceneHeading" ? `INT. ROOM ${i} - DAY` : type === "character" ? "MAYA" : `Line ${i} of a long script that runs for a while.`;
          session.doc.insertParagraph(i + 1, { type, runs: [{ text }] });
        }
      });
    });
    const invite = await share(host.page);
    const started = Date.now();
    await join(guest.page, invite);
    await expect.poll(() => guest.page.evaluate(() => (window as any).__app.session.doc.toScript().paragraphs.length)).toBe(3001);
    const joinMs = Date.now() - started;

    // Fifty single-character edits on the host, then wait for the guest to have them all.
    const editStart = Date.now();
    await host.page.evaluate(() => {
      const session = (window as any).__app.session;
      const id = session.doc.toScript().paragraphs[1500].id;
      for (let i = 0; i < 50; i++) session.edit(() => session.doc.insertText(id, 0, "x"));
    });
    await expect.poll(() => guest.page.evaluate(() => {
      const session = (window as any).__app.session;
      return session.doc.toScript().paragraphs[1500].runs[0].text.startsWith("x".repeat(50));
    })).toBe(true);
    const editMs = Date.now() - editStart;
    console.log(`3,000 paragraphs: join ${joinMs} ms, 50 edits delivered in ${editMs} ms`);
    expect(joinMs).toBeLessThan(8000);
    expect(editMs).toBeLessThan(3000);
    expect(await wholeScript(guest.page)).toBe(await wholeScript(host.page));

    // A scene that moves from above the guest's line to below it leaves that line at its height in the window.
    await guest.page.evaluate(() => { const { editor, session } = (window as any).__app; editor.focus(); editor.setSelection({ paragraphId: session.doc.toScript().paragraphs[1500].id, offset: 3 }); });
    const caretTop = () => guest.page.evaluate(() => { const { view } = (window as any).__app.editor; return view.coordsAtPos(view.state.selection.head).top; });
    await guest.page.mouse.move(600, 400);
    await guest.page.mouse.wheel(0, 200);
    await expect.poll(caretTop).toBeLessThan(700);
    const top = await caretTop(), [above, below] = await host.page.evaluate(() => { const scenes = (window as any).__app.session.doc.scenes(); return [scenes[10].sceneId, scenes[300].sceneId]; });
    await runCommand(host.page, "scenes.operations");
    await host.page.getByRole("combobox", { name: "Scene", exact: true }).selectOption(above);
    await host.page.getByRole("combobox", { name: "Action", exact: true }).selectOption("move");
    await host.page.getByRole("combobox", { name: "Move before" }).selectOption(below);
    await host.page.getByRole("button", { name: "Move scene" }).click();
    await expect.poll(() => guest.page.evaluate(() => (window as any).__app.session.doc.scenes()[299].sceneId)).toBe(above);
    expect(Math.abs(await caretTop() - top)).toBeLessThan(5);
  } finally {
    await quit(host.electronApp);
    await quit(guest.electronApp);
  }
});

test("two Macs sync a saved script through a shared folder", async () => {
  const dir = mkdtempSync(joinPath(tmpdir(), "screenplay-folder-"));
  const path = joinPath(dir, "Shared Draft.screenplay");
  const a = await launch();
  let b: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    await a.page.evaluate(() => {
      const app = (window as any).__app;
      app.togglePanel("collab", true);
      const session = app.session;
      const id = session.doc.toScript().paragraphs[0].id;
      session.edit(() => session.doc.insertText(id, 0, "EXT. HARBOR - NIGHT"));
    });
    const folder = a.page.getByRole("region", { name: "Folder sync" });
    await expect(folder.getByRole("button", { name: "Sync through folder" })).toBeDisabled();
    await expect(folder).not.toContainText("confirm delivery");
    await a.electronApp.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as any;
    }, path);
    await runCommand(a.page, "file.saveAs");
    await expect.poll(() => existsSync(path)).toBe(true);
    await expect(folder.getByRole("button", { name: "Sync through folder" })).toBeEnabled();
    await expect(folder).toContainText("confirm delivery");
    await runCommand(a.page, "collab.folderSync");
    await expect(a.page.locator(".collab-statusbar")).toHaveText("Folder sync on");

    // The second Mac (its own settings, so its own device ID) opens the same file and picks up the folder.
    b = await launch([path]);
    await expect(b.page.locator(".collab-statusbar")).toHaveText("Folder sync on");
    await appendParagraph(b.page, "action", "Written on the second Mac.");
    await appendParagraph(a.page, "action", "Written on the first Mac.");
    await expect.poll(async () => {
      const [x, y] = await Promise.all([paragraphs(a.page), paragraphs(b!.page)]);
      return x === y && x.includes("second Mac") && x.includes("first Mac");
    }, { timeout: 15_000 }).toBe(true);
    // Remote changes are not undoable: undo on the first Mac removes only its own line.
    await a.page.evaluate(() => (window as any).__app.session.undo.undo());
    await expect.poll(async () => {
      const [x, y] = await Promise.all([paragraphs(a.page), paragraphs(b!.page)]);
      return x === y && x.includes("second Mac") && !x.includes("first Mac");
    }, { timeout: 15_000 }).toBe(true);
    const logs = readdirSync(joinPath(dir, "Shared Draft.screenplay-sync")).filter((name) => name.endsWith(".ylog"));
    expect(logs).toHaveLength(2);
    // The folder is deleted while the script is open.
    rmSync(joinPath(dir, "Shared Draft.screenplay-sync"), { recursive: true });
    await appendParagraph(a.page, "action", "Typed after the folder went.");
    await expect(folder.getByRole("alert")).toHaveText("The sync folder is missing. Click Retry folder sync to recreate it.", { timeout: 15_000 });
    await expect(folder).not.toContainText("Syncing to");
    await folder.getByRole("button", { name: "Retry folder sync" }).click();
    await expect(folder).toContainText("Syncing to");
    await expect(folder.getByRole("alert")).toHaveCount(0);
    await expectHidden(a.electronApp);
    await expectHidden(b.electronApp);
  } finally {
    await quit(a.electronApp);
    if (b) await quit(b.electronApp);
  }
});

test("a planted record and an oversized log in the sync folder do not stop the other Mac's changes", async () => {
  const dir = mkdtempSync(joinPath(tmpdir(), "screenplay-folder-hostile-"));
  const path = joinPath(dir, "Shared Draft.screenplay");
  const syncDir = joinPath(dir, "Shared Draft.screenplay-sync");
  const a = await launch();
  let b: Awaited<ReturnType<typeof launch>> | null = null;
  let c: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    await a.page.evaluate(() => {
      const session = (window as any).__app.session;
      const id = session.doc.toScript().paragraphs[0].id;
      session.edit(() => session.doc.insertText(id, 0, "EXT. HARBOR - NIGHT"));
    });
    await a.electronApp.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as any;
    }, path);
    await runCommand(a.page, "file.saveAs");
    await expect.poll(() => existsSync(path)).toBe(true);
    await runCommand(a.page, "collab.folderSync");
    await expect(a.page.locator(".collab-statusbar")).toHaveText("Folder sync on");
    b = await launch([path]);
    await expect(b.page.locator(".collab-statusbar")).toHaveText("Folder sync on");

    // Someone who can write the folder adds a log whose record has a valid checksum but is not a Yjs update, and
    // a sparse file past what can be read into memory at once.
    writeFileSync(joinPath(syncDir, "planted-device.ylog"), new Uint8Array([...encodeHeader(), ...encodeRecords([new Uint8Array([1, 2, 3])])]));
    writeFileSync(joinPath(syncDir, "huge-device.ylog"), encodeHeader());
    truncateSync(joinPath(syncDir, "huge-device.ylog"), 2 ** 31 + 1);
    await appendParagraph(b.page, "action", "Written beside the planted record.");
    await expect.poll(async () => (await paragraphs(a.page)).includes("beside the planted record"), { timeout: 15_000 }).toBe(true);
    await expect(a.page.locator(".collab-statusbar")).toHaveText("Folder sync needs attention");

    // A Mac that opens the script with those files already there still starts syncing and gets every change.
    c = await launch([path]);
    await expect(c.page.locator(".collab-statusbar")).toHaveText(/Folder sync (on|needs attention)/);
    await expect.poll(async () => (await paragraphs(c!.page)).includes("beside the planted record"), { timeout: 15_000 }).toBe(true);
    await appendParagraph(c.page, "action", "Written on the third Mac.");
    await expect.poll(async () => (await paragraphs(a.page)).includes("third Mac"), { timeout: 15_000 }).toBe(true);
    await expectHidden(a.electronApp);
    await expectHidden(b.electronApp);
    await expectHidden(c.electronApp);
  } finally {
    await quit(a.electronApp);
    if (b) await quit(b.electronApp);
    if (c) await quit(c.electronApp);
  }
});

/** Launch with a given userData folder: the same Mac (same device ID) across launches. */
async function launchAs(userData: string, args: string[] = []): Promise<{ electronApp: ElectronApplication; page: Page }> {
  const electronApp = await electron.launch({
    args: [joinPath(import.meta.dirname, ".."), `--user-data-dir=${userData}`, ...args],
    env: { ...process.env, SCREENPLAY_E2E: "1" },
  });
  const page = await electronApp.firstWindow();
  await page.waitForSelector(".shell");
  return { electronApp, page };
}

async function saveAs(app: { electronApp: ElectronApplication; page: Page }, heading: string, path: string): Promise<void> {
  await app.page.evaluate((text) => {
    const session = (window as any).__app.session;
    const id = session.doc.toScript().paragraphs[0].id;
    session.edit(() => session.doc.insertText(id, 0, text));
  }, heading);
  await app.electronApp.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as any;
  }, path);
  await runCommand(app.page, "file.saveAs");
  await expect.poll(() => existsSync(path)).toBe(true);
}

test("links a co-writer puts in a shared sync folder never bring another script's text in", async () => {
  const dir = mkdtempSync(joinPath(tmpdir(), "screenplay-folder-links-"));
  const userData = mkdtempSync(joinPath(tmpdir(), "screenplay-e2e-"));
  const privateDir = joinPath(dir, "Private");
  const sharedDir = joinPath(dir, "Shared");
  mkdirSync(privateDir);
  mkdirSync(sharedDir);
  // This Mac folder-syncs a private script, so its log sits in Private/Secret.screenplay-sync/.
  const first = await launchAs(userData);
  const secretPath = joinPath(privateDir, "Secret.screenplay");
  try {
    await saveAs(first, "INT. SECRET PAGES - NIGHT", secretPath);
    await runCommand(first.page, "collab.folderSync");
    await expect(first.page.locator(".collab-statusbar")).toHaveText("Folder sync on");
    await expect.poll(() => readdirSync(joinPath(privateDir, "Secret.screenplay-sync")).filter((name) => name.endsWith(".ylog")).length).toBe(1);
  } finally {
    await quit(first.electronApp);
  }
  const deviceId = JSON.parse(readFileSync(joinPath(userData, "settings.json"), "utf8"))["sync.deviceId"] as string;
  const privateLog = `../../Private/Secret.screenplay-sync/${deviceId}.ylog`;

  const second = await launchAs(userData);
  try {
    // A shared script whose sync folder holds a co-writer's "log" that is a link to the private one.
    const draftPath = joinPath(sharedDir, "Draft.screenplay");
    await saveAs(second, "INT. SHARED ROOM - DAY", draftPath);
    mkdirSync(joinPath(sharedDir, "Draft.screenplay-sync"));
    symlinkSync(privateLog, joinPath(sharedDir, "Draft.screenplay-sync", "cowriter.ylog"));
    await runCommand(second.page, "collab.folderSync");
    // The first scan says that it skips the link.
    await expect(second.page.locator(".collab-statusbar")).toHaveText("Folder sync needs attention");
    // Give a rescan time to run too.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(await wholeScript(second.page)).toContain("SHARED ROOM");
    expect(await wholeScript(second.page)).not.toContain("SECRET PAGES");

    // Another shared script whose sync folder is itself a link to the private one: sync does not turn on by
    // itself, and turning it on fails without reading or writing there.
    const otherPath = joinPath(sharedDir, "Other.screenplay");
    copyFileSync(draftPath, otherPath);
    symlinkSync("../Private/Secret.screenplay-sync", joinPath(sharedDir, "Other.screenplay-sync"));
    const third = await launchAs(mkdtempSync(joinPath(tmpdir(), "screenplay-e2e-")), [otherPath]);
    try {
      await expect.poll(() => third.page.evaluate(() => (window as any).__app.session.path)).toBe(otherPath);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      await expect(third.page.locator(".collab-statusbar")).toHaveCount(0);
      await runCommand(third.page, "collab.folderSync");
      await expect(third.page.locator(".toast", { hasText: "is a link" })).toHaveCount(1);
      expect(await wholeScript(third.page)).not.toContain("SECRET PAGES");
      expect(readdirSync(joinPath(privateDir, "Secret.screenplay-sync"))).toEqual([`${deviceId}.ylog`]);
      await expectHidden(third.electronApp);
    } finally {
      await quit(third.electronApp);
    }
    await expectHidden(second.electronApp);
  } finally {
    await quit(second.electronApp);
  }
});

test("a guest who drops offline and reconnects keeps everyone's work: typing goes along with a moved scene and A-numbers stay unique", async () => {
  const host = await launch();
  const guest = await launch();
  const script = (page: Page) => page.evaluate(() => (window as any).__app.session.doc.toScript());
  const texts = (s: any) => JSON.stringify(s.paragraphs.map((p: any) => [p.type, p.sceneNumber ?? "", p.runs.map((r: any) => r.text).join("")]));
  const converge = () => expect.poll(async () => texts(await script(guest.page)) === texts(await script(host.page)), { timeout: 60000 }).toBe(true);
  const notice = /left behind by a co-writer/;
  try {
    const online = await network(guest.page);
    await host.page.evaluate(() => {
      const a = (window as any).__app, p = (id: string, type: string, text: string, sceneId?: string) => ({ id, type, runs: [{ text }], ...(sceneId ? { sceneId } : {}) });
      a.session.edit(() => a.session.doc.load({ titlePage: [], paragraphs: [
        p("h1", "sceneHeading", "INT. GARAGE - MORNING", "s1"), p("a1", "action", "Derek checks the van."),
        p("h2", "sceneHeading", "EXT. POND - DAY", "s2"), p("c2", "character", "MAYA"), p("d2", "dialogue", "Do not touch the water."),
        p("h3", "sceneHeading", "INT. KITCHEN - MORNING", "s3"), p("a3", "action", "Toast burns."),
      ] }));
    });
    await join(guest.page, await share(host.page));
    await converge();

    await online(false);
    await expect(guest.page.locator(".collab-statusbar")).toContainText("Reconnecting");
    await runCommand(host.page, "scenes.operations");
    await host.page.getByRole("combobox", { name: "Scene", exact: true }).selectOption("s2");
    await host.page.getByRole("combobox", { name: "Action", exact: true }).selectOption("move");
    await host.page.getByRole("combobox", { name: "Move before" }).selectOption("");
    await host.page.getByRole("button", { name: "Move scene" }).click();
    await host.page.evaluate(() => { const s = (window as any).__app.session; s.edit(() => s.doc.insertText("a1", 0, "HOST EDIT ")); });
    await guest.page.locator(".ProseMirror").first().click();
    await guest.page.evaluate(() => (window as any).__app.editor.setSelection({ paragraphId: "d2", offset: 6 }));
    await guest.page.keyboard.type(" EVER");
    await online(true);
    await converge();
    const line = () => host.page.evaluate(() => (window as any).__app.session.doc.toScript().paragraphs.slice(-2).map((p: any) => p.runs.map((r: any) => r.text).join("")));
    await expect.poll(line).toEqual(["MAYA", "Do not EVER touch the water."]);
    await guest.page.keyboard.type(", ever");
    await expect.poll(line).toEqual(["MAYA", "Do not EVER, ever touch the water."]);
    expect(texts(await script(host.page))).toContain("HOST EDIT ");
    for (const { page } of [host, guest]) await expect(page.getByRole("button", { name: notice })).toHaveCount(0);

    await runCommand(host.page, "structure.numberScenes");
    await runCommand(host.page, "revisions.lockScenes");
    await converge();
    await online(false);
    for (const [page, name] of [[host.page, "INT. HALLWAY - DAY"], [guest.page, "INT. ATTIC - DAY"]] as const) {
      await page.evaluate((name) => { const s = (window as any).__app.session, ps = s.doc.toScript().paragraphs; const second = ps.findIndex((p: any, i: number) => p.type === "sceneHeading" && i > 0);
        s.edit(() => { s.doc.insertParagraph(second, { type: "sceneHeading", runs: [{ text: name }] }); s.doc.insertParagraph(second + 1, { type: "action", runs: [{ text: "New." }] }); }); }, name);
    }
    await online(true);
    await converge();
    const numbers = (await script(host.page)).paragraphs.filter((p: any) => p.type === "sceneHeading").map((p: any) => p.sceneNumber);
    expect(numbers).toEqual(["1", "1A", "1B", "2", "3"]);
    await expect(guest.page.getByText("Scene numbers adjusted · Review")).toBeVisible();
    await expect(host.page.getByText("Scene numbers adjusted · Review")).toBeVisible();
    await expectHidden(host.electronApp);
    await expectHidden(guest.electronApp);
  } finally { await quit(host.electronApp); await quit(guest.electronApp); }
});

test("three writers type at the same moment, in one line and in a scene being moved, while a reader follows", async () => {
  test.slow();
  const apps = await Promise.all([launch(), launch(), launch(), launch()]), pages = apps.map(({ page }) => page), errors: string[] = [];
  const [ana, ben, cleo, reader] = pages as [Page, Page, Page, Page], writers = [ana, ben, cleo];
  const lines = (page: Page): Promise<string[]> => page.evaluate(() => (window as any).__app.session.doc.paragraphs().map((p: any) => p.runs.map((r: any) => r.text).join("")));
  const everyoneHas = async (expected: string[]) => { for (const page of pages) await expect.poll(() => lines(page), { timeout: 30_000 }).toEqual(expected); };
  const caret = async (page: Page, paragraphId: string, offset: number) => {
    await page.locator(".ProseMirror").first().click();
    await page.evaluate((at) => (window as any).__app.editor.setSelection(at), { paragraphId, offset });
  };
  const beforeCaret = (page: Page): Promise<string> => page.evaluate(() => {
    const { editor, session } = (window as any).__app, { paragraphId, offset } = editor.getSelection().head;
    return session.doc.paragraph(paragraphId).runs.map((r: any) => r.text).join("").slice(0, offset);
  });
  try {
    for (const page of pages) page.on("pageerror", (error) => errors.push(error.message));
    await ana.evaluate(() => {
      const { session } = (window as any).__app, p = (id: string, type: string, text: string, sceneId?: string) => ({ id, type, runs: [{ text }], ...(sceneId ? { sceneId } : {}) });
      session.edit(() => session.doc.load({ titlePage: [], paragraphs: [
        p("h1", "sceneHeading", "INT. BARN - DAY", "s1"), p("a1", "action", "Hay falls."), p("h2", "sceneHeading", "EXT. DAIRY - DAY", "s2"), p("a2", "action", "Milk drips."),
      ] }));
    });
    const online = await network(reader), invite = await share(ana);
    for (const page of [ben, cleo]) await join(page, invite);
    await join(reader, await ana.locator(".collab-invite-read").inputValue());
    await everyoneHas(["INT. BARN - DAY", "Hay falls.", "EXT. DAIRY - DAY", "Milk drips."]);

    await caret(ana, "a1", 10);
    await caret(ben, "a1", 3);
    await caret(cleo, "a2", 4);
    await Promise.all([ana.keyboard.type(" The barn door swings open.", { delay: 15 }), ben.keyboard.type(" slowly, silently", { delay: 25 }), cleo.keyboard.type(" still", { delay: 40 })]);
    await everyoneHas(["INT. BARN - DAY", "Hay slowly, silently falls. The barn door swings open.", "EXT. DAIRY - DAY", "Milk still drips."]);
    expect(await Promise.all(writers.map(beforeCaret))).toEqual(["Hay slowly, silently falls. The barn door swings open.", "Hay slowly, silently", "Milk still"]);

    // Cleo moves the scene to the end while the others type on in it, one of them into a new line.
    await runCommand(cleo, "scenes.operations");
    await cleo.getByRole("combobox", { name: "Scene", exact: true }).selectOption("s1");
    await cleo.getByRole("combobox", { name: "Action", exact: true }).selectOption("move");
    await cleo.getByRole("combobox", { name: "Move before" }).selectOption("");
    await Promise.all([
      ana.keyboard.type(" Wind.", { delay: 60 }).then(() => ana.keyboard.press("Enter")).then(() => ana.keyboard.type("Dust settles.", { delay: 40 })),
      ben.keyboard.type(" and softly", { delay: 80 }),
      cleo.getByRole("button", { name: "Move scene" }).click({ delay: 300 }),
    ]);
    const moved = ["EXT. DAIRY - DAY", "Milk still drips.", "INT. BARN - DAY", "Hay slowly, silently and softly falls. The barn door swings open. Wind.", "Dust settles."];
    await everyoneHas(moved);
    expect(await Promise.all([ana, ben].map(beforeCaret))).toEqual(["Dust settles.", "Hay slowly, silently and softly"]);

    // The reader can't type, and is back in everyone's list as soon as the connection is.
    await online(false);
    await expect(reader.locator(".collab-statusbar")).toContainText("Reconnecting");
    await caret(reader, "a1", 0);
    await reader.keyboard.type("No.");
    await ben.keyboard.press("ControlOrMeta+z");
    await online(true);
    for (const page of pages) await expect(page.locator(".collab-statusbar .collab-count")).toHaveText("4", { timeout: 30_000 });
    await expect(reader.locator(".editor-remote-caret")).toHaveCount(3);
    await expect.poll(() => lines(ben)).not.toEqual(moved);
    const left = await lines(ben);
    expect(left[3]).toMatch(/^Hay (slowly, silently( and softly)? )?falls\. The barn door swings open\. Wind\.$/);
    await everyoneHas(left);
    expect(errors).toEqual([]);
    for (const { electronApp } of apps) await expectHidden(electronApp);
  } finally { for (const { electronApp } of apps) await quit(electronApp); }
});
