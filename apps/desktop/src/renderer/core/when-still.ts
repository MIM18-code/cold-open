/** What follows the script is never older than this. With several people typing, it can go minutes without a pause. */
const MAX_WAIT = 2000;

/** Runs something once it hasn't been asked for again for `delay` ms, or MAX_WAIT after it was first asked for. `cancel` says if it was waiting. */
export function whenStill(run: () => void, delay: number | (() => number)): { (): void; cancel(): boolean } {
  let timer: ReturnType<typeof setTimeout> | undefined, since: number | undefined;
  const cancel = () => {
    const isWaiting = since !== undefined;
    clearTimeout(timer);
    since = undefined;
    return isWaiting;
  };
  const ask = () => {
    const wait = typeof delay === "number" ? delay : delay();
    since ??= Date.now();
    clearTimeout(timer);
    timer = setTimeout(() => {
      since = undefined;
      run();
    }, Math.max(0, Math.min(wait, since + MAX_WAIT - Date.now())));
  };
  return Object.assign(ask, { cancel });
}
