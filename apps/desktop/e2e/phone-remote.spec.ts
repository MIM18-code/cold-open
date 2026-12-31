import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { close, confirmNextPrompt, launch, runCommand } from "./helpers.ts";
import { decodePairing } from "../../mobile/src/pairing.ts";
import { nodeLinkCrypto } from "@screenplay/relay/sealed-node";
import { deliver, deviceStatus, folderItem, forgetOnMac, syncReceipts, type Take } from "../../mobile/src/outbox.ts";
import { connect, type Row } from "../../mobile/src/live.ts";

test("phone sharing can stop while a script window is closing", async () => {
  const { electronApp, page } = await launch();
  let stderr = "";
  electronApp.process().stderr?.on("data", chunk => { stderr += chunk; });
  await close(electronApp, page);
  expect(stderr).not.toContain("Object has been destroyed");
});

test("pair the iPhone reader, follow typing and review an anchored suggestion", async () => {
  const { page, electronApp } = await launch();
  let leave: (() => void) | undefined;
  try {
    await electronApp.evaluate(({ dialog, ipcMain, clipboard }) => {
      // Exercise the real review flow without starting a model or changing the system clipboard.
      // A slow write, so the IPC call answering before the copy finished (a writeText that is not awaited) shows below.
      clipboard.writeText = value => new Promise<void>(done => setTimeout(() => { (globalThis as any).__copiedCode = value; done(); }, 300));
      ipcMain.removeHandler("dictation:format");
      ipcMain.handle("dictation:format", (_event, request) => ({
        elements: [{ type: "dialogue", text: request.text.toUpperCase(), uncertainty: "" }],
      }));
      dialog.showMessageBox = (async () => ({ response: 1, checkboxChecked: false })) as typeof dialog.showMessageBox;
    });
    await page.evaluate(() => (window as any).__app.setSetting("collab.name", "Jo"));
    await runCommand(page, "phone.open");
    const address = page.getByRole("combobox", { name: "Connect through" });
    const addresses = await page.evaluate(async () => (await (window as any).desktop.invoke("phone:status")).addresses);
    const lan = addresses.find((a: { tailscale?: boolean }) => !a.tailscale);
    test.skip(!lan, "The Phone panel requires a private LAN interface for this test.");
    await address.selectOption(lan.address);
    await expect(page.getByText(/^Encrypted\. Use the same Wi-Fi/)).toBeVisible();
    await expect(page.getByLabel("Phone connection protection")).toHaveCount(0);
    await page.getByRole("button", { name: "Start phone pairing…" }).click();
    await expect(page.locator("figure svg")).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Copy app pairing code" })).toBeFocused();
    await expect(page.getByText("iPhone connected")).toHaveCount(0);
    const payload = await page.evaluate(async () => (await (window as any).desktop.invoke("phone:status")).pairing);
    await page.getByRole("button", { name: "Copy app pairing code" }).click();
    await expect(page.getByText("App pairing code copied.")).toBeVisible();
    expect(await electronApp.evaluate((_, expected) =>
      (globalThis as any).__copiedCode === expected, payload)).toBe(true);
    const pair = decodePairing(payload, nodeLinkCrypto);
    let status = "", rows: Row[] = [], writers: string[] = [];
    leave = connect(pair, r => { rows = r; }, p => { writers = p?.writers ?? []; }, s => { status = s; });
    await expect.poll(() => writers).toContain("Jo");
    await expect.poll(() => status).toBe("Live");
    // The Mac says so too, and puts the code away until someone asks for it.
    await expect(page.getByText("iPhone connected")).toBeVisible();
    await expect(page.locator("figure")).toBeHidden();
    await page.getByText("Show pairing code").click();
    await expect(page.locator("figure svg")).toBeVisible();
    const text = "A red thermos on the counter.";
    const id = await page.evaluate(text => {
      const s = (window as any).__app.session;
      s.edit(() => s.doc.insertParagraph(1, { type: "action", runs: [{ text }] }));
      return s.doc.paragraphs()[1].id;
    }, text);
    await expect.poll(() => rows.find(r => r.id === id)?.text).toBe(text);
    const take: Take = { kind: "note", id: randomUUID(), room: pair.invite.room, paragraphId: id, sourceText: text,
      text: "Keep the thermos.", created: Date.now(), scene: "Scene 1", outcome: "pending" };
    const signal = new AbortController().signal;
    await deliver(pair, take, signal);
    // Notes skip review: they go straight into project notes, tagged Phone and pinned to their passage.
    await expect.poll(async () => (await syncReceipts(pair, signal, [take])).get(take.id)).toBe("accepted");
    const phoneNotes = () => page.evaluate(() => [...(window as any).__app.session.doc.meta.values()]
      .filter((v: any) => v?.kind === "note" && v.author === "Phone").map((v: any) => ({ text: v.text, pinned: !!v.anchor })));
    await expect.poll(phoneNotes).toEqual([{ text: take.text, pinned: true }]);
    await expect(page.getByRole("region", { name: "Phone Companion" }).getByText(take.text, { exact: true })).toHaveCount(0);
    await deliver(pair, take, signal);
    expect(await phoneNotes()).toHaveLength(1);
    const loose: Take = { ...take, id: randomUUID(), paragraphId: "", sourceText: "", scene: "", text: "Two chipped cups." };
    await deliver(pair, loose, signal);
    await expect.poll(async () => (await phoneNotes()).sort((a, b) => a.text.localeCompare(b.text)))
      .toEqual([{ text: take.text, pinned: true }, { text: loose.text, pinned: false }]);
    // Both are in the Notes panel: the pinned one with its passage, the loose one at the end.
    await runCommand(page, "rewrite.open");
    const listed = page.getByRole("region", { name: "Notes", exact: true }).locator(".note-item");
    await expect(listed.locator(".note-text")).toHaveText([take.text, loose.text]);
    await expect(listed.first().locator(".note-quote")).toHaveText(text);
    await page.evaluate(() => (window as any).__app.togglePanel("phone", true));
    expect(rows.find(r => r.id === id)?.text).toBe(text);
    const dictation: Take = { ...take, id: randomUUID(), kind: "dictation", text: "Take the last boat." };
    await deliver(pair, dictation, signal);
    await expect(page.locator("article p").filter({ hasText: /Dialogue TAKE THE LAST BOAT\./ })).toBeVisible();
    expect(rows.some(r => r.text === "TAKE THE LAST BOAT.")).toBe(false);
    await page.getByRole("button", { name: "Save to Cuts for review" }).click();
    await expect.poll(async () => (await syncReceipts(pair, signal, [dictation])).get(dictation.id)).toBe("accepted");
    const cut = await page.evaluate(id => {
      const meta = (window as any).__app.session.doc.meta;
      return [...meta.values()].find(v => (v as any)?.phoneReceipt?.endsWith(":" + id));
    }, dictation.id);
    expect(cut).toMatchObject({ paragraphs: [{ type: "dialogue", runs: [{ text: "TAKE THE LAST BOAT." }] }] });
    const draft: Take = { ...take, id: randomUUID(), kind: "draft",
      text: "INT. FERRY - NIGHT\n\nMARA\n(quietly)\nKeep the last boat." };
    // With the panel closed, a message and the status bar say that something came, and lead to it.
    await page.evaluate(() => { const a = (window as any).__app; a.togglePanel("phone", false); a.editor.focus(); });
    await expect(page.locator(".statusbar")).not.toContainText("to review");
    await deliver(pair, draft, signal);
    await expect(page.locator(".statusbar")).toContainText("1 from iPhone to review");
    await expect(page.locator(".editor-pm")).toBeFocused();
    await page.locator(".toast", { hasText: "1 item from your iPhone to review." }).getByRole("button", { name: "Review" }).click();
    const panel = page.getByRole("region", { name: "Phone Companion" });
    await expect(panel.getByRole("heading").nth(1)).toHaveText("Review inbox");
    await expect(page.locator("article p").filter({ hasText: /^Scene Heading INT. FERRY - NIGHT$/ })).toBeVisible();
    expect(rows.some(r => r.text === "Keep the last boat.")).toBe(false);
    await page.getByRole("button", { name: "Accept draft", exact: true }).click();
    await expect.poll(async () => (await syncReceipts(pair, signal, [draft])).get(draft.id)).toBe("accepted");
    await expect.poll(() => rows.slice(rows.findIndex(r => r.id === id) + 1).slice(0, 4)
      .map(r => [r.type, r.text])).toEqual([
        ["sceneHeading", "INT. FERRY - NIGHT"], ["character", "MARA"],
        ["parenthetical", "(quietly)"], ["dialogue", "Keep the last boat."],
      ]);
    await deliver(pair, draft, signal);
    expect(rows.filter(r => r.text === "Keep the last boat.")).toHaveLength(1);
    const ignored: Take = { ...draft, id: randomUUID(), text: "This draft is ignored." };
    await deliver(pair, ignored, signal);
    await confirmNextPrompt(electronApp);
    await page.getByRole("button", { name: "Ignore draft", exact: true }).click();
    await expect.poll(async () => (await syncReceipts(pair, signal, [ignored])).get(ignored.id)).toBe("ignored");
    expect(rows.some(r => r.text === ignored.text)).toBe(false);
    await confirmNextPrompt(electronApp);
    await page.getByRole("button", { name: "Stop phone link" }).click();
    await expect.poll(() => status).toBe("The Mac stopped sharing");
  } finally { leave?.(); await close(electronApp, page); }
});

test("saving an untitled script keeps its one-off phone link", async () => {
  const { page, electronApp, userData } = await launch();
  try {
    const path = join(userData, "Saved Later.screenplay");
    await electronApp.evaluate(async ({ dialog }, path) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath: path })) as typeof dialog.showSaveDialog;
      dialog.showMessageBox = (async () => ({ response: 1, checkboxChecked: false })) as typeof dialog.showMessageBox;
    }, path);
    await runCommand(page, "phone.open");
    const addresses = await page.evaluate(async () => (await (window as any).desktop.invoke("phone:status")).addresses);
    const lan = addresses.find((a: { tailscale?: boolean }) => !a.tailscale);
    test.skip(!lan, "This test requires a private LAN interface.");
    await page.getByRole("combobox", { name: "Connect through" }).selectOption(lan.address);
    await page.getByRole("button", { name: "Start phone pairing…" }).click();
    await expect(page.locator("figure svg")).toHaveCount(1);
    const active = () => page.evaluate(async () => (await (window as any).desktop.invoke("phone:status")).active);
    expect(await active()).toBe(true);
    await runCommand(page, "file.save");
    await expect.poll(() => page.evaluate(() => (window as any).__app.session.path)).toBe(path);
    // The save moves the inbox and resumes under the new key; give that time to run before checking.
    await page.waitForTimeout(1000);
    expect(await active()).toBe(true);
    await expect(page.getByRole("button", { name: "Stop phone link" })).toBeVisible();
  } finally { await close(electronApp, page); }
});

test("remember an iPhone on a saved script and revoke it from the Phone panel", async () => {
  // Electron's evaluate cannot import modules, so file work happens here in the test process.
  const { page, electronApp, userData } = await launch();
  let leave: (() => void) | undefined;
  try {
    const path = join(userData, "Remembered.screenplay");
    await electronApp.evaluate(async ({ dialog }, path) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath: path })) as typeof dialog.showSaveDialog;
      dialog.showMessageBox = (async () => ({ response: 1, checkboxChecked: false })) as typeof dialog.showMessageBox;
    }, path);
    await runCommand(page, "file.save");
    await expect.poll(() => page.evaluate(() => (window as any).__app.session.path)).toBe(path);
    await runCommand(page, "phone.open");
    const addresses = await page.evaluate(async () => (await (window as any).desktop.invoke("phone:status")).addresses);
    const lan = addresses.find((a: { tailscale?: boolean }) => !a.tailscale);
    test.skip(!lan, "This test requires a private LAN interface.");
    await page.getByRole("combobox", { name: "Connect through" }).selectOption(lan.address);
    await page.getByLabel("Remember this iPhone", { exact: true }).check();
    await page.getByRole("button", { name: "Start phone pairing…" }).click();
    await expect(page.locator("figure svg")).toHaveCount(1);
    const raw = await page.evaluate(async () => (await (window as any).desktop.invoke("phone:status")).pairing);
    const pair = decodePairing(raw, nodeLinkCrypto);
    expect(pair.remembered).toBe(true);
    expect(new URL(pair.origin).port).toBe("4456");
    expect(pair.link).toBeTruthy();
    await deviceStatus(pair, new AbortController().signal, "Maya’s iPhone");
    await page.getByRole("button", { name: "Refresh connection" }).click();
    let status = "", rows: Row[] = [];
    leave = connect(pair, value => { rows = value; }, () => {}, value => { status = value; });
    await expect.poll(() => status).toBe("Live");
    await expect.poll(() => rows.length).toBeGreaterThan(0);
    const cloud = join(userData, "phone-cloud");
    await mkdir(cloud);
    await electronApp.evaluate(async ({ dialog }, folder) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [folder] })) as typeof dialog.showOpenDialog;
    }, cloud);
    await page.getByRole("button", { name: "Choose iCloud Drive fallback folder…" }).click();
    await expect(page.getByRole("button", { name: "Change iCloud Drive fallback folder…" })).toBeVisible();
    const take: Take = { id: randomUUID(), room: pair.invite.room, kind: "note", text: "A note saved on the road.",
      paragraphId: rows[0]!.id, sourceText: rows[0]!.text.slice(0, 1500), scene: rows[0]!.scene,
      created: Date.now(), outcome: "saved" };
    const inbox = join(cloud, "Inklot Phone Inbox", pair.deviceId!);
    await mkdir(inbox, { recursive: true });
    await writeFile(join(inbox, ".phone-item.tmp"), await folderItem(pair, take));
    await rename(join(inbox, ".phone-item.tmp"), join(inbox, take.id + ".json"));
    const signal = new AbortController().signal;
    await expect.poll(async () => (await syncReceipts(pair, signal, [take])).get(take.id), { timeout: 10000 }).toBe("accepted");
    await expect.poll(() => page.evaluate(text => [...(window as any).__app.session.doc.meta.values()]
      .filter((v: any) => v?.kind === "note" && v.text === text).length, take.text)).toBe(1);
    await deliver(pair, take, signal);
    await expect(page.getByRole("region", { name: "Phone Companion" }).getByText(take.text, { exact: true })).toHaveCount(0);
    await confirmNextPrompt(electronApp);
    await page.getByRole("button", { name: "Revoke Maya’s iPhone" }).click();
    await expect.poll(() => status).toBe("The Mac refused this pairing");
    await expect(page.getByRole("button", { name: "Revoke Maya’s iPhone" })).toHaveCount(0);
  } finally { leave?.(); await close(electronApp, page); }
});

test("Disconnect on a remembered iPhone removes it from the Mac's list, which says how each iPhone connects", async () => {
  const { page, electronApp, userData } = await launch();
  let leave: (() => void) | undefined;
  try {
    const path = join(userData, "Forgotten.screenplay");
    await electronApp.evaluate(async ({ dialog }, path) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath: path })) as typeof dialog.showSaveDialog;
      dialog.showMessageBox = (async () => ({ response: 1, checkboxChecked: false })) as typeof dialog.showMessageBox;
    }, path);
    await runCommand(page, "file.save");
    await expect.poll(() => page.evaluate(() => (window as any).__app.session.path)).toBe(path);
    await runCommand(page, "phone.open");
    const addresses = await page.evaluate(async () => (await (window as any).desktop.invoke("phone:status")).addresses);
    const lan = addresses.find((a: { tailscale?: boolean }) => !a.tailscale);
    test.skip(!lan, "This test requires a private LAN interface.");
    // Home Wi-Fi is the default even when Tailscale is offered: a Tailscale pairing needs Tailscale on the iPhone.
    await expect(page.getByRole("combobox", { name: "Connect through" })).toHaveValue(lan.address);
    const multiple = addresses.filter((a: { tailscale?: boolean }) => !a.tailscale).length > 1;
    await expect(page.getByRole("combobox", { name: "Connect through" }).locator(`option[value="${lan.address}"]`))
      .toHaveText(multiple ? `Home network · ${lan.address} (${lan.name})` : "Home network");
    await page.getByLabel("Remember this iPhone", { exact: true }).check();
    await page.getByRole("button", { name: "Start phone pairing…" }).click();
    await expect(page.locator("figure svg")).toHaveCount(1);
    const pair = decodePairing(await page.evaluate(async () => (await (window as any).desktop.invoke("phone:status")).pairing), nodeLinkCrypto);
    const signal = new AbortController().signal;
    await deviceStatus(pair, signal, "Maya’s iPhone");
    await page.getByRole("button", { name: "Refresh connection" }).click();
    const row = page.getByRole("article").filter({ hasText: "Maya’s iPhone" });
    await expect(row.getByText("Home Wi-Fi", { exact: true })).toBeVisible();
    let status = "";
    leave = connect(pair, () => {}, () => {}, value => { status = value; });
    await expect.poll(() => status).toBe("Live");
    expect(await forgetOnMac(pair, signal)).toBe(true);
    await expect(page.getByRole("button", { name: "Revoke Maya’s iPhone" })).toHaveCount(0);
    await expect.poll(() => status).toBe("The Mac refused this pairing");
    // A one-off pairing isn't listed on the Mac, so the phone doesn't ask.
    expect(await forgetOnMac({ ...pair, remembered: false }, signal)).toBe(false);
  } finally { leave?.(); await close(electronApp, page); }
});

test("Check again keeps keyboard focus when the folded Use from anywhere checklist opens", async () => {
  const { page, electronApp } = await launch();
  try {
    await electronApp.evaluate(({ ipcMain }) => {
      let installed = false;
      ipcMain.removeHandler("phone:status");
      ipcMain.handle("phone:status", (_event, _documentId, recheck) => {
        if (recheck) installed = true;
        return {
          active: false,
          url: "",
          urlEncrypted: false,
          pairing: "",
          code: "",
          expiresAt: null,
          clients: 0,
          addresses: [{ address: "192.168.1.20", name: "Local Wi-Fi" }],
          inbox: [],
          oldInboxes: 0,
          tailscale: { installed, running: false, magicDns: false, https: false },
          remembered: [],
          port: 4456,
          folderChosen: false,
          folderError: "",
          connectionError: "",
          liveRemembered: false,
          keepAwake: false,
          awake: false,
        };
      });
    });
    await runCommand(page, "phone.open");
    const fold = page.locator("details.phone-setup-fold");
    await expect(fold).toBeVisible();
    await expect(fold).not.toHaveAttribute("open", "");
    await fold.locator("summary").click();
    await expect(fold).toHaveAttribute("open", "");
    const button = fold.getByRole("button", { name: "Check again" });
    await button.focus();
    await expect(button).toBeFocused();
    await page.keyboard.press("Enter");
    // Tailscale became installed on recheck, so the folded <details> opens into <section>.
    await expect(page.locator("section.phone-setup")).toBeVisible();
    await expect(fold).toHaveCount(0);
    await expect(page.locator("section.phone-setup").getByRole("button", { name: "Check again" })).toBeFocused();
  } finally { await close(electronApp, page); }
});

test("Use from anywhere stays folded in the Phone panel when Tailscale is not installed and unfolds on click or away pairing", async () => {
  const { page, electronApp } = await launch();
  try {
    await electronApp.evaluate(({ BrowserWindow, ipcMain }) => {
      let awayPairing = false;
      ipcMain.removeHandler("phone:status");
      ipcMain.handle("phone:status", () => ({
        active: awayPairing,
        url: awayPairing ? "https://mac.tail123.ts.net:4456" : "",
        urlEncrypted: awayPairing,
        pairing: awayPairing ? "coldopen://pair/test-away-code" : "",
        code: awayPairing ? "123456" : "",
        expiresAt: null,
        clients: 0,
        addresses: [{ address: "192.168.1.20", name: "Local Wi-Fi" }],
        inbox: [],
        oldInboxes: 0,
        tailscale: { installed: false, running: false, magicDns: false, https: false },
        remembered: [],
        port: 4456,
        folderChosen: false,
        folderError: "",
        connectionError: "",
        liveRemembered: false,
        keepAwake: false,
        awake: false,
      }));
      ipcMain.removeHandler("phone:test-away-pairing");
      ipcMain.handle("phone:test-away-pairing", (_event, on: boolean) => {
        awayPairing = on;
        for (const win of BrowserWindow.getAllWindows()) win.webContents.send("phone:sharing-changed");
      });
    });
    await runCommand(page, "phone.open");
    const fold = page.locator("details.phone-setup-fold");
    await expect(fold).toBeVisible();
    await expect(fold).not.toHaveAttribute("open", "");
    const pair = page.getByRole("button", { name: "Start phone pairing…" });
    await expect(pair).toBeInViewport();
    expect((await pair.boundingBox())!.y).toBeLessThan((await fold.boundingBox())!.y);
    await expect(fold.locator("summary")).toContainText("Use from anywhere");
    await expect(fold.locator("summary")).toContainText("Not needed at home.");
    await expect(fold.getByText("Install Tailscale on this Mac")).toBeHidden();
    await expect(page.locator("section.phone-setup")).toHaveCount(0);

    // Transition directly from a closed checklist to an encrypted away pairing code without clicking the summary first.
    await page.evaluate(() => (window as any).desktop.invoke("phone:test-away-pairing", true));
    await expect(page.locator("section.phone-setup")).toBeVisible();
    await expect(fold).toHaveCount(0);
    await expect(page.locator("section.phone-setup").getByText("Install Tailscale on this Mac")).toBeVisible();

    // Ending the away pairing returns to a closed fold, which can then be expanded manually.
    await page.evaluate(() => (window as any).desktop.invoke("phone:test-away-pairing", false));
    await expect(fold).toBeVisible();
    await expect(fold).not.toHaveAttribute("open", "");
    await expect(fold.getByText("Install Tailscale on this Mac")).toBeHidden();
    await fold.locator("summary").click();
    await expect(fold).toHaveAttribute("open", "");
    await expect(fold.getByText("Install Tailscale on this Mac")).toBeVisible();
  } finally { await close(electronApp, page); }
});
