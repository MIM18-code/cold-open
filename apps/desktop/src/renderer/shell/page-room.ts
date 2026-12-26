/** Fit Width can trim blank paper but never changes the width of a script line. */
export const MIN_FIT_ZOOM = 0.82;
export const PAGE_SHADOW_ROOM = 16;

/** Keep the gutters for scene numbers and revision marks. A4 has less paper on the right. */
export function pageFit(room: number, paper: number, left = 0.92, right = 7.9) {
  const available = Math.max(0, room - PAGE_SHADOW_ROOM);
  const trimLeft = Math.max(0, Math.min(0.92, left)), trimRight = Math.max(0, paper - Math.max(7.9, right));
  const narrow = paper - trimLeft - trimRight;
  const zoom = Math.max(MIN_FIT_ZOOM, available / (paper * 96), Math.min(1, available / (narrow * 96)));
  const fraction = Math.max(0, Math.min(1, (paper - available / 96) / (trimLeft + trimRight || 1)));
  return { zoom: Math.min(2, zoom), left: fraction * trimLeft, right: fraction * trimRight };
}

export function readablePageRoom(paper: number, gutters: number, left?: number, right?: number): number {
  const trim = pageFit(0, paper, left, right);
  return (paper - trim.left - trim.right) * 96 * MIN_FIT_ZOOM + gutters + PAGE_SHADOW_ROOM;
}

export const MIN_PLAN_WIDTH = 280;

/** A wide plan can use 45% of the window, provided the script still fits at readable size. */
export function planWidthLimit(windowWidth: number, pageRoom: number): number {
  return Math.max(MIN_PLAN_WIDTH, Math.floor(Math.min(760, windowWidth * 0.45, windowWidth - pageRoom)));
}

export function needsSceneCollapse(width: number, left: number, right: number, page: number): boolean {
  return page > 0 && width - left - right < page;
}
