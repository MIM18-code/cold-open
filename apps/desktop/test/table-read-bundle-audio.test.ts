import assert from "node:assert/strict";
import test from "node:test";

import { bytesToBase64, type TableReadBundle } from "../src/renderer/features/table-read/bundle.ts";
import { CHANNELS } from "../src/shared/api.ts";

// platform.ts reads window.desktop once, when it is first imported, so this file has its own process and its own bridge.
let answer = 0, destination: string | null = "/tmp/Read.wav";
const saves: { defaultPath: string }[] = [], written: [string, Uint8Array][] = [];
Object.defineProperty(globalThis, "window", { configurable: true, value: { desktop: { invoke: async (channel: string, ...args: unknown[]) => {
  if (channel === "shell:message-box") return { response: answer };
  if (channel === CHANNELS.saveDialog) { saves.push(args[0] as { defaultPath: string }); return destination; }
  if (channel === CHANNELS.writeFile) written.push(args as [string, Uint8Array]);
  return null;
} }, addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }) } });

test("a bundle's recording can be saved as a file, and Skip or Cancel writes nothing", async () => {
  const { saveBundleAudio } = await import("../src/renderer/features/table-read/bundle-files.ts");
  const wav = Uint8Array.from({ length: 300 }, (_, i) => i % 256);
  const bundle = { rendered: [{ name: "Draft read.wav", mime: "audio/wav", audio: bytesToBase64(wav) }] } as unknown as TableReadBundle;
  await saveBundleAudio(bundle);
  assert.equal(saves[0]!.defaultPath, "Draft read.wav");
  assert.deepEqual(written, [["/tmp/Read.wav", wav]]);
  destination = null; await saveBundleAudio(bundle);
  answer = 1; await saveBundleAudio(bundle);
  assert.equal(saves.length, 2);
  assert.equal(written.length, 1);
});
