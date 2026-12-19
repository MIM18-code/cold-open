// Types for rhyme-data.mjs, which the tests and vite.config.ts import.
export const RHYME_DATA_DIR: string;
export const RHYME_DATA_PATH: string;
export const COMMON_SIZE: number;
export function parseCmudict(text: string): Map<string, string[]>;
export function parseCommonWords(text: string): Set<string>;
export function encodeRhymeData(cmudict: string, common: Set<string>): string;
export function rhymeDataFile(dir?: string): Buffer;
export function scowlSizes(text: string): { sizes: Map<string, number>; offensive: Set<string> };
export const RHYME_SOURCE_FILES: string[];
export function rhymeDataCache(dir?: string): () => Buffer;
export interface RhymeSource { name: string; version: string; license: string; repository: string; files: string[]; notice: string }
export function rhymeSources(): RhymeSource[];
export function writeRhymeNotices(folder: string): { kind: "data"; name: string; version: string; license: string; repository: string; files: string[] }[];
