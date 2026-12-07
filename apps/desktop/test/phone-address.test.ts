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

test("lanAddresses and phoneAddress prefer physical Wi-Fi/Ethernet interfaces over virtual bridges and tunnels", async () => {
  const { lanAddresses } = await import("../src/main/phone/server.ts");
  const iface = (address: string) => [{ address, netmask: "255.255.255.0", family: "IPv4" as const, mac: "00:00:00:00:00:00", internal: false, cidr: `${address}/24` }];
  const listed = lanAddresses({
    bridge100: iface("192.168.64.1"),
    vmenet0: iface("192.168.65.1"),
    utun4: iface("10.8.0.2"),
    awdl0: iface("10.1.0.2"),
    docker0: iface("172.17.0.1"),
    llw0: iface("10.2.0.2"),
    en7: iface("10.0.0.9"),
    en0: iface("192.168.1.20"),
    en1: iface("192.168.1.21"),
  });
  assert.deepEqual(listed.slice(0, 3).map(a => a.name), ["en0", "en1", "en7"]);
  assert.equal(phoneAddress("", [
    { address: "100.64.0.1", name: "Tailscale", tailscale: true },
    { address: "192.168.64.1", name: "bridge100" },
    { address: "192.168.65.1", name: "vmenet0" },
    { address: "10.8.0.2", name: "utun4" },
    { address: "192.168.1.20", name: "en0" },
  ]), "192.168.1.20");
  assert.equal(phoneAddress("", [
    { address: "192.168.64.1", name: "bridge100" },
    { address: "10.0.0.5", name: "custom0" },
  ]), "10.0.0.5", "non-virtual interface beats virtual bridge");
  assert.equal(phoneAddress("", [
    { address: "192.168.64.1", name: "bridge100" },
  ]), "192.168.64.1", "falls back to virtual bridge if it is the only local address");
});
