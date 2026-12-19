import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { policy, policySha256 } from "../src/config/policy.js";
import * as stages from "../src/fixer/stages.js";
import { readFixTemplate } from "../src/fixer/fix-one.js";
import { readJob, TaskInterrupted } from "../src/fixer/job.js";
import { loadFixerConfig } from "../src/fixer/provider.js";
import { openRunStore } from "../src/store/run-store.js";
import { BaseMoved } from "../src/tools/pull-request.js";
import * as judge from "../src/tools/judge-one.js";
import * as witness from "../src/witness/witness-one.js";
import {
  executeTask,
  fixerDigest,
  workspaceName,
  type TaskServices,
} from "../src/workflow/task.js";
import { history } from "../src/workflow/history.js";
import { grace } from "../src/workflow/schedule.js";
import type { NightPlan } from "../src/workflow/plan.js";
import { manualClock } from "./fixtures/wp7-clock.js";

const startedMs = Date.parse("2026-12-20T17:00:00Z");
const runId = "20261220T223000-a712";
const taskId = "123456789abc";
const base = "a".repeat(40);
const newer = "b".repeat(40);
const shaDate = new Date(startedMs).toUTCString();
const identity = {
  pid: 777,
  startTicks: "10",
  bootId: "fixture",
  host: "fixture",
};

afterEach(() => vi.restoreAllMocks());

async function throwOnAbort(signal: AbortSignal): Promise<never> {
  if (!signal.aborted)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", fail);
        reject(new Error("Expected fake-clock or shutdown abort"));
      }, 15_000);
      function fail() {
        clearTimeout(timer);
        resolve();
      }
      signal.addEventListener("abort", fail, { once: true });
    });
  signal.throwIfAborted();
  throw new Error("Expected an aborted signal");
}

async function fixture(
  test: (ctx: Awaited<ReturnType<typeof setup>>) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "wp7-task-"));
  try {
    const ctx = await setup(root);
    try {
      await test(ctx);
    } finally {
      await ctx.files.store.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function setup(root: string) {
  const clock = manualClock(startedMs);
  const dir = join(root, runId);
  const stop = new AbortController();
  const config = await loadFixerConfig(
    new URL("../config/fixer.json", import.meta.url),
  );
  const fields = new Map<string, unknown>();
  // Use the same pinned Tirion config-show answers as the Fixer job tests.
  for (const key of ["roles.build", "roles.utility", "routing.enabled"]) {
    fields.set(
      key,
      JSON.parse(
        await readFile(
          new URL(`./fixtures/tirion/config-show/${key}.json`, import.meta.url),
          "utf8",
        ),
      ).data.value,
    );
  }
  const plan: NightPlan = {
    id: runId,
    startedMs,
    durationMs: 60 * 60_000,
    maxTasks: 2,
    fiveHour: 2000,
    weekly: 6000,
    onlyRule: null,
    mode: "watch",
    identity: { name: "Fixture", email: "fixture@example.invalid" },
    policySha: policySha256,
    fixerSha: fixerDigest(config, await readFixTemplate()),
    config: {
      "runs-root": root,
      clone: join(root, "clone"),
      "work-root": join(root, "work"),
      "sandbox-root": join(root, "sandbox"),
      "tirion-home": join(root, "tirion"),
      python38: "/py38",
      python313: "/py313",
      "project-key": "test-owner_arrow",
      fork: "test-owner/arrow",
      gh: "/mock/gh",
      git: "/mock/git",
    },
  };
  const store = await openRunStore({
    runDir: dir,
    runId,
    launch: { stdin_closed: true },
    now: () => new Date(clock.now()),
  });
  const prefix = `tasks/${taskId}`;
  const files = { store, dir, runId, taskId, prefix };
  const taskEvent = { task_id: taskId };
  const save = (name: string) => store.writeArtifact(`${prefix}/${name}`, {});
  const svc: TaskServices = {
    clock,
    signal: stop.signal,
    fetch: vi.fn(async () => {
      throw new Error("Unexpected fetch");
    }),
    fixer: {
      program: process.execPath,
      configCommand: async (args) =>
        JSON.stringify({
          data: { field: args[2], value: fields.get(args[2]!) },
        }),
      git: async () => Buffer.from(base),
    },
  };
  const runStages = vi
    .spyOn(stages, "runStages")
    .mockResolvedValue({ kind: "captured", headSha: newer });
  vi.spyOn(stages, "loadQueued").mockResolvedValue({ base } as Awaited<
    ReturnType<typeof stages.loadQueued>
  >);
  const runWitness = vi
    .spyOn(witness, "witnessTask")
    .mockResolvedValue({ schema: "hg.witness/1", reasons: [] });
  const runJudge = vi
    .spyOn(judge, "judgeTask")
    .mockRejectedValue(new Error("Unexpected Judge call"));
  const run = () => executeTask(files, plan, svc);
  const log = () => history(dir);
  return {
    clock,
    plan,
    svc,
    files,
    save,
    run,
    stop,
    log,
    taskEvent,
    runStages,
    runWitness,
    runJudge,
  };
}

it.each([
  ["P4", "E01_FIXER_TIMEOUT"],
  ["P5", "E01_FIXER_TIMEOUT"],
  ["P6", "E01_FIXER_TIMEOUT"],
  ["P7", "E01_FIXER_TIMEOUT"],
  ["P8", "R03_TESTS_FAILED"],
  ["P9", "R15_EVIDENCE_STALE"],
  ["P10", "E06_SONAR_TIMEOUT"],
  ["P11", "R15_EVIDENCE_STALE"],
  ["P12", "R15_EVIDENCE_STALE"],
] as const)(
  "uses the %s active timeout outcome rather than running stale work",
  async (step, code) => {
    await fixture(
      async ({
        files,
        plan,
        clock,
        run,
        runStages,
        runWitness,
        runJudge,
        log,
        taskEvent,
      }) => {
        await files.store.writeArtifact(
          `${files.prefix}/night-base.json`,
          base,
        );
        await files.store.append({
          event: "task.start",
          actor: "picker",
          ...taskEvent,
        });
        const expires = async (signal: AbortSignal) => {
          await files.store.append({
            event: "step.start",
            actor: "system",
            step,
            ...taskEvent,
          });
          clock.advance(policy.fixer.activeLimitMs);
          return throwOnAbort(signal);
        };
        if (["P4", "P5", "P6", "P7"].includes(step))
          runStages.mockImplementation(async (_f, _o, deps) =>
            expires(deps.signal!),
          );
        else if (step === "P8")
          runWitness.mockImplementation(async (_f, _o, signal) =>
            expires(signal),
          );
        else
          runJudge.mockImplementation(async (_f, _c, deps) => {
            expect(deps?.deadlineMs).toBe(
              plan.startedMs + plan.durationMs + grace,
            );
            return expires(deps.stopBeforeMutation!);
          });
        await run();
        const events = await log();
        expect(
          events.filter(({ data }) => data.reason === "active_task_budget"),
        ).toMatchObject([{ event: "error", step }]);
        expect(
          events.filter(({ event }) => event === "task.verdict"),
        ).toMatchObject([{ data: { verdict: "REFUSED", reasons: [code] } }]);
        expect(events.filter(({ event }) => event === "task.deferred")).toEqual(
          [],
        );
      },
    );
  },
);

it("defers an over-budget task with an existing PR intent instead of declaring a local refusal", async () => {
  await fixture(
    async ({ files, clock, save, run, log, taskEvent, runJudge }) => {
      await files.store.append({
        event: "task.start",
        actor: "picker",
        ...taskEvent,
      });
      await files.store.append({
        event: "step.start",
        actor: "gatekeeper",
        step: "P10",
        ...taskEvent,
      });
      await save("08-witness.json");
      await save("09-pr.intent.json");
      clock.advance(policy.fixer.activeLimitMs);
      runJudge.mockImplementation(async (_files, _context, deps) => {
        deps?.stopBeforeMutation?.throwIfAborted();
        throw new Error("Expected budget to forbid a new mutation");
      });
      await run();
      const events = await log();
      expect(
        events.filter(({ event }) => event === "task.deferred"),
      ).toMatchObject([{ data: { reason: "active_task_budget" } }]);
      expect(events.filter(({ event }) => event === "task.verdict")).toEqual(
        [],
      );
      expect(runJudge).toHaveBeenCalledOnce();
    },
  );
});

it.each([
  "grace",
  "signal",
  "interrupted work",
  "unexpected",
  "merge intent",
] as const)("settles %s without risking another mutation", async (scenario) => {
  await fixture(
    async ({
      files,
      clock,
      plan,
      stop,
      save,
      run,
      log,
      runStages,
      runWitness,
      runJudge,
    }) => {
      await files.store.writeArtifact(`${files.prefix}/night-base.json`, base);
      if (scenario === "merge intent") await save("12-merge.intent.json");
      runStages.mockImplementation(async (_f, _opts, deps) => {
        if (scenario === "grace") {
          clock.advance(plan.durationMs);
          expect(deps.signal?.aborted).toBe(false);
          clock.advance(grace - 1);
          expect(deps.signal?.aborted).toBe(false);
          clock.advance(1);
        }
        if (scenario === "signal") stop.abort("SIGTERM");
        if (scenario === "interrupted work")
          throw new TaskInterrupted("fixture interrupted");
        if (scenario === "unexpected") throw "non-Error fixture failure";
        if (scenario === "merge intent")
          throw new Error("fixture merge result unknown");
        return throwOnAbort(deps.signal!);
      });
      await run();
      const events = await log();
      const reason = {
        grace: "planned_end_grace_expired",
        signal: "interrupted",
        "interrupted work": "interrupted",
        unexpected: "unexpected_error",
        "merge intent": "unexpected_error",
      }[scenario];
      const deferred = events.filter(({ event }) => event === "task.deferred");
      expect(deferred).toMatchObject([{ data: { reason } }]);
      expect(deferred[0]?.data.unexpected).toBe(
        reason === "unexpected_error" ? true : undefined,
      );
      expect(
        events.filter(({ event }) => event === "merging.stopped"),
      ).toMatchObject(
        scenario === "merge intent"
          ? [{ data: { reason: "merge_outcome_unresolved" } }]
          : [],
      );
      expect(runWitness).not.toHaveBeenCalled();
      expect(runJudge).not.toHaveBeenCalled();
    },
  );
});

it("retries a pre-PR moved base once, fetching the analysed fork revision for both Fixer and Witness", async () => {
  await fixture(
    async ({ files, plan, svc, run, runStages, runWitness, runJudge, log }) => {
      let main = base;
      let fetched = false;
      svc.fetch = async (url) => {
        const target = new URL(String(url));
        if (target.hostname === "api.github.com")
          return Response.json({ sha: main }, { headers: { date: shaDate } });
        expect(target.pathname).toBe("/api/project_analyses/search");
        return Response.json({
          analyses: [
            {
              key: "analysis",
              date: "2026-12-20T17:00:00+0000",
              revision: main,
            },
          ],
        });
      };
      svc.fixer!.git = async ([, clone, , , revision]) => {
        if (revision === `${base}^{commit}` && clone === plan.config.clone)
          return Buffer.from(base);
        if (
          revision === `${newer}^{commit}` &&
          fetched &&
          clone !== plan.config.clone
        )
          return Buffer.from(newer);
        throw new Error("Missing revision");
      };
      svc.sourceExec = vi.fn(async (_binary, args) => {
        if (!args.includes("fetch")) return;
        expect(args).toContain(`https://github.com/${plan.config.fork}.git`);
        fetched = true;
      });
      runJudge.mockImplementation(async (_files, _ctx, deps) => {
        expect(deps?.retryBase).toBe(main === base);
        main = newer;
        throw new BaseMoved(true);
      });
      await run();
      const source = join(
        plan.config["sandbox-root"],
        `${workspaceName(files)}.git`,
      );
      expect(
        runStages.mock.calls.map(([, opts]) => [opts.clone, opts.queued.base]),
        JSON.stringify(
          (await log()).filter(({ event }) => event === "task.deferred"),
        ),
      ).toEqual([
        [plan.config.clone, base],
        [source, newer],
      ]);
      expect(runWitness.mock.calls.map(([, opts]) => opts.clone)).toEqual([
        plan.config.clone,
        source,
      ]);
      expect(svc.sourceExec).toHaveBeenCalledTimes(2);
      expect(runJudge).toHaveBeenCalledTimes(2);
      expect((await readJob(files)).state.attempt).toBe(2);
      expect(
        (await log()).filter(({ event }) => event === "task.verdict"),
      ).toMatchObject([
        { data: { verdict: "REFUSED", reasons: ["E07_BASE_MOVED"] } },
      ]);
    },
  );
});

it.each(["gone", "different", "stopped"] as const)(
  "records a recovered orphan status of %s only when noteworthy",
  async (status) => {
    await fixture(async ({ files, save, svc, stop, run, log }) => {
      await files.store.writeArtifact(
        `${files.prefix}/06-fix/attempt-1/launch-1/process.json`,
        identity,
      );
      svc.fixer!.stop = vi.fn(async () => status);
      await save("08-witness.json");
      stop.abort();
      await run();
      expect(svc.fixer!.stop).toHaveBeenCalledExactlyOnceWith(identity);
      expect(
        (await log()).filter(({ data }) => data.orphan_status),
      ).toMatchObject(
        status === "gone"
          ? []
          : [{ event: "error", step: "P6", data: { orphan_status: status } }],
      );
    });
  },
);

it("logs a cleanup refusal and leaves an unrelated checkout untouched", async () => {
  await fixture(async ({ stop, run, plan, log }) => {
    await mkdir(plan.config.clone);
    await symlink(plan.config.clone, plan.config["work-root"]);
    stop.abort();
    await run();
    expect((await log()).at(-1)?.data.reason).toBe(
      "unsafe_or_unavailable_cleanup",
    );
  });
});

it.each([
  { kind: "deferred", codes: ["E09_SIGN_IN"] },
  { kind: "deferred", codes: [] },
  { kind: "refused", codes: ["R16_EMPTY_PATCH"] },
] satisfies stages.FixOneOutcome[])(
  "does not enter Witness or Judge after a Fixer $kind outcome ($codes)",
  async (outcome) => {
    await fixture(
      async ({ files, svc, run, runStages, runWitness, runJudge, log }) => {
        await files.store.writeArtifact(
          `${files.prefix}/night-base.json`,
          base,
        );
        const issue = vi.fn(async () => ({}));
        svc.fixer!.freshIssue = issue;
        svc.sonarToken = "fixture-sonar";
        runStages.mockImplementation(async (_files, opts) => {
          await opts.freshIssue("fixture-issue");
          return outcome;
        });
        await run();
        expect(issue).toHaveBeenCalledExactlyOnceWith("fixture-issue");
        expect(runWitness).not.toHaveBeenCalled();
        expect(runJudge).not.toHaveBeenCalled();
        expect(
          (await log()).filter(({ event }) =>
            ["task.verdict", "task.deferred"].includes(event),
          ),
        ).toMatchObject(
          outcome.kind === "deferred"
            ? [
                {
                  event: "task.deferred",
                  data: { reason: outcome.codes[0] ?? "E05_QUOTA" },
                },
              ]
            : [
                {
                  event: "task.verdict",
                  data: { verdict: "REFUSED", reasons: outcome.codes },
                },
              ],
        );
      },
    );
  },
);

it("defers an unanalysed head before calling Fixer", async () => {
  await fixture(async ({ svc, run, runStages, log }) => {
    svc.fetch = async (url) =>
      new URL(String(url)).hostname === "api.github.com"
        ? Response.json({ sha: base }, { headers: { date: shaDate } })
        : Response.json({ analyses: [] });
    await run();
    expect(runStages).not.toHaveBeenCalled();
    expect(
      (await log()).filter(({ event }) => event === "task.deferred"),
    ).toMatchObject([{ data: { reason: "E07_BASE_MOVED" } }]);
  });
});

it.each(["identity", "prompt"] as const)(
  "fails closed on invalid pinned %s evidence",
  async (bad) => {
    await fixture(async ({ plan, files, svc, run, runStages, log }) => {
      await files.store.writeArtifact(`${files.prefix}/night-base.json`, base);
      const stopper =
        vi.fn<typeof import("../src/fixer/process.js").stopOrphan>();
      svc.fixer!.stop = stopper;
      if (bad === "identity")
        await files.store.writeArtifact(
          `${files.prefix}/06-fix/attempt-1/launch-1/process.json`,
          { ...identity, startTicks: "unknown" },
        );
      else plan.fixerSha = "changed";
      await run();
      expect(stopper).not.toHaveBeenCalled();
      expect(runStages).not.toHaveBeenCalled();
      expect(
        (await log()).filter(({ event }) => event === "task.deferred"),
      ).toMatchObject([
        {
          data: {
            unexpected: true,
            error:
              bad === "identity"
                ? "Invalid orphan process identity"
                : "Pinned Fixer or prompt has changed",
          },
        },
      ]);
    });
  },
);
