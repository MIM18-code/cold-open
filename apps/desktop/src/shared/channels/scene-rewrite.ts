import type { Paragraph, Script } from "@screenplay/engine";

export const REWRITE = {
  open: "scene-rewrite:open",
  take: "scene-rewrite:take",
  apply: "scene-rewrite:apply",
  result: "scene-rewrite:result",
  close: "scene-rewrite:close",
  closed: "scene-rewrite:closed",
} as const;

export interface RewriteSeed {
  name: string;
  script: Script;
  smartType: Record<string, string[]>;
  original: Paragraph[];
  annotated: string[];
}

export interface RewriteRequest {
  paragraphs: Paragraph[];
  /** The first original paragraph to keep. Null replaces the whole body. */
  resumeAt: string | null;
}
