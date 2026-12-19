import { expect, test, type Page } from "@playwright/test";
import { close, launch, stubFormatterReadiness } from "./helpers.ts";

const rows = (page: Page) =>
  page.evaluate(() =>
    (window as any).__app.session.script().paragraphs.map((p: any) => [
      p.type,
      p.runs.map((r: any) => r.text).join(""),
    ]),
  );

const FINAL_DRAFT_RTF = String.raw`{\rtf1\ansi\ansicpg1252\deff0\margl2160
{\fonttbl{\f0\fmodern Courier Final Draft;}}
{\stylesheet
{\s1\li0\caps Scene Heading;}
{\s2\li0 Action;}
{\s3\li2880\caps Character;}
{\s4\li2160\fi-144 Parenthetical;}
{\s5\li1440 Dialogue;}
{\s6\qr\caps Transition;}
}
\pard\s1\caps int. newsroom - night\par
\pard\s2 A {\b phone} rings on the empty desk.\par
\pard\s3 maya\par
\pard\s4 (out of breath)\par
\pard\s5 Hold the {\i front} page.\par
\pard\s6 cut to:\par
}`;

const FINAL_DRAFT_PLAIN = [
  "INT. NEWSROOM - NIGHT",
  "A phone rings on the empty desk.",
  "MAYA",
  "(out of breath)",
  "Hold the front page.",
  "CUT TO:",
].join("\n");

test("pasting a Final Draft RTF script formats every element, keeps inline marks, and undoes in one step", async () => {
  const { electronApp, page } = await launch();
  try {
    // Seed a blank document and mock Electron's native clipboard read (no system clipboard mutation).
    await page.evaluate(() => {
      const a = (window as any).__app;
      a.editor.focus();
    });

    await page.evaluate(
      ({ rtf, text }) => {
        const data = new DataTransfer();
        data.setData("text/rtf", rtf);
        data.setData("text/plain", text);
        document.querySelector(".editor-pm")!.dispatchEvent(
          new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }),
        );
      },
      { rtf: FINAL_DRAFT_RTF, text: FINAL_DRAFT_PLAIN },
    );

    expect(await rows(page)).toEqual([
      ["sceneHeading", "INT. NEWSROOM - NIGHT"],
      ["action", "A phone rings on the empty desk."],
      ["character", "MAYA"],
      ["parenthetical", "(out of breath)"],
      ["dialogue", "Hold the front page."],
      ["transition", "CUT TO:"],
    ]);
    await expect(page.locator(".editor-pm strong")).toHaveText("phone");
    await expect(page.locator(".editor-pm em")).toHaveText("front");

    // One Undo restores the empty document.
    await page.evaluate(() => (window as any).__app.session.undo.undo());
    expect(await rows(page)).toEqual([["sceneHeading", ""]]);
  } finally {
    await close(electronApp, page);
  }
});

test("pasting compact Final Draft plain text or HTML formats cleanly and skips AI auto-format for structured RTF", async () => {
  const { electronApp, page } = await launch();
  try {
    await electronApp.evaluate(({ ipcMain }) => {
      (globalThis as any).__aiPasteCalls = 0;
      ipcMain.removeHandler("dictation:format");
      ipcMain.handle("dictation:format", async () => {
        (globalThis as any).__aiPasteCalls++;
        return { takeId: 1, source: "text", transcript: "", elements: [], autoApplyErrors: [], diagnostics: [], warnings: [], commands: [], timings: { transcribeMs: 0, formatMs: 0, totalMs: 0 } };
      });
    });

    await stubFormatterReadiness(electronApp);
    // Enable Auto-format incoming text, then paste structured Final Draft RTF: AI formatter must NOT run.
    await page.getByRole("button", { name: /Auto-format (on|off) incoming text/ }).click();
    await expect(page.getByRole("button", { name: /Auto-format (on|off) incoming text/ })).toHaveAttribute("aria-pressed", "true");

    await page.evaluate(
      ({ rtf, text }) => {
        const data = new DataTransfer();
        data.setData("text/rtf", rtf);
        data.setData("text/plain", text);
        document.querySelector(".editor-pm")!.dispatchEvent(
          new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }),
        );
      },
      { rtf: FINAL_DRAFT_RTF, text: FINAL_DRAFT_PLAIN },
    );

    expect(await rows(page)).toEqual([
      ["sceneHeading", "INT. NEWSROOM - NIGHT"],
      ["action", "A phone rings on the empty desk."],
      ["character", "MAYA"],
      ["parenthetical", "(out of breath)"],
      ["dialogue", "Hold the front page."],
      ["transition", "CUT TO:"],
    ]);
    expect(await electronApp.evaluate(() => (globalThis as any).__aiPasteCalls)).toBe(0);

    // Native clipboard:read-rich IPC path reads Electron 45's async clipboard.read() items (RTF + plain text).
    const nativeRead = await electronApp.evaluate(({ clipboard }) => {
      const origRead = clipboard.read;
      const origReadText = clipboard.readText;
      (globalThis as any).__restoreClipboard = () => {
        clipboard.read = origRead;
        clipboard.readText = origReadText;
      };
      const rtfBody = String.raw`{\rtf1\ansi\margl2160\pard\li0 EXT. PIER - DAWN\par\pard\li2880 LEO\par\pard\li1440 Ready?\par}`;
      const plainBody = "EXT. PIER - DAWN\nLEO\nReady?";
      clipboard.read = async () => [{
        types: ['electron application/osclipboard;format="public.rtf"', "text/plain"],
        getType: async (type: string) => new Blob([type.includes("rtf") ? rtfBody : plainBody]),
      }] as any;
      clipboard.readText = async () => plainBody;
      return true;
    });
    expect(nativeRead).toBe(true);
    const rich = await page.evaluate(() => (window as any).desktop.invoke("clipboard:read-rich"));
    expect(rich.rtf).toContain("EXT. PIER - DAWN");
    expect(rich.text).toBe("EXT. PIER - DAWN\nLEO\nReady?");

    // Edit > Paste and Match Style pastes single-line and multi-line text literally into the current element
    // without screenplay parsing or triggering Auto-format.
    const triggerMatchStyle = () => electronApp.evaluate(({ BrowserWindow, Menu }) => {
      const win = BrowserWindow.getAllWindows()[0];
      const edit = Menu.getApplicationMenu()?.items.find((item) => item.label === "Edit");
      const matchStyle = edit?.submenu?.items.find((item) => item.label === "Paste and Match Style");
      if (!win || !matchStyle) return false;
      (matchStyle as any).click(matchStyle, win, {});
      return true;
    });
    await page.evaluate(() => {
      const a = (window as any).__app;
      a.session.edit(() => a.session.doc.load({ titlePage: [], paragraphs: [{ id: "a1", type: "action", runs: [{ text: "Start " }] }] }));
      a.editor.focus();
      a.editor.setSelection({ paragraphId: "a1", offset: 6 }, { paragraphId: "a1", offset: 6 });
    });
    await electronApp.evaluate(({ clipboard }) => { clipboard.readText = async () => "one more word"; });
    expect(await triggerMatchStyle()).toBe(true);
    await expect.poll(() => rows(page)).toEqual([["action", "Start one more word"]]);
    expect(await electronApp.evaluate(() => (globalThis as any).__aiPasteCalls)).toBe(0);

    await electronApp.evaluate(({ clipboard }) => { clipboard.readText = async () => "EXT. PIER - DAWN\nLEO\nReady?"; });
    expect(await triggerMatchStyle()).toBe(true);
    await expect.poll(() => rows(page)).toEqual([["action", "Start one more wordEXT. PIER - DAWN\nLEO\nReady?"]]);
    expect(await electronApp.evaluate(() => (globalThis as any).__aiPasteCalls)).toBe(0);

    await electronApp.evaluate(() => (globalThis as any).__restoreClipboard?.());
  } finally {
    await close(electronApp, page);
  }
});
