// Two real processes: the editor and its stdio command on the same throwaway profile. No model or network needed.
import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { close, launch, runCommand } from "./helpers.ts";

function client(userData?: string) {
  const electron = createRequire(import.meta.url)("electron") as string;
  const child = userData
    ? spawn(electron, [join(import.meta.dirname, ".."), `--user-data-dir=${userData}`, "mcp"])
    : spawn(join(import.meta.dirname, "../scripts/cold-open"), ["mcp"], { env: { ...process.env, COLD_OPEN_SOURCE: "1" } });
  let error = "";
  child.stderr.on("data", data => { error += data; });
  const lines = createInterface({ input: child.stdout });
  const waiting = new Map<number, PromiseWithResolvers<string>>();
  lines.on("line", line => {
    const { id } = JSON.parse(line);
    waiting.get(id)?.resolve(line);
    waiting.delete(id);
  });
  lines.on("close", () => {
    for (const request of waiting.values()) request.reject(new Error("The MCP command quit: " + error.slice(-600)));
  });
  let serial = 0;
  async function request(method: string, params: object) {
    const id = ++serial, result = Promise.withResolvers<string>();
    waiting.set(id, result);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    const reply = JSON.parse(await result.promise);
    expect(reply.id).toBe(id);
    expect(reply.error).toBeUndefined();
    return reply.result;
  }
  return {
    async start() {
      await request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      const list = await request("tools/list", {});
      return list.tools.map((tool: { name: string }) => tool.name).sort();
    },
    call(name: string, args = {}) { return request("tools/call", { name: "cold_open_" + name, arguments: args }); },
    async stop() {
      if (child.exitCode !== null) return;
      const exit = once(child, "exit");
      const timer = setTimeout(() => child.kill("SIGKILL"), 6000);
      child.stdin.end();
      const [code] = await exit.finally(() => clearTimeout(timer));
      expect(code, error.slice(-600)).toBe(0);
    },
  };
}

test("the cold-open command starts MCP and lists its tools without sharing a script", async () => {
  test.skip(process.platform !== "darwin", "Mac integration");
  const mcp = client();
  try {
    expect(await mcp.start()).toEqual(["cold_open_focus", "cold_open_outline", "cold_open_propose_edit", "cold_open_propose_scene_move", "cold_open_read", "cold_open_search"]);
  } finally { await mcp.stop(); }
});

// Read-only evaluation for the local connection. Each answer combines the scene order,
// paged text or searches from the real command. The fixture never leaves the test profile.
test("answer ten continuity questions across scenes using only the read tools", async () => {
  test.skip(process.platform !== "darwin", "Mac integration");
  const { page, electronApp, userData } = await launch();
  const mcp = client(userData);
  try {
    const scenes = [
      ["12", "INT. SHED - NIGHT",
        ["action", "A brass key lies on a timetable."], ["character", "NOAH"], ["dialogue", "Last ferry."]],
      ["12A", "EXT. PIER - NIGHT",
        ["character", "MARA"], ["dialogue", "Leave the ferry here."], ["character", "NOAH"], ["dialogue", "The tide is coming in."], ["action", "A gull dives."], ["character", "MARA"], ["dialogue", "Then hurry."], ["character", "NOAH"], ["dialogue", "Not without you."]],
      ["13", "INT. CABIN - DAY",
        ["action", "A blue bag slides under a seat."], ["character", "MARA"], ["dialogue", "Open it at noon."]],
      ["14", "EXT. LANDING - NIGHT",
        ["action", "The brass key snaps."], ["character", "NOAH"], ["dialogue", "Wait for the tide."], ["action", "The ferry pulls away."]],
      ["15", "INT. SHED - NIGHT",
        ["character", "MARA"], ["dialogue", "We missed it."]],
    ] as const;
    const paragraphs = scenes.flatMap(([number, heading, ...rest]) => {
      const sceneId = "s" + number;
      return [
        { id: sceneId, sceneId, sceneNumber: number, type: "sceneHeading", runs: [{ text: heading }] },
        ...rest.map(([type, text], i) => ({ id: sceneId + "-" + i, type, runs: [{ text }] })),
      ];
    });
    await page.evaluate(paragraphs => {
      const { session } = (window as any).__app;
      session.edit(() => session.doc.load({ titlePage: [], paragraphs }));
    }, paragraphs);
    await electronApp.evaluate(({ dialog }) => {
      dialog.showMessageBox = (async () => ({ response: 1 })) as typeof dialog.showMessageBox;
    });
    await runCommand(page, "aiApps.open");
    const panel = page.locator(".ai-apps");
    await expect(panel.locator("pre")).toContainText("--user-data-dir=" + userData);
    await panel.getByRole("button", { name: "Share this script" }).click();
    await expect(panel).toContainText("Waiting for an AI app");
    await mcp.start();

    type Scene = { sceneId: string; heading: string; number: string; paragraphs: number };
    type Line = { type: string; text: string; sceneId: string };
    async function all<T>(name: "outline" | "read" | "search", args: object = {}) {
      const results: T[] = [];
      let offset: number | null = 0;
      do {
        const { structuredContent: reply } = await mcp.call(name, { ...args, limit: 3, offset });
        results.push(...reply.items);
        offset = reply.nextOffset;
      } while (offset !== null);
      return results;
    }
    const outline = await all<Scene>("outline");
    const script = await Promise.all(outline.map(({ sceneId }) => all<Line>("read", { sceneId })));
    const search = async (query: string) => (await all<Line>("search", { query }))
      .map(line => outline.findIndex(s => s.sceneId === line.sceneId));
    const speakers = script.map(lines => lines.filter(l => l.type === "character").map(l => l.text));
    const firstExterior = outline.findIndex(s => s.heading.startsWith("EXT."));
    const bag = (await search("blue bag"))[0]!;
    const gull = script[(await search("gull"))[0]!]!;
    const answers = [
      speakers[(await search("brass key"))[0]! + 1]![0],
      outline.toSorted((a, b) => b.paragraphs - a.paragraphs)[0]!.number,
      speakers[firstExterior]!.at(-1),
      new Set((await all<Line>("search", { query: "ferry" })).filter(l => l.type !== "sceneHeading").map(l => l.sceneId)).size,
      script[bag]!.findLast(l => l.type === "dialogue")!.text,
      outline[(await search("brass key snaps"))[0]! - 1]!.number,
      gull.slice(0, gull.findIndex(line => line.type === "action" && line.text.includes("gull"))).findLast(l => l.type === "character")!.text,
      script.flatMap((lines, i) => outline[i]!.heading.endsWith("NIGHT")
        ? lines.filter((line, j) => line.type === "dialogue" && lines[j - 1]?.text === "MARA") : []).length,
      speakers[(await search("tide")).at(-1)!]![0],
      outline[speakers.findIndex(s => new Set(s).size === 2) + 1]!.heading,
    ].map(String);
    const xml = readFileSync(join(import.meta.dirname, "fixtures/ai-apps.xml"), "utf8");
    const expected = await page.evaluate(source => Array.from(new DOMParser().parseFromString(source, "application/xml")
      .querySelectorAll("qa_pair > answer"), element => element.textContent), xml);
    expect(answers).toEqual(expected);
  } finally { await mcp.stop().finally(() => close(electronApp, page)); }
});

test("a writer approves one live script, reviews edits, can undo and revokes access by switching scripts", async () => {
  test.skip(process.platform !== "darwin", "Mac integration");
  const { page, electronApp, userData } = await launch();
  const mcp = client(userData);
  try {
    await electronApp.evaluate(({ dialog }) => {
      let attempts = 0;
      dialog.showMessageBox = (async () => ({ response: attempts++ === 0 ? 0 : 1 })) as typeof dialog.showMessageBox;
    });
    await page.evaluate(() => {
      const app = (window as any).__app;
      app.session.edit(() => app.session.doc.load({ titlePage: [], paragraphs: [
        { id: "hall", type: "sceneHeading", runs: [{ text: "INT. HALL - DAY" }] },
        { id: "ida", type: "character", runs: [{ text: "IDA" }] },
        { id: "line", type: "dialogue", runs: [{ text: "Sit down ", italic: true }, { text: "and eat." }] },
        { id: "notes", type: "note", runs: [{ text: "Secret scene notes." }] },
      ] }));
    });
    const read = () => page.evaluate(() => (window as any).__app.session.doc.paragraph("line").runs.map((r: any) => r.text).join(""));
    expect(await mcp.start()).toEqual(["cold_open_focus", "cold_open_outline", "cold_open_propose_edit", "cold_open_propose_scene_move", "cold_open_read", "cold_open_search"]);
    expect((await mcp.call("read")).isError).toBe(true);
    await runCommand(page, "aiApps.open");
    const panel = page.locator(".ai-apps");
    await expect(panel.locator("pre")).toContainText("cold-open");
    await panel.getByRole("button", { name: "Share this script" }).click();
    await expect(panel).toContainText("Waiting for an AI app");
    expect((await mcp.call("read")).isError).toBe(true);
    const outline = (await mcp.call("outline")).structuredContent;
    expect(outline.items[0].heading).toBe("INT. HALL - DAY");
    await expect(panel).toContainText("An AI app is connected");
    const result = await mcp.call("read", { sceneId: outline.items[0].sceneId });
    expect(result.structuredContent.total).toBe(3);
    expect(JSON.stringify(result)).not.toContain("Secret");
    const found = (await mcp.call("search", { query: "sit down" })).structuredContent.items[0];
    const paragraphId = found.paragraphId;
    await mcp.call("focus", { paragraphId });
    await expect.poll(() => page.evaluate(() => (window as any).__app.editor.currentParagraphId())).toBe(paragraphId);
    const proposal = { paragraphId, before: found.text, after: "Sit down and rest.", reason: "A quieter invitation." };
    expect((await mcp.call("propose_edit", proposal)).structuredContent.status).toBe("awaiting_writer");
    await expect(panel).toContainText(proposal.reason);
    expect(await read()).toBe(proposal.before);
    await panel.getByRole("button", { name: "Dismiss" }).click();
    expect(await read()).toBe(proposal.before);
    await mcp.call("propose_edit", proposal);
    await panel.getByRole("button", { name: "Apply edit" }).click();
    await expect.poll(read).toBe(proposal.after);
    expect(await page.evaluate(() => (window as any).__app.session.doc.paragraph("line").runs[0].italic)).toBe(true);
    await page.evaluate(() => (window as any).__app.editor.focus());
    await page.keyboard.press("Meta+z");
    await expect.poll(read).toBe(proposal.before);
    await mcp.call("propose_edit", proposal);
    await page.evaluate(() => (window as any).__app.editor.replaceText("line", 0, 3, "Come"));
    await expect(panel.getByRole("button", { name: "Apply edit" })).toBeDisabled();
    await panel.getByRole("button", { name: "Stop sharing" }).click();
    await expect(panel).toContainText("Sharing is off");
    expect((await mcp.call("read")).isError).toBe(true);
    await panel.getByRole("button", { name: "Share this script" }).click();
    await expect(panel).toContainText("Waiting for an AI app");
    expect((await mcp.call("read")).structuredContent.total).toBe(3);
    await page.evaluate(() => {
      const app = (window as any).__app;
      app.setSession(app.session.constructor.untitled());
    });
    await expect(panel).toContainText("Sharing is off");
    expect((await mcp.call("read")).isError).toBe(true);
  } finally { await mcp.stop().finally(() => close(electronApp, page)); }
});

test("a scene proposal stays local until approved, rejects a stale draft, and undoes in one step", async () => {
  test.skip(process.platform !== "darwin", "Mac integration");
  const { page, electronApp, userData } = await launch();
  const mcp = client(userData);
  try {
    await electronApp.evaluate(({ dialog }) => {
      dialog.showMessageBox = (async () => ({ response: 1 })) as typeof dialog.showMessageBox;
    });
    await page.evaluate(() => {
      const app = (window as any).__app;
      const scene = (id: string) => [
        { id, sceneId: id, type: "sceneHeading", runs: [{ text: id === "HOUSE" ? "INT. CAR - DAY" : "INT. " + id + " - DAY" }] },
        { id: "line-" + id, type: "action", runs: [{ text: "Silence." }] },
      ];
      app.session.edit(() => app.session.doc.load({ titlePage: [], paragraphs: [
        { id: "one", type: "section", depth: 1, runs: [{ text: "Private first act" }] },
        ...scene("CAR"), ...scene("HOUSE"),
        { id: "two", type: "section", depth: 1, runs: [{ text: "Private second act" }] },
        ...scene("DOCK"), ...scene("BOAT"),
      ] }));
    });
    await mcp.start();
    await runCommand(page, "aiApps.open");
    const panel = page.locator(".ai-apps");
    await panel.getByRole("button", { name: "Share this script" }).click();
    await expect(panel).toContainText("Waiting for an AI app");
    const order = async () => {
      const result = await mcp.call("outline");
      expect(JSON.stringify(result)).not.toContain("Private");
      return result.structuredContent.items.map((s: { sceneId: string }) => s.sceneId);
    };
    const original = ["CAR", "HOUSE", "DOCK", "BOAT"];
    expect(await order()).toEqual(original);
    const noChange = await mcp.call("propose_scene_move", { sceneIds: ["CAR"], beforeSceneId: "HOUSE", reason: "Keep the opening." });
    expect(noChange.isError).toBe(true);
    expect(JSON.stringify(noChange)).toContain("already in that position");
    const propose = () => mcp.call("propose_scene_move", { sceneIds: ["BOAT", "DOCK"], beforeSceneId: "CAR", reason: "Open on the water." });
    expect((await propose()).structuredContent).toEqual({ status: "awaiting_writer" });
    await expect(panel).toContainText("Open on the water.");
    await expect(panel).toContainText("Before scene 1 · INT. CAR - DAY");
    await expect(panel.locator("ol li")).toHaveText(["3 · INT. DOCK - DAY", "4 · INT. BOAT - DAY"]);
    const apply = panel.getByRole("button", { name: "Move scenes" });
    await expect(apply).toBeEnabled();
    expect(await order()).toEqual(original);
    expect((await propose()).isError).toBe(true);
    await page.evaluate(() => (window as any).__app.editor.replaceText("line-CAR", 0, 7, "Rain"));
    await expect(apply).toBeDisabled();
    await panel.getByRole("button", { name: "Dismiss" }).click();
    await runCommand(page, "trackChanges.open");
    await page.getByLabel("Your name for co-writing and changes").fill("Mira");
    await page.getByRole("checkbox", { name: "Track changes", exact: true }).check();
    await runCommand(page, "aiApps.open");
    expect((await propose()).structuredContent).toEqual({ status: "awaiting_writer" });
    await apply.click();
    await expect.poll(order).toEqual(["DOCK", "BOAT", "CAR", "HOUSE"]);
    await runCommand(page, "trackChanges.open");
    await expect(page.locator(".track-entry strong")).toHaveText("Approved by Mira");
    await expect(page.locator(".track-entry")).toContainText("Suggested via AI Apps");
    await page.evaluate(() => (window as any).__app.editor.focus());
    await page.keyboard.press("Meta+z");
    await expect.poll(order).toEqual(original);
    expect((await mcp.call("search", { query: "Rain" })).structuredContent.total).toBe(1);
  } finally { await mcp.stop().finally(() => close(electronApp, page)); }
});
