import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { manualClock } from "./fixtures/wp7-clock.js";
import { observe } from "../src/workflow/telemetry.js";
import { heartbeatMs } from "../src/fixer/allowance.js";
import { policySha256 } from "../src/config/policy.js";
import { step, type RunFiles } from "../src/fixer/files.js";
import type { QueueTask } from "../src/picker/types.js";
import { sha256 } from "../src/store/canonical-json.js";
import type {
  AnalysisRecord,
  CommitRecord,
  PullRequestRecord,
  VerificationEvidence,
} from "../src/store/evidence-types.js";
import { verifyRun } from "../src/store/verify.js";
import { hour, minute } from "../src/store/verify-local.js";
import { history } from "../src/workflow/history.js";
import { remainingBudget } from "../src/workflow/budget.js";
import { findPlan, savePlan, type NightPlan } from "../src/workflow/plan.js";
import { runNight, type RunDeps } from "../src/workflow/run.js";
import { executeTask, runTaskWorkflow } from "../src/workflow/task.js";
import { openRunStore } from "../src/store/run-store.js";
import { readFile } from "node:fs/promises";
import { fixtureResponse, h09Policy } from "../src/gatekeeper/fuzz.js";
import { confirmMerge } from "../src/tools/confirm.js";
import { judgeTask } from "../src/tools/judge-one.js";
import { createSonar } from "../src/tools/sonar-check.js";
import { baseFor } from "../src/workflow/base.js";
import type { TaskServices } from "../src/workflow/task.js";

const startedMs = Date.parse("2026-12-20T17:00:00Z");
vi.setConfig({ testTimeout: 90_000 });
const durationMs = 13 * hour;
const id = "20261220T223000-a712";
const fork = "test-owner/arrow";
const project = "test-owner_arrow";
const base = "a".repeat(40);
const digest = (n: number, length: number) =>
  sha256(String(n)).slice(0, length);
const reportRules = ["python:S117", "python:S125", "python:S6397"];
const queue: QueueTask[] = Array.from({ length: 26 }, (_, i) => ({
  task_id: digest(i, 12),
  issue_key: `issue-${i}`,
  effort_min: 1,
  line: i + 1,
  file: i < 3 || i >= 24 ? "arrow/locales.py" : "arrow/arrow.py",
  rule:
    i >= 6 && i < 12 ? reportRules[i % reportRules.length]! : "python:S1192",
}));

function makeClock(launchSignal: AbortSignal, dir: string) {
  let now = startedMs;
  const observers = new Map<AbortSignal, { wakeAt: number; parked: boolean }>();
  async function advance(ms: number) {
    const target = now + ms;
    while (now < target) {
      let deadline = Date.now() + 20_000;
      let progress = "";
      const waitForReadyObservers = async (checkEvent: boolean) => {
        for (;;) {
          const last = (await history(dir)).at(-1);
          const currentProgress = `${last?.seq ?? "none"}:${[...observers]
            .map(
              ([signal, observer]) =>
                `${Number(signal.aborted)}:${Number(observer.parked)}:${observer.wakeAt}`,
            )
            .join(",")}`;
          if (currentProgress !== progress) {
            progress = currentProgress;
            deadline = Date.now() + 20_000;
          }
          const eventChecked =
            !checkEvent ||
            Boolean(last && now - Date.parse(last.ts) < 5 * minute);
          const observersReady = [...observers].every(
            ([signal, observer]) =>
              signal.aborted || (observer.parked && observer.wakeAt > now),
          );
          if (eventChecked && observersReady) return;
          if (Date.now() >= deadline) {
            const recent = (await history(dir)).slice(-5);
            throw new Error(
              `Simulated clock stalled at ${new Date(now).toISOString()} after event ${last ? `${last.event} (${last.ts})` : "<none>"}; last 5 events: ${recent.map(({ event, ts }) => `${event} (${ts})`).join(", ") || "<none>"}`,
            );
          }
          await delay(2);
        }
      };
      // Wait for all active observers before each step and after waking them.
      await waitForReadyObservers(false);
      now = Math.min(now + 5 * minute, target);
      for (const [signal, observer] of observers) {
        if (!signal.aborted && observer.wakeAt <= now) observer.parked = false;
      }
      await waitForReadyObservers(true);
    }
  }
  return {
    now: () => now,
    advance,
    async sleep(ms: number, signal?: AbortSignal) {
      if (signal === launchSignal) return advance(ms);
      const wakeAt = now + ms;
      const observer = signal
        ? (observers.get(signal) ?? { wakeAt, parked: true })
        : undefined;
      if (signal && observer) {
        observer.wakeAt = wakeAt;
        observer.parked = true;
        observers.set(signal, observer);
      }
      while (!signal?.aborted && now < wakeAt) await delay(2);
      if (observer) observer.parked = false;
    },
  };
}
type SimClock = ReturnType<typeof makeClock>;
function simServices(clock: Pick<SimClock, "now">) {
  const pulls = new Map<number, PullRequestRecord>();
  const analyses = new Map<string, AnalysisRecord>();
  const commits: CommitRecord[] = [];
  const time = () => new Date(clock.now()).toISOString();
  const open = async (files: RunFiles, i: number) => {
    const anchorEvent = (await history(files.dir)).at(-1)!;
    const anchor = { seq: anchorEvent.seq, hash: anchorEvent.hash };
    const pr = {
      headSha: digest(100 + i, 40),
      body: `fixture\n\nLog: ${id} seq ${anchor.seq} ${anchor.hash}`,
      createdAt: time(),
      mergeSha: null,
      mergedAt: null,
    };
    pulls.set(i, pr);
    const out = {
      pr_number: i,
      head_sha: pr.headSha,
      created_at: pr.createdAt,
      anchor,
    };
    await files.store.append({
      actor: "gatekeeper",
      event: "step.done",
      task_id: files.taskId,
      step: "P9",
      idem: sha256(`P9/${i}`),
      data: out,
    });
    const scan = { id: `pr-${i}`, revision: pr.headSha, time: time() };
    analyses.set(scan.id, scan);
    await files.store.append({
      actor: "gatekeeper",
      event: "step.done",
      task_id: files.taskId,
      step: "P10",
      idem: sha256(`P10/${i}`),
      data: {
        pr_number: i,
        project,
        scope: "pr",
        analysis_id: scan.id,
        analysed_sha: scan.revision,
        analysed_at: scan.time,
      },
    });
  };
  const merge = async (files: RunFiles, i: number) => {
    const pr = pulls.get(i)!;
    if (pr.mergeSha) return;
    const sha = digest(200 + i, 40);
    const when = time();
    pr.mergeSha = sha;
    pr.mergedAt = when;
    commits.push({
      sha,
      message: `Fixture squash\n\nHonest-Green-Key: ${digest(i, 64)}`,
    });
    await files.store.append({
      actor: "merge",
      event: "merge.done",
      task_id: files.taskId,
      step: "P12",
      data: { pr_number: i, merge_sha: sha, merged_at: when },
    });
  };
  const confirm = async (files: RunFiles, i: number) => {
    const revision = pulls.get(i)?.mergeSha ?? "";
    const scan = { id: `main-${i}`, revision, time: time() };
    analyses.set(scan.id, scan);
    await files.store.append({
      actor: "merge",
      event: "step.done",
      task_id: files.taskId,
      step: "P13",
      idem: sha256(`P13/${i}`),
      data: {
        project,
        scope: "main",
        analysis_id: scan.id,
        analysed_sha: scan.revision,
        analysed_at: scan.time,
      },
    });
    await files.store.append({
      actor: "clerk",
      event: "task.verdict",
      task_id: files.taskId,
      data: {
        verdict: "MERGED",
        merge_sha: revision,
        merge_idem: digest(i, 64),
      },
    });
  };
  const fetcher: typeof fetch = async (input) => {
    expect(new URL(String(input)).hostname).toBe("api.github.com");
    return Response.json(
      { sha: commits.at(-1)?.sha ?? base },
      { headers: { date: new Date(clock.now()).toUTCString() } },
    );
  };
  const evidence: VerificationEvidence = {
    mainCommits: async (scope) => {
      expect(scope).toEqual({
        fork,
        branch: "master",
        start: base,
        end: commits.at(-1)?.sha,
      });
      return commits;
    },
    pullRequest: async ({ number }) => pulls.get(number)!,
    analysis: async ({ id }) => analyses.get(id) ?? null,
  };
  return { evidence, fetcher, open, merge, confirm, pulls };
}
async function queueFixture(
  ...[store, , , announced]: Parameters<NonNullable<RunDeps["intake"]>>
) {
  const ids = queue.map((row) => row.task_id);
  if (!announced)
    await store.append({
      event: "queue.ready",
      actor: "picker",
      data: {
        task_ids: ids,
        first_five: ids.slice(0, 5),
        merge_count: 20,
        report_count: 6,
      },
    });
  return {
    runId: id,
    queue,
    total: queue.length,
    issues: [],
    rejected: [],
    analysisSha: base,
  };
}
class FixtureCrash extends Error {}

function simulateTasks(
  clock: SimClock,
  services: ReturnType<typeof simServices>,
) {
  let launches = 0;
  const task = async (files: RunFiles) => {
    const i = queue.findIndex(({ task_id }) => task_id === files.taskId);
    const seen = await history(files.dir);
    await step(
      files,
      "P6",
      "06-simulated.json",
      { i },
      (value) => value,
      async () => {
        if (i === 12) await shortLimit(files, clock, seen);
        launches++;
        return { done: true };
      },
    );
    if (i === 3 || i === 4) {
      await afterMerge(files, i, clock, services);
    } else if (i === 14 || i === 24) {
      await services.open(files, i);
      await files.store.append({
        actor: "clerk",
        event: "task.verdict",
        task_id: files.taskId,
        data: { verdict: "WOULD_MERGE" },
      });
    } else if (i === 15) {
      await files.store.append({
        actor: "system",
        event: "task.deferred",
        task_id: files.taskId,
        data: { reason: "E06_SONAR_TIMEOUT" },
      });
    } else {
      const code =
        i < 3
          ? "R13_SHAPE_MISMATCH"
          : ["R13_SHAPE_MISMATCH", "R19_INCOMPLETE_FIX", "R16_EMPTY_PATCH"][
              i % 3
            ]!;
      await files.store.append({
        actor: "clerk",
        event: "task.verdict",
        task_id: files.taskId,
        data: { verdict: "REFUSED", reasons: [code] },
      });
    }
  };
  return { task, launches: () => launches };
}
async function shortLimit(
  files: RunFiles,
  clock: SimClock,
  seen: Awaited<ReturnType<typeof history>>,
) {
  const waits = { actor: "fixer", task_id: files.taskId, step: "P6" } as const;
  if (
    !seen.some(
      (entry) => entry.event === "quota.wait" && entry.task_id === files.taskId,
    )
  ) {
    await files.store.append({
      ...waits,
      event: "quota.wait",
      data: {
        window: "5h",
        source: "limit_message",
        reset_ms: clock.now() + 15 * minute,
      },
    });
    await clock.advance(5 * minute);
    throw new FixtureCrash("quota wait");
  }
  await clock.advance(10 * minute);
  await files.store.append({
    ...waits,
    event: "quota.resume",
    data: { window: "5h", minutes_waited: 15, source: "limit_message" },
  });
}
async function afterMerge(
  files: RunFiles,
  i: number,
  clock: SimClock,
  services: ReturnType<typeof simServices>,
) {
  if (!services.pulls.has(i)) {
    await services.open(files, i);
    await services.merge(files, i);
    await files.store.append({
      actor: "merge",
      event: "step.start",
      step: "P13",
      task_id: files.taskId,
    });
    await clock.advance(15 * minute);
    await files.store.append({
      actor: "merge",
      event: "merge.hold",
      step: "P13",
      task_id: files.taskId,
    });
    if (i === 4) throw new FixtureCrash("merge hold");
  }
  await clock.advance(5 * minute);
  await services.confirm(files, i);
  if (i === 4)
    await files.store.append({
      actor: "merge",
      event: "merging.stopped",
      task_id: files.taskId,
      data: { reason: "new_main_issues" },
    });
  else
    await files.store.append({
      actor: "merge",
      event: "merge.hold_ended",
      task_id: files.taskId,
    });
}
function planFor(root: string): NightPlan {
  return {
    id,
    mode: "merge",
    onlyRule: null,
    startedMs,
    durationMs,
    maxTasks: 26,
    fiveHour: 2600,
    weekly: 8000,
    identity: { name: "Fixture", email: "f@example.invalid" },
    fixerSha: "fixture",
    policySha: policySha256,
    config: {
      fork,
      "project-key": project,
      "runs-root": root,
      clone: join(root, "clone"),
      "work-root": join(root, "work"),
      "sandbox-root": join(root, "sandbox"),
      "tirion-home": join(root, "tirion"),
      python38: "/python38",
      python313: "/python313",
    },
  };
}

it("records a failed hourly time check and keeps the observer cancellable", async () => {
  const root = await mkdtemp(join(tmpdir(), "wp7-time-check-"));
  const dir = join(root, id);
  const plan = planFor(root);
  const clock = manualClock(startedMs);
  const store = await openRunStore({
    runDir: dir,
    runId: id,
    launch: { stdin_closed: true },
    now: () => new Date(clock.now()),
  });
  const controller = new AbortController();
  try {
    const observing = observe({
      plan,
      store,
      clock,
      clockDate: async () => {
        throw new Error("fixture GitHub clock outage");
      },
      disk: async () => 20 * 1024 ** 3,
      signal: controller.signal,
    });
    clock.advance(hour);
    let events = await history(dir);
    for (
      let attempt = 0;
      attempt < 50 &&
      !events.some(({ data }) => data.reason === "github_time_unavailable");
      attempt++
    ) {
      await delay(2);
      events = await history(dir);
    }
    controller.abort();
    await observing;
    expect(
      events.filter(
        ({ event, data }) =>
          event === "error" && data.reason === "github_time_unavailable",
      ),
    ).toHaveLength(1);
    expect(events.some(({ event }) => event === "heartbeat")).toBe(true);
  } finally {
    controller.abort();
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("stops the heartbeat when unattended work passes the grace deadline", async () => {
  const root = await mkdtemp(join(tmpdir(), "wp7-heartbeat-grace-"));
  const dir = join(root, id);
  const plan = planFor(root);
  const clock = manualClock(startedMs + durationMs + 32 * minute);
  const store = await openRunStore({
    runDir: dir,
    runId: id,
    launch: { stdin_closed: true },
    now: () => new Date(clock.now()),
  });
  const controller = new AbortController();
  try {
    await store.append({
      actor: "picker",
      event: "idle",
      data: { reason: "queue_empty" },
    });
    const observing = observe({
      plan,
      store,
      clock,
      clockDate: async () => "fixture",
      disk: async () => 20 * 1024 ** 3,
      signal: controller.signal,
    });
    clock.advance(heartbeatMs);
    await observing;
    const events = await history(dir);
    expect(
      events.filter(
        ({ event, data }) =>
          event === "error" && data.reason === "work_exceeded_grace_period",
      ),
    ).toHaveLength(1);
    expect(events.filter(({ event }) => event === "heartbeat")).toHaveLength(0);
  } finally {
    controller.abort();
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("counts only same-launch quota waits toward the active task budget", async () => {
  const root = await mkdtemp(join(tmpdir(), "wp7-budget-clock-"));
  let now = startedMs;
  const store = await openRunStore({
    runDir: join(root, id),
    runId: id,
    launch: { stdin_closed: true },
    now: () => new Date(now),
  });
  try {
    await store.append({
      actor: "picker",
      event: "task.start",
      task_id: queue[0]!.task_id,
    });
    now += 40 * minute;
    await store.append({
      actor: "fixer",
      event: "quota.wait",
      task_id: queue[0]!.task_id,
      data: { launch: "launch-a", wake_ms: now + 50 * minute },
    });
    now += 50 * minute;
    await store.append({
      actor: "fixer",
      event: "quota.resume",
      task_id: queue[0]!.task_id,
      data: { launch: "launch-b" },
    });
    await store.append({
      actor: "fixer",
      event: "quota.resume",
      task_id: queue[0]!.task_id,
      data: { launch: "launch-a" },
    });
    now += 4 * minute;
    expect(remainingBudget(await history(join(root, id)), now)?.ms).toBe(
      minute,
    );
    now += minute;
    expect(remainingBudget(await history(join(root, id)), now)?.ms).toBe(0);
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("refuses a recovered task that already exceeded its P4–P12 active budget before making any service call", async () => {
  const root = await mkdtemp(join(tmpdir(), "wp7-budget-"));
  const plan = planFor(root);
  const dir = join(root, id);
  let now = startedMs;
  const store = await openRunStore({
    runDir: dir,
    runId: id,
    launch: { stdin_closed: true },
    now: () => new Date(now),
  });
  const taskId = queue[0]!.task_id;
  try {
    await store.append({
      actor: "picker",
      event: "task.start",
      task_id: taskId,
    });
    await store.append({
      actor: "fixer",
      event: "quota.wait",
      task_id: taskId,
      step: "P6",
      data: { launch: "fixture", wake_ms: now + 15 * minute },
    });
    now += 15 * minute;
    await store.append({
      actor: "fixer",
      event: "quota.resume",
      task_id: taskId,
      step: "P6",
      data: { launch: "fixture" },
    });
    now += 46 * minute;
    let calls = 0;
    const clock = {
      now: () => now,
      sleep: async (_ms: number, signal?: AbortSignal) => {
        if (signal && !signal.aborted)
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
      },
    };
    await executeTask(
      { dir, runId: id, taskId, prefix: `tasks/${taskId}`, store },
      plan,
      {
        clock,
        signal: new AbortController().signal,
        fetch: async () => {
          calls++;
          throw new Error("over-budget calls are forbidden");
        },
      },
    );
    expect(calls).toBe(0);
    const entries = await history(dir);
    expect(
      entries.filter(({ event }) => event === "task.verdict"),
    ).toMatchObject([
      { data: { verdict: "REFUSED", reasons: ["E01_FIXER_TIMEOUT"] } },
    ]);
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("defers past-grace, signalled and unexpectedly failed tasks with one honest outcome each", async () => {
  const root = await mkdtemp(join(tmpdir(), "wp7-stop-"));
  const plan = planFor(root);
  const dir = join(root, id);
  const store = await openRunStore({
    runDir: dir,
    runId: id,
    launch: { stdin_closed: true },
  });
  try {
    const scenarios = [
      "planned_end_grace_expired",
      "interrupted",
      "unexpected_error",
    ];
    let network = 0;
    for (const [i, reason] of scenarios.entries()) {
      const taskId = queue[i]!.task_id;
      const stop = new AbortController();
      if (i === 1) stop.abort("SIGTERM");
      const clock = {
        now: () => (i === 0 ? startedMs + durationMs + 31 * minute : startedMs),
        sleep: async (_ms: number, signal?: AbortSignal) => {
          if (signal && !signal.aborted)
            await new Promise<void>((resolve) =>
              signal.addEventListener("abort", () => resolve(), { once: true }),
            );
        },
      };
      await executeTask(
        { dir, runId: id, taskId, prefix: `tasks/${taskId}`, store },
        plan,
        {
          clock,
          signal: stop.signal,
          fetch: async () => {
            network++;
            throw new Error("fixture GitHub unavailable");
          },
        },
      );
      const outcomes = (await history(dir)).filter(
        ({ event, task_id }) => event === "task.deferred" && task_id === taskId,
      );
      expect(outcomes).toMatchObject([{ data: { reason } }]);
      if (i === 2)
        expect(outcomes[0]?.data).toMatchObject({
          unexpected: true,
          error: "fixture GitHub unavailable",
        });
    }
    expect(network).toBe(1);
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("checkpoints the Omega task and loops from Fixer only when Judge requests a new base", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wp7-omega-"));
  const store = await openRunStore({
    runDir: dir,
    runId: id,
    launch: { stdin_closed: true },
  });
  const taskId = queue[0]!.task_id;
  const prefix = `tasks/${taskId}`;
  const visited: string[] = [];
  let retry = true;
  const operations = {
    fix: async () => {
      visited.push("fix");
    },
    witness: async () => {
      visited.push("witness");
    },
    judge: async () => {
      visited.push("judge");
      const result = retry;
      retry = false;
      return result;
    },
  };
  try {
    await runTaskWorkflow(
      { dir, runId: id, taskId, prefix, store },
      operations,
    );
    await expect(
      readFile(join(dir, prefix, "04-workflow.json"), "utf8"),
    ).resolves.toContain('"phase":"finished"');
    expect(visited).toEqual([
      "fix",
      "witness",
      "judge",
      "fix",
      "witness",
      "judge",
    ]);
    visited.length = 0;
    await runTaskWorkflow(
      { dir, runId: id, taskId, prefix, store },
      operations,
    );
    expect(visited).toEqual(["fix", "witness", "judge"]);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("paces and accounts for 26 tasks over a supervised night with two resumed waits", async () => {
  const root = await mkdtemp(join(tmpdir(), "wp7-night-"));
  const signal = new AbortController().signal;
  const clock = makeClock(signal, join(root, id));
  const sim = simServices(clock);
  const fake = simulateTasks(clock, sim);
  const plan = planFor(root);
  const deps: RunDeps = {
    clock,
    fetch: sim.fetcher,
    cleanup: async () => {},
    disk: async () => 20 * 1024 ** 3,
    intake: queueFixture,
    recheck: async () => {},
    task: fake.task,
    credentials: () => ({
      knownValues: [],
      secrets: {
        GEMINI_API_KEY: undefined,
        GITHUB_TOKEN_FORK: undefined,
        GROQ_API_KEY: undefined,
        SONAR_TOKEN: undefined,
      },
    }),
  };
  const launch = { stdin: true, signal };
  const resumed = { ...launch, source: "supervise.sh" as const };
  try {
    await savePlan(plan);
    await expect(runNight(plan, launch, deps)).rejects.toThrow("merge hold");
    await expect(
      runNight(await findPlan({ root }), resumed, deps),
    ).rejects.toThrow("quota wait");
    await runNight(await findPlan({ root }), resumed, deps);
    const dir = join(root, id);
    const events = await history(dir);
    const starts = events.filter(({ event }) => event === "task.start");
    expect(starts).toHaveLength(26);
    expect(new Set(starts.map(({ task_id }) => task_id)).size).toBe(26);
    expect(
      starts.every(
        (entry, i) =>
          i === 0 ||
          Date.parse(entry.ts) - Date.parse(starts[i - 1]!.ts) >= 30 * minute,
      ),
    ).toBe(true);
    expect(fake.launches()).toBe(26);
    expect(
      events.filter(
        ({ event, step }) => event === "step.done" && step === "P6",
      ),
    ).toHaveLength(26);
    expect(
      events.filter(
        ({ event }) => event === "task.verdict" || event === "task.deferred",
      ),
    ).toHaveLength(26);
    expect(events.filter(({ event }) => event === "run.resumed")).toHaveLength(
      2,
    );
    expect(
      events.some(
        ({ event, data }) =>
          event === "heartbeat" &&
          data.waiting_for === "quota.wait" &&
          data.step === "P6",
      ),
    ).toBe(true);
    expect(
      events.some(
        ({ event, data }) =>
          event === "heartbeat" &&
          data.waiting_for === "merge.hold" &&
          data.step === "P13",
      ),
    ).toBe(true);
    expect(events.filter(({ event }) => event === "file.paused")).toHaveLength(
      1,
    );
    expect(
      events.filter(({ event }) => event === "file.unpaused"),
    ).toHaveLength(1);
    expect(starts.filter(({ data }) => data.probe === true)).toHaveLength(1);
    expect(
      events.filter(({ event }) => event === "merging.stopped"),
    ).toHaveLength(1);
    const checks = await verifyRun({
      runDir: dir,
      runId: id,
      minHours: 13,
      evidence: sim.evidence,
    });
    expect(checks.filter(({ status }) => status !== "PASS")).toEqual([]);
    await expect(findPlan({ root })).rejects.toThrow("found 0");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

const mainResponse = () =>
  Response.json(
    { sha: base },
    { headers: { date: new Date(startedMs).toUTCString() } },
  );
const offline = () => {
  throw new Error("fixture GitHub offline");
};

async function withEmptyNight(
  test: (ctx: {
    plan: NightPlan;
    deps: RunDeps;
    launch: { stdin: boolean; signal: AbortSignal };
    clock: ReturnType<typeof manualClock>;
    dir: string;
  }) => Promise<void>,
  overrides: Partial<NightPlan> = {},
) {
  const root = await mkdtemp(join(tmpdir(), "wp7-ending-"));
  const plan = { ...planFor(root), durationMs: 31 * minute, ...overrides };
  const launch = { stdin: true, signal: new AbortController().signal };
  const clock = manualClock(plan.startedMs);
  const deps: RunDeps = {
    clock: {
      now: clock.now,
      async sleep(ms, signal) {
        if (!signal || signal === launch.signal) clock.advance(ms);
        else await clock.sleep(ms, signal);
      },
    },
    credentials: () => ({
      knownValues: [],
      secrets: {
        GEMINI_API_KEY: undefined,
        GITHUB_TOKEN_FORK: undefined,
        GROQ_API_KEY: undefined,
        SONAR_TOKEN: undefined,
      },
    }),
    intake: vi.fn(async () => ({
      runId: id,
      queue: [],
      total: 0,
      issues: [],
      rejected: [],
      analysisSha: base,
    })),
    disk: async () => 20 * 1024 ** 3,
  };
  try {
    await test({ plan, deps, launch, clock, dir: join(root, plan.id) });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const stoppedNightPrTime = "2026-12-19T10:00:00Z";
const stoppedNightMergeTime = Date.parse(stoppedNightPrTime) - 45 * minute;

async function judgeStoppedNightTask(
  files: RunFiles,
  sonar: TaskServices["fetch"],
  clock: TaskServices["clock"],
  mergeSha: string,
) {
  const repository = join(files.dir, "objects.git");
  const taskDir = join(files.dir, files.prefix);
  await cp(
    fileURLToPath(new URL("./fixtures/evidence/H09/", import.meta.url)),
    taskDir,
    { recursive: true },
  );
  await mkdir(join(repository, "objects"), { recursive: true });
  const script = `#!${process.execPath}\nimport ${JSON.stringify(new URL("./fixtures/wp6-gh.mjs", import.meta.url).href)};\n`;
  const gh = join(files.dir, "gh");
  await writeFile(gh, script, { mode: 0o700 });
  const state = join(files.dir, "github.json");
  await writeFile(
    state,
    JSON.stringify({
      creates: 0,
      merges: 0,
      pushes: 0,
      calls: [],
      commit: { sha: mergeSha },
    }),
  );
  const verdict = await judgeTask(files, h09Policy, {
    repository,
    gh,
    git: gh,
    token: () => "fixture-credential-42",
    sonar: createSonar(h09Policy.project, sonar),
    clock: { now: clock.now, sleep: (ms) => clock.sleep(ms) },
    night: true,
  });
  expect(verdict.verdict).toBe("WOULD_MERGE");
  expect(JSON.parse(await readFile(state, "utf8"))).toMatchObject({
    creates: 1,
    merges: 0,
    calls: ["list", "push", "create", "list"],
  });
}

it("continues a merge night on the last analysed base when P13 times out", async () => {
  await withEmptyNight(
    async ({ plan, deps, launch, dir, clock }) => {
      Object.assign(plan.config, {
        fork: h09Policy.fork,
        "project-key": h09Policy.project,
      });
      const oldBase: string = JSON.parse(
        await fixtureResponse("gh-ref-master.json"),
      ).object.sha;
      const analyses = JSON.parse(await fixtureResponse("sonar-analyses.json"));
      analyses.analyses[0].revision = oldBase;
      const prs = JSON.parse(await fixtureResponse("sonar-pr-list-arrow.json"));
      const patch = JSON.parse(
        await readFile(
          new URL("./fixtures/evidence/H09/07-patch.json", import.meta.url),
          "utf8",
        ),
      ).output;
      Object.assign(prs.pullRequests[0], {
        branch: `hg/${plan.id.slice(-4)}/${h09Policy.taskId}`,
        analysisDate: stoppedNightPrTime.replace("Z", "+0000"),
        commit: { ...prs.pullRequests[0].commit, sha: patch.head_sha },
      });
      const services = simServices(clock);
      const tasks = [queue[0]!, { ...queue[3]!, task_id: h09Policy.taskId }];
      const main = () => services.pulls.get(1)?.mergeSha ?? oldBase;
      deps.fetch = async (input) => {
        const url = new URL(String(input));
        if (url.hostname === "api.github.com")
          return Response.json(
            { sha: main() },
            { headers: { date: new Date(clock.now()).toUTCString() } },
          );
        if (
          url.pathname.endsWith("/search") &&
          url.pathname.includes("project_analyses")
        )
          return Response.json(analyses);
        if (url.pathname.endsWith("/list")) return Response.json(prs);
        return new Response(
          await fixtureResponse(
            url.pathname.endsWith("/project_status")
              ? "sonar-gate-ok.json"
              : "sonar-pr-issues-none.json",
          ),
        );
      };
      deps.recheck = async () => {};
      deps.intake = async (store) => {
        await store.append({
          actor: "picker",
          event: "queue.ready",
          data: { task_ids: tasks.map((task) => task.task_id) },
        });
        return {
          runId: plan.id,
          queue: tasks,
          total: 2,
          issues: [],
          rejected: [],
          analysisSha: oldBase,
        };
      };
      deps.task = async (files, night, svc) => {
        expect(await baseFor(files, night, svc, svc.signal)).toBe(oldBase);
        if (files.taskId === h09Policy.taskId) {
          await judgeStoppedNightTask(files, svc.fetch, svc.clock, main());
          return;
        }
        await services.open(files, 1);
        await services.merge(files, 1);
        await confirmMerge(
          {
            pr_number: 1,
            merge_sha: main(),
            merged_at: new Date(clock.now()).toISOString(),
          },
          tasks[0]!.issue_key,
          createSonar(plan.config["project-key"], svc.fetch),
          { now: svc.clock.now, sleep: (ms) => svc.clock.sleep(ms) },
          async (event, reason) => {
            await files.store.append({
              actor: "merge",
              event,
              step: "P13",
              task_id: files.taskId,
              data: { reason, merge_sha: main() },
            });
          },
        );
        await files.store.append({
          actor: "clerk",
          event: "task.verdict",
          task_id: files.taskId,
          data: { verdict: "MERGED", merge_sha: main() },
        });
      };
      await runNight(plan, launch, deps);
      const events = await history(dir);
      const merges = events.filter(({ event }) => event === "merge.done");
      expect(merges).toHaveLength(1);
      const stops = events.filter(({ event }) => event === "merging.stopped");
      expect(stops).toMatchObject([
        {
          task_id: tasks[0]!.task_id,
          data: { reason: "main_analysis_timeout" },
        },
      ]);
      expect(Date.parse(stops[0]!.ts) - Date.parse(merges[0]!.ts)).toBe(
        45 * minute,
      );
      expect(
        events.filter(({ event }) => event === "task.verdict"),
      ).toMatchObject([
        { data: { verdict: "MERGED" } },
        { task_id: h09Policy.taskId, data: { verdict: "WOULD_MERGE" } },
      ]);
    },
    {
      id: h09Policy.runId,
      startedMs: stoppedNightMergeTime,
      durationMs: 90 * minute,
      maxTasks: 2,
    },
  );
});

it("skips idle Sonar rechecks for an explicitly pinned source", async () => {
  await withEmptyNight(async ({ plan, launch, deps, dir }) => {
    plan.config.from = join(dir, "pinned-source");
    const fetch = vi.fn<typeof globalThis.fetch>(async () => mainResponse());
    const recheck = vi.fn(async () => {});
    deps.fetch = fetch;
    deps.recheck = recheck;
    await runNight(plan, launch, deps);
    expect(recheck).not.toHaveBeenCalled();
    expect(deps.intake).toHaveBeenCalledOnce();
    expect(deps.intake).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ from: plan.config.from }),
      plan.id,
      false,
    );
    expect(fetch).toHaveBeenCalledTimes(3);
    expect((await history(dir)).at(-1)?.event).toBe("run.end");
  });
});

it("does not start unattended work until the initial GitHub read succeeds", async () => {
  await withEmptyNight(async ({ plan, launch, deps, dir }) => {
    deps.fetch = async () => offline();
    await expect(runNight(plan, launch, deps)).rejects.toThrow(
      "fixture GitHub offline",
    );
    expect(deps.intake).not.toHaveBeenCalled();
    expect(await history(dir)).toEqual([]);
    deps.recheck = async () => {};
    deps.fetch = async () => mainResponse();
    await runNight(plan, launch, deps);
    expect(
      (await history(dir)).filter(({ event }) => event === "run.start"),
    ).toHaveLength(1);
  });
});

it.each([false, true])(
  "backs off final GitHub reads for up to 15 minutes (persistent outage: %s)",
  async (persistent) => {
    await withEmptyNight(async ({ plan, launch, deps, dir, clock }) => {
      const watched: number[] = [];
      deps.recheck = async () => {};
      deps.fetch = async () => {
        if (clock.now() === startedMs) return mainResponse();
        watched.push(clock.now());
        if (!persistent && watched.length === 9) return mainResponse();
        return offline();
      };
      const run = runNight(plan, launch, deps);
      if (persistent)
        await expect(run).rejects.toThrow("fixture GitHub offline");
      else await run;
      const log = await history(dir);
      const waits = watched.slice(1).map((at, i) => at - watched[i]!);
      expect(waits.slice(0, 5)).toEqual([
        5_000, 10_000, 20_000, 40_000, 60_000,
      ]);
      expect(clock.now() - watched[0]!).toBe(
        persistent ? 15 * minute : 315_000,
      );
      expect(
        log.filter(({ event }) => event === "unattended.end"),
      ).toHaveLength(1);
      expect(
        log.filter(({ data }) => data.reason === "final_main_read_retry"),
      ).toHaveLength(persistent ? watched.length : watched.length - 1);
      expect(log.filter(({ event }) => event === "run.resumed")).toEqual([]);
      expect(log.filter(({ event }) => event === "run.end")).toMatchObject(
        persistent ? [] : [{ data: { main_end_sha: base } }],
      );
      expect(await readFile(join(dir, "night-shift.log"), "utf8")).toContain(
        "final GitHub main read failed; retrying in 5000 ms",
      );
    });
  },
);

it("after unattended.end resumes only finalization, not intake, telemetry or task work", async () => {
  await withEmptyNight(async ({ plan, launch, deps, dir }) => {
    const store = await openRunStore({
      runDir: dir,
      runId: id,
      launch: { stdin_closed: true },
    });
    await store.append({
      event: "unattended.begin",
      actor: "system",
      data: { window_id: "old", stdin_closed: true },
    });
    await store.append({
      event: "unattended.end",
      actor: "system",
      data: { window_id: "old", reason: "planned_end" },
    });
    await store.close();
    const fetch = vi.fn<typeof globalThis.fetch>(async () => mainResponse());
    await runNight(
      plan,
      { ...launch, source: "supervise.sh" },
      { ...deps, fetch },
    );
    expect(fetch).toHaveBeenCalledOnce();
    expect(deps.intake).not.toHaveBeenCalled();
    expect((await history(dir)).map(({ event }) => event)).toEqual([
      "run.start",
      "unattended.begin",
      "unattended.end",
      "run.resumed",
      "run.end",
    ]);
    await expect(runNight(plan, launch, deps)).rejects.toThrow(
      "Run already finished",
    );
  });
});

it.each([-1, 12])(
  "does not change the pinned queue on a Sonar recheck (total: %i)",
  async (total) => {
    await withEmptyNight(async ({ plan, launch, deps, dir }) => {
      const fetch = vi.fn<typeof globalThis.fetch>(async (url, options) => {
        if (new URL(String(url)).hostname === "api.github.com")
          return mainResponse();
        expect(new Headers(options?.headers).get("authorization")).toBe(
          "Bearer fixture-sonar",
        );
        return Response.json({ total });
      });
      const captured = deps.credentials!();
      captured.secrets.SONAR_TOKEN = "fixture-sonar";
      deps.credentials = () => captured;
      const task = vi.fn<NonNullable<RunDeps["task"]>>();
      await runNight(plan, launch, { ...deps, fetch, task });
      expect(deps.intake).toHaveBeenCalledOnce();
      expect(task).not.toHaveBeenCalled();
      const log = await history(dir);
      expect(
        log.filter(({ data }) => data.reason === "queue_recheck_failed"),
      ).toHaveLength(total < 0 ? 1 : 0);
      expect(
        log.filter(({ data }) => data.reason === "queue_rechecked"),
      ).toMatchObject(total < 0 ? [] : [{ data: { open_issues: total } }]);
      expect(log.at(-1)?.event).toBe("run.end");
    });
  },
);

it.each(["manual", "supervise.sh"] as const)(
  "resumes %s through a GitHub time outage without re-announcing intake",
  async (source) => {
    await withEmptyNight(async ({ plan, launch, deps, dir }) => {
      const store = await openRunStore({
        runDir: dir,
        runId: id,
        launch: { stdin_closed: true },
      });
      await store.append({
        event: "unattended.begin",
        actor: "system",
        data: { window_id: "old", stdin_closed: true },
      });
      await store.append({
        event: "queue.ready",
        actor: "picker",
        data: { task_ids: [], first_five: [], merge_count: 0, report_count: 0 },
      });
      await store.close();
      plan.config.from = "/fixture/saved-intake";
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockRejectedValueOnce(new Error("offline"))
        .mockImplementation(async () => mainResponse());
      await runNight(plan, { ...launch, source }, { ...deps, fetch });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(deps.intake).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ from: plan.config.from }),
        id,
        true,
      );
      const log = await history(dir);
      expect(
        log.filter(({ event }) => event === "unattended.begin"),
      ).toHaveLength(source === "manual" ? 2 : 1);
      const manualRestart = log.find(
        ({ event, data }) =>
          event === "unattended.end" && data.reason === "manual_restart",
      );
      expect(manualRestart?.data.window_id).toBe(
        source === "manual" ? "old" : undefined,
      );
      if (source === "manual") {
        expect(manualRestart!.seq).toBeLessThan(
          log.find(
            ({ event, data }) =>
              event === "unattended.begin" && data.window_id !== "old",
          )!.seq,
        );
      }
      expect(
        log.filter(({ data }) => data.reason === "github_time_unavailable"),
      ).toHaveLength(1);
      expect(log.at(-1)?.event).toBe("run.end");
    });
  },
);

it("reports idle, working and waiting heartbeats, retries GitHub time, and stops at grace", async () => {
  await withEmptyNight(async ({ plan, clock, dir }) => {
    plan.durationMs = hour;
    const store = await openRunStore({
      runDir: dir,
      runId: id,
      launch: { stdin_closed: true },
      now: () => new Date(clock.now()),
    });
    const controller = new AbortController();
    const github = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(new Date(startedMs).toUTCString());
    const taskId = queue[0]!.task_id;
    const waitFor = async (event: string, count = 1) => {
      const until = performance.now() + 15_000;
      do {
        const found = (await history(dir)).filter((row) => row.event === event);
        if (found.length >= count) return found[count - 1]!;
        await new Promise<void>((resolve) => setImmediate(resolve));
      } while (performance.now() < until);
      throw new Error(`Missing ${event} #${count}`);
    };
    plan.config["work-root"] = dir;
    const observer = observe({
      plan,
      store,
      clock,
      clockDate: github,
      signal: controller.signal,
    });
    void observer.catch(() => undefined);
    try {
      await store.append({
        event: "idle",
        actor: "system",
        data: { reason: "pacing" },
      });
      await clock.asleep();
      clock.advance(heartbeatMs);
      expect((await waitFor("heartbeat")).data).toMatchObject({
        task_id: null,
        step: null,
        waiting_for: "pacing",
      });
      await store.append({
        event: "task.start",
        actor: "picker",
        task_id: taskId,
      });
      const step = await store.append({
        event: "step.start",
        actor: "fixer",
        task_id: taskId,
        step: "P6",
      });
      await clock.asleep();
      clock.advance(heartbeatMs);
      expect((await waitFor("heartbeat", 2)).data).toMatchObject({
        task_id: taskId,
        step: "P6",
        since: step.ts,
        waiting_for: null,
      });
      const wait = await store.append({
        event: "quota.wait",
        actor: "fixer",
        task_id: taskId,
        step: "P6",
      });
      await clock.asleep();
      clock.advance(hour - 2 * heartbeatMs);
      expect((await waitFor("heartbeat", 3)).data).toMatchObject({
        task_id: taskId,
        step: "P6",
        since: wait.ts,
        waiting_for: "quota.wait",
      });
      expect((await waitFor("error")).data.reason).toBe(
        "github_time_unavailable",
      );
      await clock.asleep();
      clock.advance(heartbeatMs);
      expect((await waitFor("time.check")).data.github_date).toBe(
        new Date(startedMs).toUTCString(),
      );
      await clock.asleep();
      clock.advance(31 * minute);
      expect((await waitFor("error", 2)).data.reason).toBe(
        "work_exceeded_grace_period",
      );
      await observer;
      expect(github).toHaveBeenCalledTimes(2);
    } finally {
      controller.abort();
      await observer;
      await store.close();
    }
  });
});
