// The writer's own templates: .screenplay files in userData/Templates, named by the writer.
export const TEMPLATES = {
  list: "templates:list", read: "templates:read", save: "templates:save", rename: "templates:rename", remove: "templates:remove",
} as const;

export interface TemplateEntry {
  name: string;
  /** The file is there but is not a readable screenplay. It can still be renamed or deleted. */
  damaged?: true;
}

/** "exists": another template already has that name, and nothing was written. */
export type TemplateWrite = "saved" | "exists";

export const TEMPLATE_BYTES = 32 * 1024 * 1024;
const NAME_LENGTH = 80;
/** With the extension and a temporary suffix, a name must fit the 255 bytes a file name can have. */
const NAME_BYTES = 180;

/**
 * A template name as it is stored, or an error the writer can act on. The name is also the file name, so it takes no
 * separators, no characters Windows refuses, no control or text-direction characters, and cannot start with a dot.
 */
export function templateName(value: unknown): string {
  if (typeof value !== "string") throw new Error("Give the template a name.");
  const name = value.normalize("NFC").trim();
  if (!name) throw new Error("Give the template a name.");
  if (name.length > NAME_LENGTH || new TextEncoder().encode(name).length > NAME_BYTES) throw new Error("Use a shorter template name.");
  if (/[/\\:*?"<>|]/.test(name)) throw new Error('A template name can’t contain / \\ : * ? " < > or |.');
  if (/[\p{Cc}\p{Cs}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(name) || /^\.|\.$/.test(name)
    || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name)) throw new Error("That name can’t be used for a template.");
  return name;
}

const OWN = "my:";

/** How a new window is told which of the writer's templates to start from, next to the built-in template IDs. */
export const ownTemplateRef = (name: string): string => OWN + name;

/** The template name in a reference from ownTemplateRef, or null for anything else. */
export function ownTemplateName(ref: unknown): string | null {
  if (typeof ref !== "string" || !ref.startsWith(OWN)) return null;
  try { return templateName(ref.slice(OWN.length)); } catch { return null; }
}
