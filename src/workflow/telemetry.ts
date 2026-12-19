import { availableParallelism, freemem } from "node:os";
import { heartbeatMs } from "../fixer/allowance.js";
import { readAllowance } from "../fixer/job.js";
import { formatIst } from "../store/event-codec.js";
import type { RunStore } from "../store/run-store.js";
import { hour } from "../store/verify-local.js";
import { currentWork, history, idleReason } from "./history.js";
import type { HeartbeatData, TimeCheckData } from "../store/event-types.js";
import { planDir, planEnd, type NightPlan } from "./plan.js";
import { grace } from "./schedule.js";
import { diskBytes, type NightClock } from "./services.js";

export async function timeCheck(
  store: RunStore,
  clock: NightClock,
  readDate: () => Promise<string>,
) {
  const date = await readDate().catch(() => null);
  if (!date) {
    await store.append({
      actor: "system",
      event: "error",
      data: { reason: "github_time_unavailable" },
    });
    return false;
  }
  await store.append({
    actor: "system",
    event: "time.check",
    data: {
      local_time: formatIst(new Date(clock.now())),
      github_date: date,
    } satisfies TimeCheckData,
  });
  return true;
}
export type Observe = {
  plan: NightPlan;
  store: RunStore;
  clock: NightClock;
  clockDate(): Promise<string>;
  disk?: typeof diskBytes;
  signal: AbortSignal;
};
export async function observe(options: Observe) {
  const { clock, signal, store } = options;
  let beat = clock.now() + heartbeatMs;
  let check = clock.now() + hour;
  while (!signal.aborted) {
    await clock.sleep(Math.max(0, Math.min(beat, check) - clock.now()), signal);
    if (signal.aborted) return;
    if (clock.now() >= beat) {
      if (clock.now() > planEnd(options.plan) + grace) {
        await store.append({
          actor: "system",
          event: "error",
          data: { reason: "work_exceeded_grace_period" },
        });
        return;
      }
      await heartbeat(options);
      beat +=
        heartbeatMs *
        Math.max(1, Math.floor((clock.now() - beat) / heartbeatMs) + 1);
    }
    if (clock.now() >= check) {
      const checked = await timeCheck(store, clock, options.clockDate);
      check = clock.now() + (checked ? hour : heartbeatMs);
    }
  }
}
async function progressData(dir: string, clock: NightClock) {
  const events = await history(dir);
  const work = currentWork(events);
  if (work)
    return {
      task: work.task,
      step: work.step,
      since: work.since,
      waiting: work.waiting,
    };
  const idle = events.filter(({ event }) => event === "idle").at(-1);
  const since = idle?.ts ?? events[0]?.ts ?? formatIst(new Date(clock.now()));
  return { task: null, step: null, since, waiting: idleReason(idle) };
}
async function heartbeat({ plan, store, clock, disk = diskBytes }: Observe) {
  const dir = planDir(plan);
  const progress = await progressData(dir, clock);
  const [freeDisk, quota] = await Promise.all([
    disk(plan.config["work-root"]),
    readAllowance(dir),
  ]);
  await store.append({
    actor: "system",
    event: "heartbeat",
    ...(progress.task && progress.step
      ? { task_id: progress.task, step: progress.step }
      : {}),
    data: {
      task_id: progress.task,
      step: progress.step,
      since: progress.since,
      waiting_for: progress.waiting,
      free_memory_bytes: freemem(),
      free_disk_bytes: freeDisk,
      available_cpus: availableParallelism(),
      allowance: quota.windows,
    } satisfies HeartbeatData,
  });
}
