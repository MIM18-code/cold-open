import { z } from "zod/v4";
import { MAX_PARAGRAPH } from "../../shared/channels/ai-apps.ts";

const page = {
  offset: z.number().int().nonnegative().default(0).describe("Number of results to skip. Start at zero, then use nextOffset."),
  limit: z.number().int().min(1).max(100).default(40).describe("Maximum records to return."),
};
const sceneId = z.string().min(1).max(256);
const reason = z.string().trim().min(1).max(300).describe("Brief explanation to show the writer.");
const paragraphId = z.string().min(1).max(256).describe("Paragraph ID returned by read or search in the connected script.");
const line = z.string().max(MAX_PARAGRAPH).refine(text => !/[\r\n\u0000-\u0008\u000b-\u001f\u2028\u2029]/.test(text), "Use a single line.");
export const tools = {
  outline: {
    title: "List scenes",
    description: "Return scene headings, numbers, IDs and paragraph counts in script order. Use a scene ID to read one scene.",
    schema: z.strictObject(page),
  },
  read: {
    title: "Read screenplay text",
    description: "Read the current draft, including unsaved writing. Returns paragraph IDs, types and words. For a long line, pass its paragraphId and nextTextOffset as textOffset to continue. Private notes and planning material are omitted.",
    schema: z.strictObject({
      ...page,
      sceneId: sceneId.optional().describe("Optional scene ID from the outline."),
      paragraphId: paragraphId.optional().describe("Read only this paragraph, with offset zero."),
      textOffset: z.number().int().nonnegative().optional().describe("Continue one long paragraph from its nextTextOffset."),
    }).refine(args => args.paragraphId ? !args.offset : args.textOffset === undefined,
      "Use textOffset with paragraphId. Use offset only when reading multiple paragraphs."),
  },
  search: {
    title: "Find lines in the script",
    description: "Find a literal word or phrase, ignoring case. Returns matching screenplay paragraphs and scene IDs. Long lines include a passage around the first match.",
    schema: z.strictObject({ ...page, query: z.string().trim().min(1).max(256).describe("Text to look for, such as the name of a character.") }),
  },
  focus: {
    title: "Show a line in Cold Open",
    description: "Navigate the connected window to a paragraph. Does not change the script.",
    schema: z.strictObject({ paragraphId }),
  },
  propose_edit: {
    title: "Suggest a replacement line",
    description: "Send a single line to the writer for review. The script only changes if they click Apply in Cold Open. Read the line again if it changed.",
    schema: z.strictObject({
      paragraphId, before: line.describe("Exact full text of the current paragraph."),
      after: line.refine(s => !!s.trim(), "Provide replacement text.").describe("Complete replacement for that paragraph, without a line break."),
      reason,
    }),
  },
  propose_scene_move: {
    title: "Suggest a scene move",
    description: "Ask the writer to move a group of scenes together in script order. Use scene IDs from the outline. The writer reviews the move in Cold Open before anything changes.",
    schema: z.strictObject({
      sceneIds: z.array(sceneId).min(1).max(100),
      beforeSceneId: sceneId.nullable().describe("Place the group before this other scene. Use null for the end of the script."),
      reason,
    }),
  },
};

export type Tool = keyof typeof tools;
export type Request = { [K in Tool]: { name: K; args: z.infer<typeof tools[K]["schema"]> } }[Tool];

/** Validate again at the desktop boundary. A local program need not use our command line. */
export function parseRequest(value: unknown): Request | null {
  if (!value || typeof value !== "object") return null;
  const { name, args } = value as Record<string, unknown>;
  if (typeof name !== "string" || !Object.hasOwn(tools, name)) return null;
  const parsed = tools[name as Tool].schema.safeParse(args);
  return parsed.success ? { name, args: parsed.data } as Request : null;
}
