const PHYSICAL_INTERFACE = /^(?:en(\d+)|(?:eth|wlan|enp|wlp)\d)/i;
const VIRTUAL_INTERFACE = /^(?:bridge|vmenet|utun|awdl|docker|llw|vmnet|anpi|ap|p2p|tun|tap|veth|br-|virbr|vboxnet)/i;

export function isPhysicalInterface(name?: string): boolean {
  return !!name && PHYSICAL_INTERFACE.test(name);
}

export function isVirtualInterface(name?: string): boolean {
  return !!name && VIRTUAL_INTERFACE.test(name);
}

/**
 * Which "Connect through" address the Phone panel shows: the writer's current choice while it is still offered,
 * otherwise physical home Wi-Fi/Ethernet (en0, en1, ...) over virtual bridges/tunnels (bridge*, vmenet*, utun*,
 * awdl*, docker*, llw*). Tailscale only works on an iPhone that has Tailscale, so it is never picked for the writer
 * unless it is the only address.
 */
export function phoneAddress(current: string, addresses: readonly { address: string; name?: string; tailscale?: boolean }[]): string {
  if (addresses.some(a => a.address === current)) return current;
  const local = addresses.filter(a => !a.tailscale);
  const preferred = local.find(a => isPhysicalInterface(a.name))
    ?? local.find(a => !isVirtualInterface(a.name))
    ?? local[0]
    ?? addresses[0];
  return preferred?.address ?? "";
}

/**
 * What the Connect through menu calls an address. Tailscale keeps its own name; a local address reads as the home
 * network, with its interface name only when the Mac is on more than one, so "en0" alone never has to mean Wi-Fi.
 */
export function phoneAddressLabel(entry: { address: string; name: string; tailscale?: boolean },
  addresses: readonly { address: string; tailscale?: boolean }[]): string {
  if (entry.tailscale) return entry.name;
  const local = addresses.filter(a => !a.tailscale).length;
  return local > 1 ? `Home network · ${entry.address} (${entry.name})` : `Home network · ${entry.address}`;
}
