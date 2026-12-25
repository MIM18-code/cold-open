// A repeatable world for the co-writing tests: virtual time, seeded chance and seeded IDs, so a run that fails can be
// played again exactly, and hours of dropped connections take milliseconds.
//
// Import this before anything that loads yjs: lib0 keeps its own reference to Date.now, which Undo's capture window and
// presence timeouts read. It replaces the timers of the whole process, so only tests without real sockets may use it.
interface Timer { at: number; order: number; every?: number; run: () => void }

const START = Date.UTC(2026, 0, 5, 9);
let now = START, order = 0;
const timers = new Set<Timer>();
const native = { clearTimeout: globalThis.clearTimeout, clearInterval: globalThis.clearInterval };

/** What setTimeout gives back: Node's timers have ref() and unref(). */
class Handle {
  readonly timer: Timer;
  constructor(timer: Timer) { this.timer = timer; }
  ref() { return this; }
  unref() { return this; }
  hasRef() { return false; }
}

function start(run: (...args: unknown[]) => void, ms = 0, repeat: boolean, args: unknown[]): Handle {
  const timer: Timer = { at: now + Math.max(0, ms), order: order++, run: () => run(...args), ...(repeat ? { every: Math.max(1, ms) } : {}) };
  timers.add(timer);
  return new Handle(timer);
}
const stop = (clear: (handle: never) => void) => (handle: unknown) => {
  if (handle instanceof Handle) timers.delete(handle.timer);
  else if (handle !== undefined && handle !== null) clear(handle as never);
};

Object.assign(globalThis, {
  setTimeout: (run: () => void, ms?: number, ...args: unknown[]) => start(run, ms, false, args),
  setInterval: (run: () => void, ms?: number, ...args: unknown[]) => start(run, ms, true, args),
  clearTimeout: stop(native.clearTimeout),
  clearInterval: stop(native.clearInterval),
});
Date.now = () => now;

/** Let time pass, running every timer that comes due, in order. */
export function advance(ms: number): void {
  const until = now + ms;
  for (;;) {
    let next: Timer | undefined;
    for (const timer of timers) if (timer.at <= until && (!next || timer.at < next.at || (timer.at === next.at && timer.order < next.order))) next = timer;
    if (!next) break;
    now = Math.max(now, next.at);
    if (next.every) (next.at = now + next.every), (next.order = order++);
    else timers.delete(next);
    next.run();
  }
  now = until;
}

/** mulberry32: small, fixed by its seed, and the same everywhere. */
export function chance(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const hex = (value: number, digits: number) => Math.floor(value).toString(16).padStart(digits, "0");

/** Start over from a seed: the clock, Math.random (reconnection delays) and new paragraph IDs. */
export function begin(seed: number): void {
  now = START;
  Math.random = chance(seed ^ 0x5f3759df);
  const ids = chance(seed ^ 0x1b873593);
  let count = 0;
  crypto.randomUUID = () => `${hex(count++, 8)}-0000-4000-8000-${hex(ids() * 2 ** 48, 12)}` as ReturnType<typeof crypto.randomUUID>;
}
