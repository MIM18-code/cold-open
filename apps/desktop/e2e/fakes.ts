// Stand-ins for the speech helper and the local model server, so dictation runs end to end with no microphone,
// model or network. The helper speaks `speech-helper serve` (one JSON request per line); the server answers the
// two Ollama endpoints the formatter uses.
import type { ElectronApplication, Page } from "@playwright/test";
import { chmodSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

/** Write an executable fake helper into `folder` that hears `spoken` for every take. Returns its path. */
export function fakeSpeechHelper(folder: string, spoken: string, delayMs = 0): string {
  // Chosen through the Choose dialog in tests; the name does not matter.
  const path = join(folder, "speech-helper");
  writeFileSync(path, `#!${process.execPath}
import { createInterface } from "node:readline";
const reply = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
if (process.argv[2] === "engines") {
  reply({ engines: ["parakeet"] });
  process.exit(0);
}
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.op === "prepare") return reply({ id: request.id, ok: true, loadMs: 1 });
  if (request.op === "transcribe") {
    return setTimeout(() => reply({ id: request.id, ok: true, result: { engine: "fake", text: ${JSON.stringify(spoken)}, words: [], audioSeconds: 1, transcribeMs: 1 } }), ${delayMs});
  }
  reply({ id: request.id, ok: false, error: "unknown op" });
});
`);
  chmodSync(path, 0o755);
  return path;
}

export interface FakeModel {
  endpoint: string;
  close(): Promise<void>;
}

/** An Ollama stand-in whose chat replies are always `proposal`, as the dictation formatter's JSON. */
export async function fakeModelServer(proposal: unknown): Promise<FakeModel> {
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.setHeader("content-type", "application/json");
      if (request.url === "/api/tags") return response.end(JSON.stringify({ models: [{ name: "qwen3.5:4b" }] }));
      if (request.url === "/api/chat") return response.end(JSON.stringify({ message: { content: JSON.stringify(proposal) }, done: true, done_reason: "stop" }));
      response.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise((resolve) => (server.closeAllConnections(), server.close(() => resolve()))),
  };
}

/** A ready voice that speaks silence, and a short script. The lines sent to it are in __readCalls. */
export async function fakeRead(run: { electronApp: ElectronApplication; page: Page }): Promise<void> {
  await run.electronApp.evaluate(({ ipcMain }) => {
    for (const channel of ["table-read:status", "table-read:synthesize", "table-read:cancel"]) ipcMain.removeHandler(channel);
    ipcMain.handle("table-read:status", () => ({ cacheBytes: 0, engines: [{ id: "system", label: "Fake voices", tier: "Test", ready: true,
      available: true, note: "", voices: [{ id: "fake", label: "Fake", language: "en-US" }] }] }));
    const calls: string[] = [];
    (globalThis as any).__readCalls = calls;
    ipcMain.handle("table-read:cancel", () => {});
    ipcMain.handle("table-read:synthesize", (_event, request) => {
      calls.push(request.text);
      const bytes = Buffer.alloc(44 + 48000 * 5);
      bytes.write("RIFF"); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write("WAVEfmt ", 8);
      bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
      bytes.writeUInt32LE(24000, 24); bytes.writeUInt32LE(48000, 28); bytes.writeUInt16LE(2, 32);
      bytes.writeUInt16LE(16, 34); bytes.write("data", 36); bytes.writeUInt32LE(bytes.length - 44, 40);
      return { audio: new Uint8Array(bytes), cached: false };
    });
  });
  await run.page.evaluate(() => {
    const app = (window as any).__app;
    app.session.doc.load({ titlePage: [], paragraphs: [
      { id: "s", sceneId: "s", type: "sceneHeading", runs: [{ text: "INT. KITCHEN" }] },
      { id: "a", type: "action", runs: [{ text: "The door opens." }] },
      { id: "c", type: "character", runs: [{ text: "MAYA" }] },
      { id: "d", type: "dialogue", runs: [{ text: "Stay here." }] },
      { id: "s2", sceneId: "s2", type: "sceneHeading", runs: [{ text: "EXT. ROAD" }] },
      { id: "c2", type: "character", runs: [{ text: "ELI" }] },
      { id: "d2", type: "dialogue", runs: [{ text: "Go now." }] },
    ] });
  });
}
