import { affordableTasks, preflightAllowance } from "../fixer/allowance.js";
import { readAllowance } from "../fixer/job.js";
import { selectNextTask } from "../picker/pauses.js";
import type { QueueTask } from "../picker/types.js";
import type { RunStore } from "../store/run-store.js";
import type {
  IdleData,
  TaskDeferredData,
  TaskStartData,
} from "../store/event-types.js";
import { minute } from "../store/verify-local.js";
import { cursor, history, restorePauses } from "./history.js";
import { cadence, planDir, planEnd, type NightPlan } from "./plan.js";
import { diskBytes, type NightClock } from "./services.js";

const startGuard = 20 * minute;
const minDisk = 5 * 1024 ** 3;
const idleRetry = minute;
export const grace = 30 * minute;
const queueRecheck = 30 * minute;
export type Schedule = {
  plan: NightPlan;
  store: RunStore;
  queue: QueueTask[];
  clock: NightClock;
  signal: AbortSignal;
  disk?: typeof diskBytes;
  task(task: QueueTask): Promise<void>;
  cleanup(task: QueueTask): Promise<void>;
  recheck?: () => Promise<void>;
};

type Choice =
  { reason: string; until: number } | { task: QueueTask; probe: boolean };
async function choose(
  ctx: Schedule,
  status: ReturnType<typeof cursor>,
  remaining: QueueTask[],
  pauses: Awaited<ReturnType<typeof restorePauses>>,
): Promise<Choice> {
  const { plan, clock } = ctx;
  const now = clock.now();
  const end = planEnd(plan);
  const last = status.starts.at(-1);
  if (remaining.length === 0) return { reason: "queue_empty", until: end };
  if (status.starts.length >= plan.maxTasks)
    return { reason: "task_limit", until: end };
  if (status.starts.length >= affordableTasks(plan.weekly))
    return { reason: "E05_QUOTA", until: end };
  if (end - now < startGuard) return { reason: "planned_end_near", until: end };
  const allowance = preflightAllowance(await readAllowance(planDir(plan)), {
    fallback: null,
  });
  if (allowance !== "start") return { reason: allowance, until: end };
  const next = last ? Date.parse(last.ts) + cadence(plan) : now;
  if (next > now) return { reason: "pacing", until: Math.min(next, end) };
  if ((await (ctx.disk ?? diskBytes)(plan.config["work-root"])) < minDisk)
    return { reason: "low_disk", until: end };
  const selection = selectNextTask(remaining, pauses, now);
  if (selection.task) return { task: selection.task, probe: selection.probe };
  return { reason: "queue_paused", until: Math.min(now + idleRetry, end) };
}

async function recoverCleanup(
  ctx: Schedule,
  status: ReturnType<typeof cursor>,
) {
  for (const task of ctx.queue) {
    if (
      status.done.has(task.task_id) &&
      status.starts.some(({ task_id }) => task_id === task.task_id)
    )
      await ctx.cleanup(task);
  }
}
async function deferQueue(ctx: Schedule, queue: QueueTask[], reason: string) {
  for (const task of queue)
    await ctx.store.append({
      actor: "fixer",
      event: "task.deferred",
      task_id: task.task_id,
      data: { reason, reasons: [reason] } satisfies TaskDeferredData,
    });
}
async function start(ctx: Schedule, task: QueueTask, probe: boolean) {
  const { task_id, rule, file, line } = task;
  await ctx.store.append({
    actor: "picker",
    event: "task.start",
    task_id,
    data: { rule, file, line, probe } satisfies TaskStartData,
  });
  if (probe)
    await restorePauses(ctx.store, await history(planDir(ctx.plan)), ctx.queue);
}
export async function schedule(ctx: Schedule): Promise<string> {
  const dir = planDir(ctx.plan);
  await recoverCleanup(ctx, cursor(await history(dir)));
  let idleReason: string | undefined;
  while (!ctx.signal.aborted) {
    const events = await history(dir);
    const status = cursor(events);
    const pauses = await restorePauses(ctx.store, events, ctx.queue);
    if (status.failures >= 3) return "unexpected_error_limit";
    if (status.active) {
      const task = ctx.queue.find(
        ({ task_id }) => task_id === status.active?.task_id,
      );
      if (!task) throw new Error("Active task is missing from the saved queue");
      await ctx.task(task);
      continue;
    }
    if (ctx.clock.now() >= planEnd(ctx.plan)) return "planned_end";
    const remaining = ctx.queue.filter(
      (task) =>
        !status.done.has(task.task_id) &&
        (!ctx.plan.onlyRule || task.rule === ctx.plan.onlyRule),
    );
    const choice = await choose(ctx, status, remaining, pauses);
    if (ctx.signal.aborted) break;
    if ("task" in choice) {
      await start(ctx, choice.task, choice.probe);
      await ctx.task(choice.task);
      idleReason = undefined;
      continue;
    }
    await idle(ctx, choice, idleReason, remaining);
    idleReason = choice.reason;
  }
  return "signal";
}
async function idle(
  ctx: Schedule,
  choice: Extract<Choice, { reason: string }>,
  previous: string | undefined,
  remaining: QueueTask[],
) {
  if (choice.reason === "E05_QUOTA" || choice.reason === "E09_SIGN_IN")
    await deferQueue(ctx, remaining, choice.reason);
  const recheck = choice.reason === "queue_empty" ? ctx.recheck : undefined;
  const now = ctx.clock.now();
  const until = recheck
    ? Math.min(choice.until, now + queueRecheck)
    : choice.until;
  if (previous !== choice.reason)
    await ctx.store.append({
      actor: "system",
      event: "idle",
      data: {
        reason: choice.reason,
        until_ms: until,
      } satisfies IdleData,
    });
  await ctx.clock.sleep(Math.max(0, until - now), ctx.signal);
  if (recheck && !ctx.signal.aborted && ctx.clock.now() < choice.until)
    await recheck();
}
