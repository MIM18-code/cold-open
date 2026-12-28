// Read a file of any supported format into a plain script, without opening it as a document.
import { decodeScriptFile, parseFdx, parseFountain, type Script } from "@screenplay/engine";

import { NATIVE_EXTENSION, type OpenedFile } from "../../../shared/api.ts";
import { decodeNative, isNative } from "../../core/fileformat.ts";

export function scriptFromFile(file: OpenedFile): Script {
  if (isNative(file.data) || file.name.toLowerCase().endsWith(`.${NATIVE_EXTENSION}`)) {
    const { doc } = decodeNative(file.data);
    try { return doc.toScript(); } finally { doc.ydoc.destroy(); }
  }
  const { text } = decodeScriptFile(file.data);
  if (/\.fdx$/i.test(file.name) || /<FinalDraft[\s>]/.test(text.slice(0, 400))) return parseFdx(text);
  return parseFountain(text);
}
