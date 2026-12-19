import type { NightClock } from "../../src/workflow/services.js";

export function manualClock(now: number) {
  const timers = new Set<() => void>();
  const clock: NightClock = {
    now: () => now,
    sleep(ms, signal) {
      const wake = now + ms;
      return new Promise<void>((resolve) => {
        function alarm() {
          if (now < wake && !signal?.aborted) return;
          timers.delete(alarm);
          signal?.removeEventListener("abort", alarm);
          resolve();
        }
        timers.add(alarm);
        signal?.addEventListener("abort", alarm, { once: true });
        alarm();
      });
    },
  };
  return {
    ...clock,
    advance(ms: number) {
      now += ms;
      for (const alarm of timers) alarm();
    },
  };
}
