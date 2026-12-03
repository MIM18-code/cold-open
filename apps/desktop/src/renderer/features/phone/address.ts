/**
 * Which "Connect through" address the Phone panel shows: the writer's current choice while it is still offered,
 * otherwise home Wi-Fi. Tailscale only works on an iPhone that has Tailscale, so it is never picked for the writer
 * unless it is the only address.
 */
export function phoneAddress(current: string, addresses: readonly { address: string; tailscale?: boolean }[]): string {
  if (addresses.some(a => a.address === current)) return current;
  return (addresses.find(a => !a.tailscale) ?? addresses[0])?.address ?? "";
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
