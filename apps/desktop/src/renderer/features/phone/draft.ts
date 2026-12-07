import { parseFountain, plainText } from "@screenplay/engine";
import type { ProposedElement } from "../../../shared/channels/dictation.ts";
import type { PhoneInbox } from "../../../shared/channels/phone.ts";

export function draftElements(text: string): ProposedElement[] {
  // A phone draft is a passage, so a leading "Title:" is action, not a title page.
  const elements = parseFountain("\n" + text).paragraphs
    .map(p => ({ type: p.type, text: plainText(p.runs), uncertainty: "" }));
  return elements.length ? elements : [{ type: "action", text, uncertainty: "" }];
}

/** Plain action paragraphs for inserting raw spoken text without running an AI formatter. */
export function rawActionElements(text: string): ProposedElement[] {
  const parts = text.replace(/\r\n?/g, "\n").split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
  const lines = parts.length ? parts : [text.trim()].filter(Boolean);
  return lines.map(p => ({ type: "action", text: p, uncertainty: "" }));
}

// Legacy iPhone clients (build 15) send typed Fountain scenes without a format marker. Detect unmistakable
// Fountain syntax so typed writing never blocks on an AI formatter, while natural spoken prose stays unflagged.
const FOUNTAIN_LINE = /^(?:@\S|>(?!>)\s*\S|\.[A-Z0-9]|(?:INT\.?\/EXT|INT|EXT|I\/E)[.\s]\s*\S|EST\.\s*\S|[A-Z][A-Z ]*TO:$)/m;
const FOUNTAIN_PAREN = /^\([^)\n]+\)$/m;
const FOUNTAIN_CUE = /^[A-Z][A-Z0-9 .'-]{1,35}(?:\s*\([^)\n]+\))?\n[^\s]/m;

export function looksLikeFountain(text: string): boolean {
  const normalized = text.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return false;
  if (FOUNTAIN_LINE.test(normalized)) return true;
  if (!FOUNTAIN_PAREN.test(normalized) && !FOUNTAIN_CUE.test(normalized)) return false;
  return draftElements(normalized).some(e => e.type !== "action");
}

export function isFountainDraft(item: Pick<PhoneInbox, "kind" | "text" | "format">): boolean {
  if (item.kind === "draft") return true;
  if (!item.kind.startsWith("scene-")) return false;
  return item.format === "fountain" || looksLikeFountain(item.text);
}
