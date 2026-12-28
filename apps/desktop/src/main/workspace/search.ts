import { decodeScriptFile, parseFdx, parseFountain, plainText, type Script } from "@screenplay/engine";
import { NATIVE_DRAFT_BYTES, SEARCH_TEXT_BYTES } from "../../shared/draft-limits.ts";
import { decodeNative, isNative } from "../../renderer/core/fileformat.ts";
export interface ScriptHit {
    paragraphId: string;
    paragraphIndex: number;
    text: string;
    offset: number;
    type: string;
    heading: string;
}
export function scriptFromBytes(data: Uint8Array): Script {
    if (isNative(data)) {
        if (data.byteLength > NATIVE_DRAFT_BYTES) throw new Error("Search can open Cold Open drafts up to 32 MiB.");
        const { doc } = decodeNative(data);
        try {
            const script = doc.toScript();
            // Pictures and other planning metadata never enter the text budget or the search index.
            if (data.byteLength > SEARCH_TEXT_BYTES) {
                const encoder = new TextEncoder();
                let bytes = 0;
                for (const paragraph of script.paragraphs) {
                    bytes += encoder.encode(plainText(paragraph.runs)).length;
                    if (bytes > SEARCH_TEXT_BYTES) throw new Error("Search supports up to 8 MB of script text.");
                }
            }
            return script;
        }
        finally {
            doc.ydoc.destroy();
        }
    }
    if (data.byteLength > SEARCH_TEXT_BYTES) throw new Error("Search supports script files up to 8 MB.");
    const { text } = decodeScriptFile(data);
    return /<FinalDraft[\s>]/.test(text.slice(0, 3000)) ? parseFdx(text) : parseFountain(text);
}
/** Literal search: no regular expressions, indexing service, recursive folder walk or cloud requests. */
export function searchScript(script: Script, query: string, caseSensitive = false, limit = 100): ScriptHit[] {
    if (typeof query !== "string" || !query.trim() || query.length > 300)
        throw new Error("Search for 1–300 characters.");
    const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), caseSensitive ? "u" : "iu"), hits: ScriptHit[] = [];
    let heading = "Before the first scene";
    for (const [index, p] of script.paragraphs.entries()) {
        const text = plainText(p.runs);
        if (p.type === "sceneHeading")
            heading = text;
        const at = pattern.exec(text)?.index ?? -1;
        if (at >= 0) {
            hits.push({ paragraphId: p.id, paragraphIndex: index, text: text.slice(Math.max(0, at - 60), at + query.length + 120), offset: at, type: p.type, heading });
            if (hits.length >= limit)
                break;
        }
    }
    return hits;
}
