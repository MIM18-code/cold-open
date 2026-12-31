import { plainText, scenesOf, setSceneSynopsis, type Paragraph, type Scene, type ScreenplayDoc } from "@screenplay/engine";
import { createRecord, deleteRecord, putRecord, RECORD_PREFIX, records, type ProjectRecord } from "../rewrite/records.ts";
export const CANVAS_PREFIX = "workbench.canvas.";
/** Which way the Beats view shows the beats: "board" or "list". */
export const MODE_SETTING = "beats.mode";
export interface BeatPlacement {
    x: number;
    y: number;
    lane: string;
    sceneId?: string;
    revision: string;
}
export function placement(value: unknown, index = 0): BeatPlacement {
    const v = value as Partial<BeatPlacement> | null;
    return { x: Number.isFinite(v?.x) ? Math.min(2800, Math.max(0, v!.x!)) : 24 + (index % 4) * 300, y: Number.isFinite(v?.y) ? Math.min(1800, Math.max(0, v!.y!)) : 24 + Math.floor(index / 4) * 220, lane: typeof v?.lane === "string" ? v.lane.slice(0, 80) : "", ...(typeof v?.sceneId === "string" ? { sceneId: v.sceneId } : {}), revision: typeof v?.revision === "string" ? v.revision : "" };
}
export function placeBeat(doc: ScreenplayDoc, id: string, next: BeatPlacement, expected: string): void {
    const record = doc.meta.get(RECORD_PREFIX + id) as ProjectRecord | undefined;
    if (record?.kind !== "beat")
        throw new Error("This beat was removed. Nothing was moved.");
    const key = CANVAS_PREFIX + id, current = placement(doc.meta.get(key));
    if (current.revision !== expected)
        throw new Error("Someone moved this beat. Review its new position before moving it again.");
    if (![next.x, next.y].every(Number.isFinite))
        throw new Error("Invalid board position.");
    doc.meta.set(key, { ...placement(next), revision: crypto.randomUUID() });
}

/** The board and one card on it, in board pixels. Cards grow with their text; this is the room a new one looks for. */
export const BOARD = { width: 3100, height: 2100 };
export const CARD = { width: 260, height: 180 };

/** Add a beat, empty unless it starts from some words, at a place on the board, as one change. Returns its ID. */
export function createBeat(doc: ScreenplayDoc, at: { x: number; y: number }, from: { title?: string; text?: string; noteId?: string } = {}): string {
    const record = createRecord("beat", from.title ?? "", from.text ?? "", from.noteId ? { noteId: from.noteId } : {});
    doc.ydoc.transact(() => {
        putRecord(doc, record);
        placeBeat(doc, record.id, placement({ x: Math.round(at.x), y: Math.round(at.y) }), "");
    });
    return record.id;
}

/** The beats in the order they were added, which is also where one without a saved place goes on the board. */
export function beatsInOrder(doc: ScreenplayDoc): ProjectRecord[] {
    return records(doc, "beat").sort((a, b) => a.created.localeCompare(b.created) || a.id.localeCompare(b.id));
}

/** Where the cards on the board are. */
export function takenSpots(doc: ScreenplayDoc): BeatPlacement[] {
    return beatsInOrder(doc).map((record, index) => placement(doc.meta.get(CANVAS_PREFIX + record.id), index));
}

/** Make a beat with a note's words. The note stays as it is; the beat remembers which one it came from. */
export function createBeatFromNote(doc: ScreenplayDoc, note: { id: string; title: string; text: string }): string {
    if (!doc.meta.has(RECORD_PREFIX + note.id))
        throw new Error("This note was removed.");
    return createBeat(doc, freeSpot(takenSpots(doc)), { title: note.title.trim(), text: note.text.trim(), noteId: note.id });
}

/** What to call a beat in labels: its title, or its opening words while it has none. */
export function beatName(record: Pick<ProjectRecord, "title" | "text">): string {
    const words = record.text.trim().replace(/\s+/g, " ");
    return record.title || (words.length > 40 ? `${words.slice(0, 39)}…` : words) || "Untitled";
}

/** What a beat says about its scene: its text, or its title when that is all it has. */
export const beatSynopsis = (record: Pick<ProjectRecord, "title" | "text">): string => record.text.trim() || record.title.trim();

/** Whether a scene has no synopsis yet, so taking one from a beat replaces nothing. */
export function synopsisIsEmpty(paragraphs: readonly Paragraph[], scene: Pick<Scene, "start">): boolean {
    const next = paragraphs[scene.start + 1];
    return next?.type !== "synopsis" || !plainText(next.runs).trim();
}

/** Write a beat's words as the synopsis of its scene. One that was written meanwhile is kept. */
export function beatToSynopsis(doc: ScreenplayDoc, id: string): void {
    const record = doc.meta.get(RECORD_PREFIX + id) as ProjectRecord | undefined;
    const paragraphs = doc.paragraphs(), { sceneId } = placement(doc.meta.get(CANVAS_PREFIX + id));
    const scene = scenesOf(paragraphs).find((candidate) => candidate.sceneId === sceneId);
    if (record?.kind !== "beat" || !scene)
        throw new Error("This beat or its scene was removed.");
    if (!synopsisIsEmpty(paragraphs, scene))
        throw new Error("This scene already has a synopsis.");
    setSceneSynopsis(doc, scene.sceneId, beatSynopsis(record));
}

/** Change a beat's title or text, keeping whatever a co-writer did to the rest of it. */
export function editBeat(doc: ScreenplayDoc, id: string, change: (beat: ProjectRecord) => { title?: string; text?: string }): void {
    const record = doc.meta.get(RECORD_PREFIX + id) as ProjectRecord | undefined;
    if (record?.kind !== "beat")
        throw new Error("This beat was removed.");
    putRecord(doc, { ...record, ...change(record) });
}

/** Remove a beat and its place on the board. */
export function removeBeat(doc: ScreenplayDoc, id: string): boolean {
    if (!doc.meta.has(RECORD_PREFIX + id)) return false;
    doc.ydoc.transact(() => {
        deleteRecord(doc, id);
        doc.meta.delete(CANVAS_PREFIX + id);
    });
    return true;
}

/** The first open place for a new card, scanning rows as wide as the board on screen from the corner the writer is looking at. */
export function freeSpot(taken: readonly { x: number; y: number }[], corner = { x: 0, y: 0 }, width = 1196): { x: number; y: number } {
    const left = Math.min(2800, corner.x + 24), top = Math.min(1800, corner.y + 24);
    const right = Math.min(2800, Math.max(left, corner.x + width - CARD.width - 12));
    const open = (x: number, y: number) => taken.every((card) => Math.abs(card.x - x) >= CARD.width + 12 || Math.abs(card.y - y) >= CARD.height + 12);
    for (let y = top; y <= 1800; y += 20)
        for (let x = left; x <= right; x += 20)
            if (open(x, y))
                return { x, y };
    return { x: left, y: top };
}
