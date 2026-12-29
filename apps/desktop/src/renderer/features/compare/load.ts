// Read a file of any supported format into a plain script, without opening it as a document.
import { decodeScriptFile, parseFdx, parseFountain, type Script } from "@screenplay/engine";

import { NATIVE_EXTENSION, type OpenedFile } from "../../../shared/api.ts";
import { decodeNative, isNative } from "../../core/fileformat.ts";
import { proposals, type Proposal } from "./tracked.ts";

export interface Draft {
  name: string;
  script: Script;
  /** Absent for exchange files. An empty list means a native draft has no pending edits. */
  pending?: Proposal[];
}

export function nativeDraft(data: Uint8Array, name: string, includeEdits = true): Draft {
  const { doc } = decodeNative(data);
  try { return { name, script: doc.toScript(), pending: includeEdits ? proposals(doc) : undefined }; }
  finally { doc.ydoc.destroy(); }
}

export function draftFromFile(file: OpenedFile, includeEdits = true): Draft {
  if (isNative(file.data) || file.name.toLowerCase().endsWith(`.${NATIVE_EXTENSION}`)) {
    return nativeDraft(file.data, file.name, includeEdits);
  }
  const { text } = decodeScriptFile(file.data);
  const fdx = /\.fdx$/i.test(file.name) || /<FinalDraft[\s>]/.test(text.slice(0, 400));
  return { name: file.name, script: fdx ? parseFdx(text) : parseFountain(text) };
}

export const scriptFromFile = (file: OpenedFile): Script => draftFromFile(file, false).script;
