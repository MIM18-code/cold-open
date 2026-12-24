export const ACCENT_CHANNELS = {
  get: "theme:accent",
  changed: "theme:accent-changed",
} as const;

export function accentLuminance(hex: string): number {
  const channels = [1, 3, 5].map((index) => parseInt(hex.slice(index, index + 2), 16) / 255)
    .map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
}

const contrastWithWhite = (hex: string): number => 1.05 / (accentLuminance(hex) + 0.05);

/**
 * The colour a filled button uses for this accent, and its text. White is what a Mac shows on every accent but the
 * light ones, so a mid-tone accent is darkened just enough for white to reach 4.5:1. An accent white can't suit
 * (yellow, orange, green) keeps its colour and takes black.
 */
export function accentFill(hex: string): { fill: string; text: "#000000" | "#ffffff" } {
  if (contrastWithWhite(hex) < 3) return { fill: hex, text: "#000000" };
  let fill = hex;
  for (let keep = 0.99; contrastWithWhite(fill) < 4.5; keep -= 0.01) {
    fill = "#" + [1, 3, 5].map((index) => Math.floor(parseInt(hex.slice(index, index + 2), 16) * keep).toString(16).padStart(2, "0")).join("");
  }
  return { fill, text: "#ffffff" };
}

export function normalizeAccent(value: unknown): string | null {
  return typeof value === "string" && /^[\da-f]{8}$/i.test(value) ? `#${value.slice(0, 6)}` : null;
}
