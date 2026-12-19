import { policy } from "../config/policy.js";
import type { RunFiles } from "../fixer/files.js";
import type { RunEvent } from "../store/event-types.js";
import type { StepId } from "../store/keys.js";
import { history, terminal } from "./history.js";
import type { NightClock } from "./services.js";

export class ActiveBudgetExceeded extends Error {
  readonly step: StepId;
  constructor(step: StepId) {
    super("Active P4–P12 task budget exceeded");
    this.step = step;
  }
}

type Wait = { since: number; wake: number; launch: string };
function waitFrom(event: RunEvent): Wait | null {
  const { wake_ms: wake, launch } = event.data;
  const since = Date.parse(event.ts);
  // The Fixer records connection delays separately; they remain chargeable.
  if (
    typeof launch !== "string" ||
    typeof wake !== "number" ||
    !Number.isSafeInteger(wake) ||
    wake < since
  )
    return null;
  return { since, wake, launch };
}
function quotaTime(events: RunEvent[]) {
  let slept = 0;
  let current: Wait | null = null;
  for (const entry of events) {
    if (entry.event === "quota.wait" && !current) current = waitFrom(entry);
    if (
      entry.event === "quota.resume" &&
      current &&
      current.launch === entry.data.launch
    ) {
      slept += Math.max(
        0,
        Math.min(Date.parse(entry.ts), current.wake) - current.since,
      );
      current = null;
    }
  }
  // A persisted wake time may be in the future; no active work is allowed before it.
  if (current) slept += current.wake - current.since;
  return slept;
}
export function remainingBudget(events: RunEvent[], now: number) {
  const start = events.find(({ event }) => event === "task.start");
  if (
    !start ||
    events.some(
      (event) =>
        terminal(event) ||
        event.event === "merge.done" ||
        event.event === "merge.recovered",
    )
  )
    return null;
  const latest = events.filter(({ event }) => event === "step.start").at(-1);
  const elapsed = now - Date.parse(start.ts);
  return {
    ms: policy.fixer.activeLimitMs - elapsed + quotaTime(events),
    step: latest?.step ?? ("P4" as StepId),
  };
}
export async function taskBudget(files: RunFiles, now: number) {
  return remainingBudget(
    (await history(files.dir)).filter(
      (entry) => entry.task_id === files.taskId,
    ),
    now,
  );
}
export async function watchBudget(
  files: RunFiles,
  clock: NightClock,
  complete: AbortSignal,
  abort: AbortController,
  initial: Awaited<ReturnType<typeof taskBudget>>,
) {
  let check = initial;
  while (check && !complete.aborted) {
    if (check.ms <= 0) {
      abort.abort(new ActiveBudgetExceeded(check.step));
      return;
    }
    await clock.sleep(check.ms, complete);
    if (complete.aborted) return;
    check = await taskBudget(files, clock.now());
  }
}
