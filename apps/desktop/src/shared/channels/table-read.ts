export const TABLE_READ = {
  status: "table-read:status",
  prepare: "table-read:prepare",
  synthesize: "table-read:synthesize",
  cancel: "table-read:cancel",
  clearCache: "table-read:clear-cache",
  catalogue: "table-read:voice-catalogue",
  models: "table-read:models",
  modelsChanged: "table-read:models-changed",
  install: "table-read:install",
  remove: "table-read:remove",
  design: "table-read:design-voice",
  readSidecar: "table-read:read-sidecar",
  writeSidecar: "table-read:write-sidecar",
  shareableReferences: "table-read:shareable-references",
  importReferences: "table-read:import-references",
} as const;

/** A table-read sidecar lives next to its script and is versioned on its own. */
export const SIDECAR_SUFFIX = ".coldopen-read.json";
/** Written by versions before the rename. Still read when no current sidecar exists; never written. */
export const LEGACY_SIDECAR_SUFFIX = ".inklot-read.json";
export const MAX_SIDECAR_BYTES = 4 * 1024 * 1024;
export const MAX_REFERENCE_ASSET_BYTES = 16 * 1024 * 1024;

/** A designed reference voice whose provenance allows it to travel in a bundle. */
export interface ShareableReference {
  id: string;
  engine: "qwen";
  label: string;
  transcript: string;
  description: string;
  tags: string[];
  provenance: string;
  generatorVersion: string;
  modelChecksum: string;
  audioChecksum: string;
  /** Base64 WAV. Never a filesystem path. */
  audio: string;
  /** Only a voice whose provenance permits sharing is ever returned. */
  shareable: true;
}

export const READ_ENGINES = ["system", "phonon", "ming", "kokoro", "qwen", "qwen-design"] as const;
export type ReadEngine = (typeof READ_ENGINES)[number];
export interface ReadVoice {
  id: string;
  label: string;
  language: string;
  tags?: string[];
  checksum?: string;
  engine?: ReadEngine;
}
export interface EngineStatus {
  id: ReadEngine;
  label: string;
  tier: string;
  available: boolean;
  ready: boolean;
  note: string;
  voices: ReadVoice[];
}
export interface ReaderStatus {
  engines: EngineStatus[];
  cacheBytes: number;
  memoryGB?: number;
  models?: VoicePackState[];
  activeEngine?: ReadEngine | null;
}
export interface SynthesisRequest {
  id: string;
  engine: ReadEngine;
  voice: string;
  text: string;
}
export interface SynthesisResult { audio: Uint8Array; cached: boolean; }
export const MAX_SPEECH_CHARS = 1200;
export function isReadEngine(value: unknown): value is ReadEngine {
  return (READ_ENGINES as readonly unknown[]).includes(value);
}
export function validateSynthesis(value: unknown): SynthesisRequest {
  const r = value as Partial<SynthesisRequest> | null;
  if (!r || !isReadEngine(r.engine) || typeof r.id !== "string" || !/^[\w-]{1,100}$/.test(r.id)
    || typeof r.voice !== "string" || !r.voice || r.voice.length > 120 || /[\x00-\x1f]/.test(r.voice)
    || typeof r.text !== "string" || !r.text.trim() || r.text.length > MAX_SPEECH_CHARS || r.text.includes("\0")) {
    throw new Error("Invalid table-read request.");
  }
  return r as SynthesisRequest;
}
export interface VoicePackState {
  id: string;
  label: string;
  engine: string;
  installed: boolean;
  sizeBytes: number;
  diskBytes: number;
  minimumMacOS: number;
  memoryGB: number;
  license: string;
  licenseUrls?: string[];
  provenance: string;
  revision: string[];
  unresolved?: string;
}

export interface DesignedAudition { id: string; audio: Uint8Array; }
export interface ModelProgress { packId: string; completedBytes: number; totalBytes: number; }
