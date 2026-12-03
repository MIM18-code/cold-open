/**
 * Which "Connect through" address the Phone panel shows: the writer's current choice while it is still offered,
 * otherwise home Wi-Fi. Tailscale only works on an iPhone that has Tailscale, so it is never picked for the writer
 * unless it is the only address.
 */
export function phoneAddress(current: string, addresses: readonly { address: string; tailscale?: boolean }[]): string {
  if (addresses.some(a => a.address === current)) return current;
  return (addresses.find(a => !a.tailscale) ?? addresses[0])?.address ?? "";
}
