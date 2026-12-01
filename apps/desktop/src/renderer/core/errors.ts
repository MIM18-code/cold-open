// The text of a caught error, for toasts, alerts and status lines. `String(error)` would show "Error: …";
// the preload bridge already strips Electron's "Error invoking remote method" wrapper from main-process errors.
export function errorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/^(?:[A-Za-z]*Error: )+/, "").trim() || "Something went wrong.";
}
