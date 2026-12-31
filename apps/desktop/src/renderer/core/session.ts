// One open document: the collaborative ScreenplayDoc, where it lives on disk, whether it has unsaved changes,
// and undo. Every local edit goes through edit() so undo tracks it and sync can tell local changes from remote.
import {
  type MoveKnowledge, type Script, type StructuralMoveConflict, type Unwanted, newMoves, placeTyping, strandedByMove,
  refreshStrandedMoves, strandedMoveRange, ScreenplayDoc, ScriptUndoManager, newId, resolveSceneNumberConflicts, sceneNumbersLocked, templateScript, type TemplateId,
} from "@screenplay/engine";
import * as Y from "yjs";
import { withdrawCopies, type WithdrawnMove } from "./scene-copies.ts";

export type SourceFormat = "screenplay" | "fdx" | "fountain";

/** Transaction origin for edits made in this window. Remote sync updates use their own origins and are not undoable. */
export const LOCAL_ORIGIN = Symbol("local");
const FOLLOW_UP = Symbol("follow-up");
const WHOLE_DRAFT = Symbol("whole-draft");

/** Transaction origin for the renumbering after a merge: synced to every co-writer, and not an edit Undo takes back. */
export const SCENE_NUMBERS_ORIGIN = Symbol("scene-numbers");

/** Transaction origin for text that goes where a co-writer moved the lines it was typed in: not an edit by the writer. */
const FOLLOW_MOVE = Symbol("follow-move");

/** Metadata key for the ID that names a script's stores on this Mac: Draft History, the phone inbox, quick notes. */
export const HISTORY_ID_KEY = "history.documentId";

/** A history ID as the main process accepts it, or null. */
export function validHistoryId(value: unknown): string | null {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{12,80}$/.test(value) ? value : null;
}

/** The last part of a path, for messages. */
export const fileName = (path: string): string => path.split("/").pop() || path;

/** Thrown by DocumentSession.edit while the document is read-only (a read-only co-writing invite). */
export class ReadOnlyError extends Error {
  constructor(message = "This script is read-only.") {
    super(message);
    this.name = "ReadOnlyError";
  }
}

type Listener = () => void;

export class DocumentSession {
  readonly id = newId();
  readonly doc: ScreenplayDoc;
  readonly undo: ScriptUndoManager;
  /** Where the document was opened from or last saved to, and in which format. Null while untitled. */
  path: string | null;
  /** Fingerprint of the last version opened or saved at path. */
  fileHash: string | null = null;
  format: SourceFormat;
  name: string;
  dirty = false;
  /** Losses accepted by the last successful Save to this file. Export never changes them. */
  exchangeSave?: { path: string; format: SourceFormat; approved: readonly string[]; copy?: string | undefined };
  /**
   * Local edits are refused: a read-only co-writing invite, where changes could never be shared. Remote updates
   * still apply. Change it with setReadOnly so onState listeners hear about it.
   */
  readOnly = false;
  /** The path of the file this window is opening, while it is read and parsed. Edits wait for it (see setOpening). */
  opening: string | null = null;
  /** Bumped on every document change; cheap to compare in React. */
  version = 0;
  /** The version after the last change made in this window, not by a co-writer. */
  ownVersion = 0;
  /** The crash-recovery copy this document was restored from; removed once the document is saved or discarded. */
  recoveredFrom: string | null = null;
  /** Made from a template just now: the editor starts where the writing does, not on the template's first act title. */
  fromTemplate = false;
  moveConflicts: StructuralMoveConflict[] = [];
  /** The part of a co-writer's change that the file lacked when it was opened or last saved (ScreenplayDoc.gap). */
  fileGap: string | null;
  /** Called when a co-writer's move has arrived and what this writer typed at that moment is in its new place. */
  readonly moveFollowers = new Set<(typing: readonly MoveKnowledge[], unwanted: readonly Unwanted[], withdrawn: WithdrawnMove[]) => void>();
  /** Whether co-writers' moves have arrived and are not followed yet. */
  movesArrived = false;
  /** Whether this writer's text is being put where those moves took the text around it. */
  isFollowingMoves = false;
  /**
   * The ID that names this script's stores on this Mac, fixed for the life of the session: the one its file
   * carried when the session was made (decodeNative), or one this window made later (historyId() in the history
   * feature). The copy in the document's metadata is synced, so a co-writer, or anyone who can write the sync
   * folder, can change it. Following that copy would file this script's snapshots under another script's history.
   */
  historyId: string | null;
  private startingFollowUp = false;
  private cachedScript?: { version: number; script: Script };
  private sceneNumbersTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly listeners = new Set<Listener>();
  private readonly stateListeners = new Set<Listener>();

  constructor(doc: ScreenplayDoc, options: { path?: string | null; format?: SourceFormat; name?: string; historyId?: string | null } = {}) {
    this.doc = doc;
    this.path = options.path ?? null;
    this.format = options.format ?? "screenplay";
    this.name = options.name ?? "Untitled";
    this.fileGap = doc.gap;
    this.historyId = options.historyId !== undefined ? options.historyId : validHistoryId(doc.meta.get(HISTORY_ID_KEY));
    // Only edits made through edit() are undoable; updates from sync or files arrive with other origins.
    this.undo = new ScriptUndoManager(doc, { trackedOrigins: new Set([LOCAL_ORIGIN]), captureTimeout: 600 });
    // Observers run after the edit. Join their marks and review data to its Undo step even if a slow
    // listener took longer than the capture timeout. The two updates must travel together through Undo.
    this.undo.captureTransaction = transaction => {
      if (this.isFollowUp(transaction) && this.undo.undoStack.length) this.undo.lastChange = Date.now();
      return true;
    };
    doc.ydoc.on("beforeObserverCalls", this.observeMoves);
    doc.ydoc.on("afterAllTransactions", this.followMoves);
    doc.ydoc.on("update", (_update, origin, _doc, { local }) => {
      this.version++;
      if (local) this.ownVersion = this.version;
      if (!this.dirty) {
        this.dirty = true;
        this.emitState();
      }
      for (const listener of this.listeners) listener();
      // Two writers can add a scene in the same locked gap while apart, and both get 12A. Once their documents
      // meet, give the second one the next free number here, after the update settles.
      if (origin !== LOCAL_ORIGIN && origin !== SCENE_NUMBERS_ORIGIN) this.queueSceneNumberCheck();
    });
  }

  private observeMoves = (transaction: Y.Transaction): void => {
    // Text that is about to go to its place can be in the right line, but after another letter.
    if (this.moveConflicts.length && (this.readOnly || !this.movesArrived)) this.moveConflicts = refreshStrandedMoves(this.doc, this.moveConflicts, transaction);
    if (transaction.local) return;
    const conflicts = strandedByMove(this.doc, transaction, this.undo.unwanted);
    // A third writer's cut can arrive separately, after the two moves.
    const cutInCopies = this.doc.sceneCopies.size && transaction.deleteSet.clients.size && (transaction.changed as Map<unknown, unknown>).has(this.doc.body);
    if (!cutInCopies && !conflicts.length && !newMoves(this.doc, transaction).length) return;
    this.movesArrived = true;
    this.moveConflicts = [...this.moveConflicts, ...conflicts];
  };

  /** What this writer typed and its tracked changes go along with what co-writers just moved. */
  private followMoves = (): void => {
    // Part of the script is missing, perhaps the place this text goes to. The rest of it brings another transaction.
    if (this.doc.isWaiting) return;
    const isDue = this.movesArrived && !this.readOnly;
    this.movesArrived = false;
    if (!isDue) return;
    this.isFollowingMoves = true;
    try {
      this.doc.ydoc.transact(() => {
        this.undo.followMarks();
        this.undo.bringBack();
        const unwanted = this.undo.unwanted.splice(0), withdrawn = withdrawCopies(this, unwanted);
        const typing = placeTyping(this.doc, this.moveConflicts, unwanted);
        for (const follow of this.moveFollowers) follow(typing, unwanted, withdrawn);
      }, FOLLOW_MOVE);
    } finally { this.isFollowingMoves = false; }
  };

  leaveMoveText(id: string): void {
    this.moveConflicts = this.moveConflicts.filter(conflict => conflict.id !== id);
    this.emitState();
  }

  moveTextSelection(conflict: StructuralMoveConflict) {
    if (!this.moveConflicts.includes(conflict)) return;
    const range = strandedMoveRange(this.doc, conflict);
    if (!range) return;
    const anchor = this.doc.positionAt(range.start), head = this.doc.positionAt(range.start + range.length);
    if (anchor && head) return { anchor, head };
  }

  /** A new script with one empty scene heading, or with a template's layout and starting act structure. */
  static untitled(template: TemplateId = "feature"): DocumentSession {
    const doc = new ScreenplayDoc();
    doc.load(template === "feature"
      ? { titlePage: [], paragraphs: [{ id: newId(), type: "sceneHeading", runs: [] }] }
      : templateScript(template));
    const session = new DocumentSession(doc);
    session.undo.clear();
    session.dirty = false;
    session.fromTemplate = template !== "feature";
    return session;
  }

  /** Run document changes as one undoable local edit. Throws ReadOnlyError while the document is read-only. */
  edit<T>(change: () => T): T { return this.write(change, false); }

  /** A local observer's bookkeeping, never another edit by the writer. */
  followEdit(change: () => void): void { this.write(change, true); }

  private write<T>(change: () => T, followUp: boolean): T {
    if (this.readOnly) throw new ReadOnlyError(this.opening ? `${fileName(this.opening)} is still opening.` : undefined);
    // Text with no line break gets one before the edit, in a transaction of its own: undo leaves it, listeners hear
    // of it apart from the edit, and the body offsets the edit works with are taken after it (see mend in doc.ts).
    this.doc.mend();
    let result!: T;
    // beforeTransaction runs before the callback can tag this step. A review needn't
    // locate every proposal again for the revision color that follows a letter.
    const previous = this.startingFollowUp;
    this.startingFollowUp = followUp;
    try {
      this.doc.ydoc.transact(transaction => {
        this.startingFollowUp = false;
        if (followUp) transaction.meta.set(FOLLOW_UP, true);
        result = change();
      }, LOCAL_ORIGIN);
    } finally { this.startingFollowUp = previous; }
    return result;
  }

  isFollowUp(transaction: Y.Transaction): boolean {
    return transaction.meta.has(FOLLOW_UP) || this.startingFollowUp && transaction === this.doc.ydoc._transaction;
  }

  /**
   * Put another version in place of the whole script, as an Undo step of its own. The version brings its own revision
   * marks, tracked changes and scene numbers, so what follows the writer's typing must leave it as it is.
   */
  replaceDraft(change: () => void): void {
    this.undo.stopCapturing();
    this.edit(() => {
      this.doc.ydoc._transaction?.meta.set(WHOLE_DRAFT, true);
      change();
    });
    this.undo.stopCapturing();
  }

  isWholeDraft(transaction: Y.Transaction): boolean {
    return transaction.meta.has(WHOLE_DRAFT);
  }

  /** The plain script, rebuilt at most once per document change. */
  script(): Script {
    if (this.cachedScript?.version !== this.version) this.cachedScript = { version: this.version, script: this.doc.toScript() };
    return this.cachedScript.script;
  }

  /** Untitled and never edited: safe to replace with an opened file. */
  get pristine(): boolean {
    return !this.path && !this.dirty;
  }

  /**
   * Record a save of the document as it was at `version`. Changes that arrived while the file was being
   * written (typing, a co-writer) leave the document dirty.
   */
  markSaved(path: string, format: SourceFormat, name: string, version = this.version): void {
    this.path = path;
    this.format = format;
    this.name = name;
    this.dirty = this.version !== version;
    this.emitState();
  }

  setReadOnly(readOnly: boolean): void {
    if (this.readOnly === readOnly) return;
    this.readOnly = readOnly;
    // A read-only follower takes the writers' repairs instead of making its own.
    this.doc.setRepairs(!readOnly);
    this.emitState();
  }

  /**
   * A window opened for a file takes no edits until the file is in. A key pressed meanwhile, even one meant for
   * another app as the window comes forward, would make this empty draft look in use and send the file elsewhere.
   */
  setOpening(path: string | null): void {
    this.opening = path;
    this.setReadOnly(path !== null);
    this.emitState();
  }

  markDirty(): void {
    this.dirty = true;
    this.emitState();
  }

  /** Document content changed (local or remote). */
  onChange(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Repair missing and duplicate scene numbers after a merge, while numbers are locked. Deferred so a burst of
   * updates is looked at once. A read-only follower leaves it to the writers, whose renumbering is synced here.
   */
  private queueSceneNumberCheck(): void {
    if (this.sceneNumbersTimer !== undefined || this.readOnly) return;
    this.sceneNumbersTimer = setTimeout(() => {
      this.sceneNumbersTimer = undefined;
      // While part of the script is missing, so can a number be. The rest of it asks for this again.
      if (this.readOnly || this.doc.isWaiting || !sceneNumbersLocked(this.doc)) return;
      this.doc.ydoc.transact(() => resolveSceneNumberConflicts(this.doc), SCENE_NUMBERS_ORIGIN);
    }, 0);
  }

  /** Path, name, dirty or read-only flag changed. */
  onState(listener: Listener): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  private emitState(): void {
    for (const listener of this.stateListeners) listener();
  }

  destroy(): void {
    clearTimeout(this.sceneNumbersTimer);
    this.sceneNumbersTimer = undefined;
    this.doc.ydoc.off("beforeObserverCalls", this.observeMoves);
    this.doc.ydoc.off("afterAllTransactions", this.followMoves);
    this.moveConflicts = [];
    this.undo.destroy();
    this.listeners.clear();
    this.stateListeners.clear();
  }
}
