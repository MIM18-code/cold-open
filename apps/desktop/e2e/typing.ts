import { expect, type Page } from "@playwright/test";

function timings(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (fraction: number) => sorted[Math.ceil(sorted.length * fraction) - 1]!;
  return { median: at(0.5), p95: at(0.95), max: at(1) };
}

// The input event can precede the actual edit. Time each key through the document change and
// through the next queued task. The second figure includes scheduling and is not a paint time.
export async function measureTyping(page: Page, label: string, keys: string | string[], settle = 600) {
  await page.evaluate(() => {
    const w = window as any;
    const changes: number[] = [], queued: number[] = [], longTasks: number[] = [];
    const observer = new PerformanceObserver(list => {
      for (const entry of list.getEntries()) longTasks.push(entry.duration);
    });
    observer.observe({ type: "longtask" });
    const channel = new MessageChannel();
    channel.port1.onmessage = ({ data }: MessageEvent<number>) => queued.push(performance.now() - data);
    let down: number | undefined;
    const onKey = () => { down = performance.now(); };
    window.addEventListener("keydown", onKey, true);
    const stop = w.__app.session.onChange(() => {
      if (down === undefined) return;
      changes.push(performance.now() - down);
      channel.port2.postMessage(down);
      down = undefined;
    });
    w.stopTypingSample = () => {
      window.removeEventListener("keydown", onKey, true);
      stop();
      channel.port1.close();
      channel.port2.close();
      observer.disconnect();
      delete w.stopTypingSample;
      return { changes, queued, longTasks };
    };
  });
  // At typing speed, longer samples cross the two-second deadline for deferred work.
  if (typeof keys === "string") await page.keyboard.type(keys, { delay: 48 });
  else for (const key of keys) await page.keyboard.press(key, { delay: 48 });
  await page.waitForTimeout(settle);
  const sample: { changes: number[]; queued: number[]; longTasks: number[] } =
    await page.evaluate(() => (window as any).stopTypingSample());
  expect(sample.changes, label).toHaveLength(keys.length);
  expect(sample.queued, label).toHaveLength(keys.length);
  const change = timings(sample.changes), task = timings(sample.queued);
  console.log(label, { change, task, longTasks: sample.longTasks });
  // Allow a busy test Mac a frame for the median edit, two for the slow tail.
  expect(change.median, label).toBeLessThan(16);
  expect(change.p95, label).toBeLessThan(33);
  expect(task.median, label).toBeLessThan(16);
  expect(task.p95, label).toBeLessThan(50);
  expect(sample.longTasks.filter(ms => ms > 50), label).toEqual([]);
}
