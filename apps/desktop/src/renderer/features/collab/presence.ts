// What each writer publishes through awareness, and how the panel and the editor read it. The shape is part of
// the sync protocol (docs/sync-protocol.md), so Backlot and the phone show the same names and cursors.
import { plainFileName } from "../../../shared/file-name.ts";
import type { Position, RemoteCursor, Selection } from "../../core/editor-bridge.ts";
import type { BacklotProductionState } from "../../../shared/channels/backlot.ts";

export interface PresenceState {
  user: { name: string; color: string; readOnly?: boolean; app?: string; followsMoves?: boolean };
  /** Caret and selection by paragraph ID and offset, or null when the script is not on screen. */
  cursor: { anchor: Position; head: Position } | null;
  /** The host's document name, so guests can title their window. */
  doc?: { name: string };
}

export interface Participant {
  clientId: number;
  name: string;
  color: string;
  self: boolean;
  readOnly: boolean;
  host: boolean;
  olderWriter?: boolean;
}

const COLORS = ["#b5442c", "#2f6fdf", "#2f7d4f", "#8a4fb5", "#b07a12", "#1f8a8a", "#c2477e", "#5b6b2f"];

export function colorFor(clientId: number): string {
  return COLORS[clientId % COLORS.length]!;
}

/** This writer's color, or the first unused one when someone with a lower client ID already has it. */
export function ownColor(participants: readonly Participant[], self: Participant): string {
  const others = participants.filter((person) => person !== self);
  if (!others.some((person) => person.color === self.color && person.clientId < self.clientId)) return self.color;
  return COLORS.find((color) => !others.some((person) => person.color === color)) ?? self.color;
}

function isPosition(value: unknown): value is Position {
  const position = value as Position | undefined;
  return !!position && typeof position.paragraphId === "string" && Number.isInteger(position.offset) && position.offset >= 0;
}

function presenceOf(state: unknown): PresenceState | null {
  const presence = state as PresenceState | undefined;
  return presence && typeof presence.user?.name === "string" ? presence : null;
}

/** Everyone in the session, this writer first, then by name. States without a user (half-joined clients) are skipped. */
export function participantsFrom(states: Map<number, unknown>, self: number): Participant[] {
  const list: Participant[] = [];
  for (const [clientId, state] of states) {
    const presence = presenceOf(state);
    if (!presence) continue;
    list.push({
      clientId,
      name: presence.user.name.slice(0, 80) || "Writer",
      color: /^#[0-9a-f]{6}$/i.test(presence.user.color) ? presence.user.color : colorFor(clientId),
      self: clientId === self,
      readOnly: !!presence.user.readOnly,
      host: !!presence.doc,
      ...(clientId !== self && presence.user.app === "screenplay-desktop" && !presence.user.readOnly && presence.user.followsMoves !== true ? { olderWriter: true } : {}),
    });
  }
  return list.sort((a, b) => Number(b.self) - Number(a.self) || a.name.localeCompare(b.name) || a.clientId - b.clientId);
}

/** The other writers' carets, for EditorBridge.setRemoteCursors. */
export function remoteCursorsFrom(states: Map<number, unknown>, self: number): RemoteCursor[] {
  const cursors: RemoteCursor[] = [];
  for (const participant of participantsFrom(states, self)) {
    if (participant.self) continue;
    const cursor = presenceOf(states.get(participant.clientId))?.cursor;
    if (!cursor || !isPosition(cursor.anchor) || !isPosition(cursor.head)) continue;
    cursors.push({ clientId: participant.clientId, name: participant.name, color: participant.color, anchor: cursor.anchor, head: cursor.head });
  }
  return cursors;
}

export function cursorOf(selection: Selection | null): PresenceState["cursor"] {
  return selection ? { anchor: { ...selection.anchor }, head: { ...selection.head } } : null;
}

/**
 * The host's document name, from whichever participant publishes one. It becomes this window's script name and
 * so the default file name in Save and Export, so it is taken as a plain name with no path in it.
 */
export function hostDocName(states: Map<number, unknown>, self: number): string | null {
  for (const [clientId, state] of states) {
    const name = presenceOf(state)?.doc?.name;
    const plain = clientId !== self && typeof name === "string" ? plainFileName(name).slice(0, 120) : "";
    if (plain) return plain;
  }
  return null;
}

/**
 * Backlot's production field (docs/sync-protocol.md, Presence): which scenes are scheduled (flag 1) or on a day with an
 * issued call sheet (flag 2), as [sceneId, headingId or null, flags]. Advisory: any participant could publish one.
 */
export interface BacklotLiveProduction {
  projectId: string;
  revision: number;
  at: string;
  complete: boolean;
  /** When complete is false, how many scenes Backlot flagged, those left out included. */
  total?: number;
  scenes: [string, string | null, number][];
}

/** The most bytes of JSON Backlot publishes in the field (docs/sync-protocol.md). */
const MAX_PRODUCTION_FIELD_BYTES = 32_768;
const shortId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 200;

/** A state's production field, or null unless it is Backlot's and every part of it has the expected shape. */
function liveProductionOf(state: unknown): BacklotLiveProduction | null {
  const s = state as { user?: { app?: unknown }; production?: any } | undefined;
  const p = s?.production;
  if (s?.user?.app !== "backlot" || !p || typeof p !== "object" || p.v !== 1 || !shortId(p.projectId) || !Number.isSafeInteger(p.revision) || p.revision < 0
    || typeof p.at !== "string" || p.at.length > 40 || typeof p.complete !== "boolean" || !Array.isArray(p.scenes) || p.scenes.length > 5000) return null;
  // Backlot keeps the field within 32,768 bytes of JSON; a complete list's count, when given, is its length.
  if (p.total !== undefined && (p.complete ? p.total !== p.scenes.length : !Number.isSafeInteger(p.total) || p.total < p.scenes.length)) return null;
  try {
    if (new TextEncoder().encode(JSON.stringify(p)).length > MAX_PRODUCTION_FIELD_BYTES) return null;
  } catch {
    return null;
  }
  const scenes: BacklotLiveProduction["scenes"] = [], seen = new Set<string>();
  // Through Array.from, so a hole in the list is refused rather than skipped. Heading ids may repeat (split parts); scene ids may not.
  for (const t of Array.from(p.scenes as unknown[])) {
    if (!Array.isArray(t) || t.length !== 3 || !shortId(t[0]) || seen.has(t[0]) || t[1] !== null && !shortId(t[1]) || !Number.isInteger(t[2]) || t[2] < 1 || t[2] > 3) return null;
    seen.add(t[0]);
    scenes.push([t[0], t[1], t[2]]);
  }
  return { projectId: p.projectId, revision: p.revision, at: p.at, complete: p.complete, ...(!p.complete && Number.isSafeInteger(p.total) && p.total >= 0 ? { total: p.total } : {}), scenes };
}

/** Every valid Backlot production field in the session, the highest revision for each project. */
export function backlotProductionsFrom(states: Map<number, unknown>, production?: Map<number, unknown>): BacklotLiveProduction[] {
  const best = new Map<string, BacklotLiveProduction>();
  const sources = production ? [states, production] : [states];
  for (const source of sources) for (const state of source.values()) {
    const field = liveProductionOf(state);
    if (field && (best.get(field.projectId)?.revision ?? -1) < field.revision) best.set(field.projectId, field);
  }
  return [...best.values()];
}

/** The production field for one Backlot project: the highest revision among the states that qualify. */
export function backlotProductionFrom(states: Map<number, unknown>, projectId: string): BacklotLiveProduction | null {
  return backlotProductionsFrom(states).find((field) => field.projectId === projectId) ?? null;
}

/** The field in the shape the review reads (reviewForChange). */
export function liveProductionState(field: BacklotLiveProduction): BacklotProductionState {
  return { projectId: field.projectId, scenes: field.scenes.map(([sceneId, headingId, flags]) => ({
    sceneId, ...(headingId !== null ? { headingId } : {}), scheduled: (flags & 1) !== 0, issuedCallSheet: (flags & 2) !== 0,
  })) };
}
