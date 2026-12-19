// The open reference script: a plain Script parsed from the file's bytes, with only the file's name kept beside it.
// No path, no document session, no file grant and no co-writing link, so nothing can save it or share it. Close
// drops it. It stays while the writer switches to another panel, and belongs to this window only.
import type { Script } from "@screenplay/engine";

import { CHANNELS, MAX_READ_ONLY_OPEN_BYTES, type OpenedFile } from "../../../shared/api.ts";
import { errorMessage } from "../../core/errors.ts";
import { desktop } from "../../core/platform.ts";
import { scriptFromFile } from "../compare/load.ts";
import { REFERENCE_FILTERS, isReferenceFileName, sceneEntries, type SceneEntry } from "./model.ts";

export interface Reference {
  name: string;
  script: Script;
  scenes: SceneEntry[];
}

interface State {
  reference: Reference | null;
  error: string;
  /** An open in progress: what to say about it ("Opening Pier.fountain…"), or null. */
  loading: string | null;
  /** Where the writer was in the text, kept while the panel shows something else. */
  scrollTop: number;
  /** The scene the jump menu shows, an index into `reference.scenes`. */
  scene: number;
  /** After a jump: the scroll position it left, which keeps `scene` until the writer scrolls away from it. */
  pinnedTop: number | null;
}

const PLACE = { scrollTop: 0, scene: 0, pinnedTop: null };
let state: State = { reference: null, error: "", loading: null, ...PLACE };
const listeners = new Set<() => void>();

function set(next: Partial<State>): void {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

export const referenceStore = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  get: (): State => state,
  rememberScroll(top: number): void { state = { ...state, scrollTop: top }; },
  /** The scene the menu shows; `pinnedTop` after a jump, null when the scroll position decided it. */
  showScene(scene: number, pinnedTop: number | null): void {
    if (state.scene !== scene || state.pinnedTop !== pinnedTop) set({ scene, pinnedTop });
  },
};

/**
 * Each open (dialog or drop) takes a number; Close and every newer open move it on. A read that finishes after
 * that is dropped, so a slow file can't bring a reference back after Close or replace a newer one.
 */
let loadToken = 0;

function load(token: number, name: string, data: Uint8Array): void {
  if (token !== loadToken) return;
  // scriptFromFile reads the path only to tell formats apart; a bare name does the same.
  const script = scriptFromFile({ path: name, name, data });
  set({ reference: { name, script, scenes: sceneEntries(script) }, error: "", ...PLACE });
}

function failed(token: number, message: string): void {
  if (token === loadToken) set({ error: message });
}

function done(token: number): void {
  if (token === loadToken) set({ loading: null });
}

/** Pick a script in the open dialog. Returns true if a file was opened. */
export async function chooseReference(): Promise<boolean> {
  if (state.loading) return false;
  const token = ++loadToken;
  set({ error: "" });
  try {
    const [file] = await desktop.invoke<OpenedFile[]>(CHANNELS.openDialog, { title: "Open a reference script", filters: REFERENCE_FILTERS, readOnly: true });
    if (!file) return false;
    load(token, file.name, file.data);
    return token === loadToken;
  } catch (error) {
    const detail = errorMessage(error);
    failed(token, /too large to be a script/i.test(detail) ? detail : `Couldn't read that file: ${detail}`);
    return false;
  } finally {
    done(token);
  }
}

/** A file dropped on the panel, read in the page from the drop itself. */
export async function dropReference(file: File): Promise<void> {
  if (state.loading) return;
  if (!isReferenceFileName(file.name)) {
    set({ error: `${file.name} isn't a script. Drop an .fdx, .fountain, .screenplay, .spmd or .txt file.` });
    return;
  }
  if (file.size > MAX_READ_ONLY_OPEN_BYTES) {
    set({ error: `${file.name} is larger than ${MAX_READ_ONLY_OPEN_BYTES / 1024 / 1024} MB, too large to be a script.` });
    return;
  }
  const token = ++loadToken;
  set({ loading: `Opening ${file.name}…`, error: "" });
  try {
    load(token, file.name, new Uint8Array(await file.arrayBuffer()));
  } catch (error) {
    failed(token, `Couldn't read ${file.name}: ${errorMessage(error)}`);
  } finally {
    done(token);
  }
}

/** Stop waiting for an open in progress; whatever it reads is dropped. The reference already open stays. */
export function cancelReference(): void {
  loadToken++;
  set({ loading: null });
}

export function clearReferenceError(): void {
  if (state.error) set({ error: "" });
}

export function closeReference(): void {
  loadToken++;
  set({ reference: null, error: "", loading: null, ...PLACE });
}
