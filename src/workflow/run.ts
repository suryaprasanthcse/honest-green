import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { policy } from "../config/policy.js";
import { initialAllowance } from "../fixer/allowance.js";
import { loadJson } from "../fixer/files.js";
import type { RunFiles } from "../fixer/files.js";
import { intakeInto } from "../picker/intake.js";
import { createSonarClient } from "../picker/sonar-client.js";
import type { RunEvent, RestartSource } from "../store/event-types.js";
import { type RunStore, openRunStore } from "../store/run-store.js";
import { minute } from "../store/verify-local.js";
import { history } from "./history.js";
import { planDir, type NightPlan } from "./plan.js";
import { schedule } from "./schedule.js";
import {
  boundedFetch,
  credentials,
  diskBytes,
  nightClock,
  readMain,
  type NightClock,
} from "./services.js";
import { cleanupSettledTask, executeTask, type TaskServices } from "./task.js";
import { observe, timeCheck } from "./telemetry.js";

export type RunDeps = {
  clock?: NightClock;
  fetch?: typeof fetch;
  disk?: typeof diskBytes;
  task?: typeof executeTask;
  cleanup?: typeof cleanupSettledTask;
  intake?: typeof intakeInto;
  credentials?: typeof credentials;
  taskServices?: Partial<TaskServices>;
  recheck?: () => Promise<void>;
};
type Launch = { stdin: boolean; source?: RestartSource; signal: AbortSignal };
function window(events: readonly RunEvent[]) {
  const boundary = events
    .filter(
      ({ event }) => event === "unattended.begin" || event === "unattended.end",
    )
    .at(-1);
  return typeof boundary?.data.window_id === "string"
    ? {
        id: boundary.data.window_id,
        ended: boundary.event === "unattended.end",
      }
    : null;
}
async function begin(store: RunStore, events: RunEvent[], launch: Launch) {
  const previous = window(events);
  if (previous && (previous.ended || launch.source === "supervise.sh"))
    return previous;
  if (previous && !previous.ended)
    await endWindow(store, previous.id, "manual_restart");
  const id = randomUUID();
  await store.append({
    event: "unattended.begin",
    actor: "system",
    data: { window_id: id, stdin_closed: launch.stdin },
  });
  return { id, ended: false };
}
async function endWindow(store: RunStore, id: string, reason: string) {
  await store.append({
    event: "unattended.end",
    actor: "system",
    data: { window_id: id, reason },
  });
}

async function runQueue(
  plan: NightPlan,
  store: RunStore,
  launch: Launch,
  deps: RunDeps,
) {
  const dir = planDir(plan);
  const { secrets } = (deps.credentials ?? credentials)();
  const clock = deps.clock ?? nightClock;
  const fetcher = deps.fetch ?? globalThis.fetch;
  const fetch = boundedFetch(fetcher);
  const config = plan.config;
  const events = await history(dir);
  if (!(await loadJson(join(dir, "quota.json"))))
    await store.writeArtifact(
      "quota.json",
      initialAllowance(
        { fiveHour: plan.fiveHour, weekly: plan.weekly },
        clock.now(),
      ),
    );
  const queue = (
    await (deps.intake ?? intakeInto)(
      store,
      {
        runDir: dir,
        fork: config.fork,
        projectKey: config["project-key"],
        stdinClosed: launch.stdin,
        fetch,
        sleep: (ms) => clock.sleep(ms),
        ...(config.from ? { from: config.from } : {}),
        ...(secrets.SONAR_TOKEN ? { token: secrets.SONAR_TOKEN } : {}),
      },
      plan.id,
      events.some(({ event }) => event === "queue.ready"),
    )
  ).queue;
  const files = (taskId: string): RunFiles => ({
    dir,
    runId: plan.id,
    taskId,
    prefix: `tasks/${taskId}`,
    store,
  });
  const recheck =
    deps.recheck ??
    (() =>
      idleRecheck(
        store,
        config["project-key"],
        fetch,
        clock,
        secrets.SONAR_TOKEN,
      ));
  return schedule({
    plan,
    ...(config.from ? {} : { recheck }),
    store,
    queue,
    clock,
    signal: launch.signal,
    ...(deps.disk ? { disk: deps.disk } : {}),
    task: (task) =>
      (deps.task ?? executeTask)(files(task.task_id), plan, {
        clock,
        fetch: fetcher,
        signal: launch.signal,
        sonarToken: secrets.SONAR_TOKEN,
        forkToken: secrets.GITHUB_TOKEN_FORK,
        ...deps.taskServices,
      }),
    cleanup: (task) =>
      (deps.cleanup ?? cleanupSettledTask)(plan, files(task.task_id)),
  });
}
async function idleRecheck(
  store: RunStore,
  project: string,
  fetch: typeof globalThis.fetch,
  clock: NightClock,
  token?: string,
) {
  const client = createSonarClient({
    fetch,
    sleep: clock.sleep,
    ...(token ? { token } : {}),
  });
  try {
    const result = await client.getIssues(project, 1);
    const { total } = result.value;
    if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0)
      throw new Error("Invalid issue count");
    await store.append({
      actor: "picker",
      event: "idle",
      data: { reason: "queue_rechecked", open_issues: total },
    });
  } catch {
    await store.append({
      actor: "picker",
      event: "error",
      data: { reason: "queue_recheck_failed" },
    });
  }
}

type ReadMain = (signal?: AbortSignal) => ReturnType<typeof readMain>;

async function readFinalMain(
  store: RunStore,
  clock: NightClock,
  main: ReadMain,
) {
  const deadline = clock.now() + 15 * minute;
  let delay = 5_000;
  while (true) {
    try {
      return await main(
        AbortSignal.timeout(Math.max(1, deadline - clock.now())),
      );
    } catch (error) {
      const wait = Math.min(delay, deadline - clock.now());
      if (wait <= 0) throw error;
      await store.append({
        actor: "system",
        event: "error",
        data: { reason: "final_main_read_retry", retry_in_ms: wait },
      });
      await clock.sleep(Math.max(0, Math.min(wait, deadline - clock.now())));
      if (clock.now() >= deadline) throw error;
      delay = Math.min(delay * 2, minute);
    }
  }
}

async function windowRun(
  plan: NightPlan,
  store: RunStore,
  launch: Launch,
  deps: RunDeps,
  main: ReadMain,
  initial: Awaited<ReturnType<typeof readMain>> | undefined,
) {
  const clock = deps.clock ?? nightClock;
  const active = await begin(store, await history(planDir(plan)), launch);
  if (!active.ended) {
    const sample = initial ?? (await main().catch(() => null));
    if (sample) await timeCheck(store, clock, sample);
    else
      await store.append({
        actor: "system",
        event: "error",
        data: { reason: "github_time_unavailable" },
      });
    const stop = new AbortController();
    const telemetry = observe({
      plan,
      store,
      clock,
      main,
      signal: stop.signal,
      ...(deps.disk ? { disk: deps.disk } : {}),
    });
    // Keep the observer in the same process and surface failures rather than detaching it.
    void telemetry.catch(() => undefined);
    let reason: string;
    try {
      reason = await runQueue(plan, store, launch, deps);
    } finally {
      stop.abort();
      await telemetry;
    }
    if (launch.signal.aborted)
      reason = String(launch.signal.reason ?? "signal");
    await endWindow(store, active.id, reason);
  }
  const final = await readFinalMain(store, clock, main);
  await store.append({
    actor: "system",
    event: "run.end",
    data: { main_end_sha: final.sha },
  });
}

export async function runNight(
  plan: NightPlan,
  launch: Launch,
  deps: RunDeps = {},
) {
  const clock = deps.clock ?? nightClock;
  const captured = (deps.credentials ?? credentials)();
  const pinnedDeps = { ...deps, credentials: () => captured };
  const main: ReadMain = (signal) =>
    readMain(
      plan.config.fork,
      boundedFetch(deps.fetch ?? globalThis.fetch, signal),
    );
  let initial: Awaited<ReturnType<typeof readMain>> | undefined;
  const dir = planDir(plan);
  const store = await openRunStore({
    runDir: dir,
    runId: plan.id,
    now: () => new Date(clock.now()),
    knownValues: captured.knownValues,
    launch: async (prior) => {
      if (prior.some(({ event }) => event === "run.end"))
        throw new Error("Run already finished");
      const evidence = {
        stdin_closed: launch.stdin,
        ...(launch.source ? { restart_source: launch.source } : {}),
      };
      if (prior.length) return evidence;
      initial = await main();
      return {
        ...evidence,
        fork: plan.config.fork,
        branch: policy.mainBranch,
        main_start_sha: initial.sha,
        mode: plan.mode,
        planned_ms: plan.durationMs,
      };
    },
  });
  try {
    await windowRun(plan, store, launch, pinnedDeps, main, initial);
  } finally {
    await store.close();
  }
}
