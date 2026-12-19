import assert from "node:assert/strict";
import { test } from "node:test";

import { approvalKey, destinationName, isLoopbackAddress, sendTo, staysOnMac } from "../src/renderer/features/assistant/provider.ts";

test("only Ollama at a loopback address counts as this Mac", () => {
  for (const endpoint of [undefined, "", "  ", "http://127.0.0.1:11434", "http://localhost:11434/", "http://LOCALHOST:8080", "http://127.4.5.6:11434", "http://[::1]:11434"]) {
    assert.equal(isLoopbackAddress(endpoint), true, String(endpoint));
    assert.equal(staysOnMac("ollama", endpoint), true, String(endpoint));
  }
  for (const endpoint of ["http://192.168.1.20:11434", "http://ollama.example.com", "http://localhost.example.com:11434", "http://127.0.0.1.example.com", "http://[::2]:11434", "http://0.0.0.0:11434", "not a url"]) {
    assert.equal(isLoopbackAddress(endpoint), false, endpoint);
    assert.equal(staysOnMac("ollama", endpoint), false, endpoint);
  }
  assert.equal(staysOnMac("chatgpt", "http://127.0.0.1:11434"), false);
});

test("approval for Ollama off this Mac names the host and is kept per host", () => {
  assert.equal(destinationName("ollama", "http://192.168.1.20:11434"), "Ollama at 192.168.1.20");
  assert.equal(destinationName("anthropic", "http://192.168.1.20:11434"), "Claude");
  assert.equal(approvalKey("ollama", "http://192.168.1.20:11434"), "ollama@192.168.1.20");
  assert.notEqual(approvalKey("ollama", "http://192.168.1.20:11434"), approvalKey("ollama", "http://10.0.0.5:11434"));
  assert.equal(approvalKey("openai", ""), "openai");
});

test("a request names the Ollama address it was approved for, and only for Ollama", () => {
  assert.deepEqual(sendTo("ollama", " http://192.168.1.20:11434 "), { provider: "ollama", ollamaEndpoint: "http://192.168.1.20:11434" });
  assert.deepEqual(sendTo("ollama", ""), { provider: "ollama", ollamaEndpoint: "http://127.0.0.1:11434" });
  assert.deepEqual(sendTo("anthropic", "http://192.168.1.20:11434"), { provider: "anthropic" });
});
