/** Import-only files never become a document's save path, even when opened from Finder. */
export const EDITOR_IMPORTS = ["highland", "fadein", "osf", "celtx"] as const;

export function editorFormat(path: string) {
  const dot = path.lastIndexOf(".");
  if (dot < 0) return;
  const suffix = path.slice(dot + 1).toLowerCase();
  return EDITOR_IMPORTS.find(ext => suffix === ext);
}

export function importOnly(path: string): boolean {
  return /\.pdf$/i.test(path) || !!editorFormat(path);
}
