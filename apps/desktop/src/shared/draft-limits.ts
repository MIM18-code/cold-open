// A native version includes the script, planning data, local edits and the artwork.
// Keep room for a full board on top of the previous 16 MiB draft allowance.
export const BOARD_ART_BYTES = 16 * 1024 * 1024;
export const NATIVE_DRAFT_BYTES = 16 * 1024 * 1024 + BOARD_ART_BYTES;
export const SEARCH_TEXT_BYTES = 8_000_000;
