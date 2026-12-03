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
