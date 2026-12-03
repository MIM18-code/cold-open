import assert from "node:assert/strict";
import test from "node:test";
import { phoneAddress } from "../src/renderer/features/phone/address.ts";

const tail = { address: "100.64.0.1", tailscale: true }, lan = { address: "192.168.1.20" };

test("the Phone panel defaults to home Wi-Fi even when Tailscale is listed first", () => {
  assert.equal(phoneAddress("", [tail, lan]), lan.address);
  assert.equal(phoneAddress(tail.address, [tail, lan]), tail.address, "a writer's own Tailscale choice stays");
  assert.equal(phoneAddress(tail.address, [lan]), lan.address, "a stopped Tailscale drops back to Wi-Fi");
  assert.equal(phoneAddress("", [tail]), tail.address, "Tailscale when it's all there is");
  assert.equal(phoneAddress("", []), "");
});

test("Connect through names the local choice as the home network, not by its interface", async () => {
  const { phoneAddressLabel } = await import("../src/renderer/features/phone/address.ts");
  const tailscale = { address: "100.64.0.1", name: "Tailscale · works away from home", tailscale: true as const };
  const wifi = { address: "192.168.1.20", name: "en0" }, ethernet = { address: "10.0.0.5", name: "en7" };
  assert.equal(phoneAddressLabel(wifi, [tailscale, wifi]), "Home network · 192.168.1.20");
  assert.equal(phoneAddressLabel(tailscale, [tailscale, wifi]), "Tailscale · works away from home");
  assert.equal(phoneAddressLabel(ethernet, [wifi, ethernet]), "Home network · 10.0.0.5 (en7)", "two local networks stay apart");
});
