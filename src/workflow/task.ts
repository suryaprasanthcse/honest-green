import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ToolRegistry,
  type AgentWorkflow,
} from "@future-agi/omega-core";
import { join } from "node:path";
import { realpath } from "node:fs/promises";
import { ensureDirectory } from "../store/atomic-write.js";
import {
  canonicalJson,
  sha256,
  type JsonValue,
} from "../store/canonical-json.js";
import {
  readFixTemplate,
  launchInfo,
  type FixOneDeps,
} from "../fixer/fix-one.js";
import { loadJson, taskPath, type RunFiles } from "../fixer/files.js";
import { readJob, TaskInterrupted } from "../fixer/job.js";
import { launchName } from "../fixer/launch.js";
import { stopOrphan } from "../fixer/process.js";
import { isProcessIdentity } from "../store/process-identity.js";
import type { TaskDeferredData } from "../store/event-types.js";
import { loadQueued, runStages } from "../fixer/stages.js";
import { gitLocal, removeWorktree } from "../fixer/worktree.js";
import { reasonsFor } from "../gatekeeper/reasons.js";
import { createSonarClient } from "../picker/sonar-client.js";
import { judgeTask, type JudgeDeps } from "../tools/judge-one.js";
import { createSonar } from "../tools/sonar-check.js";
import { publishVerdict, writeVerdict } from "../tools/verdict.js";
import { BaseMoved } from "../tools/pull-request.js";
import {
  applyRetry,
  baseFor,
  pinRetry,
  retryState,
  sourceFor,
  type SourceExec,
} from "./base.js";
import { witnessTask, type WitnessOneDeps } from "../witness/witness-one.js";
import { grace } from "./schedule.js";
import { ActiveBudgetExceeded, taskBudget, watchBudget } from "./budget.js";
import { history, terminal } from "./history.js";
import { planEnd, type NightPlan } from "./plan.js";
import { boundedFetch, type NightClock } from "./services.js";

export type TaskServices = {
  clock: NightClock;
  fetch: typeof fetch;
  sonarToken?: string | undefined;
  forkToken?: string | undefined;
  signal: AbortSignal;
  fixer?: FixOneDeps;
  witness?: WitnessOneDeps;
  judge?: Partial<JudgeDeps>;
  sourceExec?: SourceExec;
};
const stages = ["fix", "witness", "judge"];
const workflow: AgentWorkflow = {
  id: "honest-green-task",
  name: "Honest Green task",
  version: "1",
  nodes: stages.map((id) => ({
    id,
    kind: "tool",
    config: { tool: id, arguments: {} },
  })),
  entryNodeIds: ["fix"],
  edges: [
    ...stages
      .slice(1)
      .map((target, i) => ({ id: target, source: stages[i]!, target })),
    {
      id: "new-base",
      source: "judge",
      target: "fix",
      loop: {
        maxPasses: 2,
        until: { path: "output.content.retry", equals: false },
      },
    },
  ],
};
export async function runTaskWorkflow(
  files: RunFiles,
  operations: Record<string, () => Promise<void | boolean>>,
) {
  const tools = new ToolRegistry({ validateInput: true });
  let failed: { error: unknown } | undefined;
  for (const name of stages) {
    tools.register({
      name,
      description: `Run ${name} against the locked step store`,
      inputSchema: { type: "object", additionalProperties: false },
      async execute() {
        try {
          const retry = await operations[name]!();
          return { retry: retry === true };
        } catch (error) {
          failed = { error };
          throw error;
        }
      },
    });
  }
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools }),
    journal: false,
    maxConcurrency: 1,
    onCheckpoint: (checkpoint) =>
      files.store.writeArtifact(
        `${files.prefix}/04-workflow.json`,
        JSON.parse(JSON.stringify(checkpoint)) as JsonValue,
      ),
  });
  const output = await runner.run(workflow, { input: {} });
  if (failed) throw failed.error;
  if (output.status !== "succeeded")
    throw new Error("Task workflow did not finish");
}

export function taskContext(plan: NightPlan, files: RunFiles) {
  return {
    runId: plan.id,
    taskId: files.taskId,
    mode: plan.mode,
    fork: plan.config.fork,
    project: plan.config["project-key"],
    tiers: [1, 2],
  };
}
export const workspaceName = (files: Pick<RunFiles, "runId" | "taskId">) =>
  `${files.runId}-${files.taskId}`;
export async function cleanupTask(
  plan: NightPlan,
  files: Pick<RunFiles, "runId" | "taskId">,
) {
  for (const root of [plan.config["work-root"], plan.config["sandbox-root"]]) {
    const folder = join(root, workspaceName(files));
    await removeWorktree({
      root,
      folder,
      repository: `${folder}.git`,
      git: gitLocal,
      base: "",
    });
  }
}
async function fix(
  files: RunFiles,
  plan: NightPlan,
  svc: TaskServices,
  signal: AbortSignal,
  base: string,
  clone: string,
) {
  const config = plan.config;
  const [launch, template, queued] = await Promise.all([
    launchInfo({ tirionHome: config["tirion-home"] }, svc.fixer ?? {}),
    readFixTemplate(),
    loadQueued(files, config["project-key"]),
  ]);
  if (fixerDigest(launch.config, template) !== plan.fixerSha)
    throw new Error("Pinned Fixer or prompt has changed");
  const client = createSonarClient({
    fetch: boundedFetch(svc.fetch, signal),
    sleep: (ms) => svc.clock.sleep(ms, signal),
    ...(svc.sonarToken ? { token: svc.sonarToken } : {}),
  });
  return runStages(
    files,
    {
      clone,
      fork: config.fork,
      projectKey: config["project-key"],
      workRoot: config["work-root"],
      queued: { ...queued, base },
      identity: plan.identity,
      template,
      git: svc.fixer?.git ?? gitLocal,
      freshIssue:
        svc.fixer?.freshIssue ??
        (async (key) => (await client.getIssue(key)).value),
    },
    {
      ...svc.fixer,
      ...launch,
      now: svc.clock.now,
      sleep: svc.clock.sleep,
      plannedEnd: planEnd(plan) + grace,
      signal,
      night: true,
    },
  );
}
export function fixerDigest(
  config: Awaited<ReturnType<typeof launchInfo>>["config"],
  template: string,
) {
  return sha256(canonicalJson({ config, template }));
}
async function judge(
  files: RunFiles,
  plan: NightPlan,
  svc: TaskServices,
  deadline: AbortSignal,
  stopBeforeMutation: AbortSignal,
) {
  const config = plan.config;
  const ctx = taskContext(plan, files);
  return judgeTask(files, ctx, {
    repository: join(config["work-root"], `${workspaceName(files)}.git`),
    sonar: createSonar(
      ctx.project,
      boundedFetch(svc.fetch, deadline),
      svc.sonarToken,
    ),
    clock: { now: svc.clock.now, sleep: (ms) => svc.clock.sleep(ms) },
    token: () => svc.forkToken,
    night: true,
    retryBase:
      !(await retryState(files)) && (await readJob(files)).state.attempt === 1,
    deadlineMs: planEnd(plan) + grace,
    stopBeforeMutation,
    ...(config.gh ? { gh: config.gh } : {}),
    ...(config.git ? { git: config.git } : {}),
    ...svc.judge,
  });
}
async function witness(
  files: RunFiles,
  plan: NightPlan,
  svc: TaskServices,
  signal: AbortSignal,
  clone: string,
) {
  const config = plan.config;
  const work = join(config["sandbox-root"], workspaceName(files));
  await ensureDirectory(work);
  if ((await realpath(work)) !== work)
    throw new Error("Unsafe Witness task sandbox path");
  await witnessTask(
    files,
    {
      clone,
      work,
      python38: config.python38,
      python313: config.python313,
      excludedRoots: [
        config["sandbox-root"],
        config["work-root"],
        config["tirion-home"],
      ],
    },
    signal,
    svc.witness,
  );
}
async function finishEarly(files: RunFiles, plan: NightPlan, codes: string[]) {
  const verdict = await writeVerdict({
    files,
    ctx: taskContext(plan, files),
    pr: null,
    reasons: reasonsFor(codes),
    confirmation: null,
    merge: { merged: false, reasons: [] },
    gateHash: sha256(canonicalJson(codes)),
    local: null,
  });
  await publishVerdict(files, verdict);
}
async function defer(files: RunFiles, reason: string, unexpected?: unknown) {
  const events = await history(files.dir);
  if (events.some((entry) => entry.task_id === files.taskId && terminal(entry)))
    return;
  const error =
    unexpected instanceof Error
      ? unexpected.message
      : "Unexpected task failure";
  await files.store.append({
    actor: "system",
    event: "task.deferred",
    task_id: files.taskId,
    data: {
      reason,
      reasons: [reason],
      ...(unexpected === undefined ? {} : { error, unexpected: true }),
    } satisfies TaskDeferredData,
  });
}
async function operations(
  files: RunFiles,
  plan: NightPlan,
  svc: TaskServices,
  deadline: AbortSignal,
  budget: AbortSignal,
) {
  const signal = AbortSignal.any([deadline, svc.signal, budget]);
  const saved = (name: string) => loadJson(taskPath(files, name));
  const cleanup = () => cleanupTask(plan, files);
  let clone = plan.config.clone;
  let judgeOnly = false;
  let done = false;
  return {
    fix: async () => {
      await applyRetry(files, cleanup);
      judgeOnly = Boolean(
        (await saved("14-verdict.json")) || (await saved("08-witness.json")),
      );
      if (judgeOnly) return;
      signal.throwIfAborted();
      const base = await baseFor(files, plan, svc, signal);
      if (!base) {
        await defer(files, "E07_BASE_MOVED");
        done = true;
        return;
      }
      clone = await sourceFor(files, plan, svc, base, signal);
      const result = await fix(files, plan, svc, signal, base, clone);
      budget.throwIfAborted();
      if (result.kind === "captured") return;
      done = true;
      if (result.kind === "deferred")
        await defer(files, result.codes[0] ?? "E05_QUOTA");
      else await finishEarly(files, plan, result.codes);
    },
    witness: async () => {
      if (done || judgeOnly) return;
      signal.throwIfAborted();
      await witness(files, plan, svc, signal, clone);
    },
    judge: async () => {
      if (done) return;
      if (!judgeOnly) signal.throwIfAborted();
      try {
        await judge(files, plan, svc, deadline, signal);
      } catch (error) {
        if (!(error instanceof BaseMoved)) throw error;
        if (await pinRetry(files, plan, svc, signal)) return true;
        await finishEarly(files, plan, ["E07_BASE_MOVED"]);
      }
    },
  };
}
async function stopRecordedChild(files: RunFiles, stop: typeof stopOrphan) {
  const job = await readJob(files);
  const name = launchName(job.state);
  const process = await loadJson(taskPath(files, `${name}/process.json`));
  if (process === null) return;
  if (!isProcessIdentity(process))
    throw new Error("Invalid orphan process identity");
  const status = await stop(process);
  if (status === "gone") return;
  await files.store.append({
    actor: "fixer",
    event: "error",
    task_id: files.taskId,
    step: "P6",
    data: { launch: name, orphan_status: status },
  });
}
export async function executeTask(
  files: RunFiles,
  plan: NightPlan,
  svc: TaskServices,
) {
  const deadline = new AbortController();
  const active = new AbortController();
  const complete = new AbortController();
  const initial = await taskBudget(files, svc.clock.now());
  const activeAlarm = watchBudget(
    files,
    svc.clock,
    complete.signal,
    active,
    initial,
  ).catch((error: unknown) => active.abort(error));
  const remaining = planEnd(plan) + grace - svc.clock.now();
  if (remaining <= 0) deadline.abort();
  const alarm =
    remaining <= 0
      ? Promise.resolve()
      : svc.clock.sleep(remaining, complete.signal).then(() => {
          if (!complete.signal.aborted) deadline.abort();
        });
  try {
    await stopRecordedChild(files, svc.fixer?.stop ?? stopOrphan);
    await runTaskWorkflow(
      files,
      await operations(files, plan, svc, deadline.signal, active.signal),
    );
  } catch (error) {
    if (await loadJson(taskPath(files, "12-merge.intent.json"))) {
      await files.store.append({
        actor: "merge",
        event: "merging.stopped",
        task_id: files.taskId,
        data: { reason: "merge_outcome_unresolved" },
      });
    }
    if (deadline.signal.aborted)
      await defer(files, "planned_end_grace_expired");
    else if (active.signal.reason instanceof ActiveBudgetExceeded)
      await activeTimeout(files, plan, active.signal.reason);
    else if (svc.signal.aborted || error instanceof TaskInterrupted)
      await defer(files, "interrupted");
    else
      await defer(
        files,
        "unexpected_error",
        error ?? new Error("Non-error exception"),
      );
  } finally {
    complete.abort();
    await Promise.all([alarm, activeAlarm]);
  }
  await cleanupSettledTask(plan, files);
}

async function activeTimeout(
  files: RunFiles,
  plan: NightPlan,
  error: ActiveBudgetExceeded,
) {
  await files.store.append({
    actor: "system",
    event: "error",
    task_id: files.taskId,
    step: error.step,
    data: { reason: "active_task_budget" },
  });
  if (await loadJson(taskPath(files, "09-pr.intent.json"))) {
    await defer(files, "active_task_budget");
    return;
  }
  const codes = new Map([
    ["P8", "R03_TESTS_FAILED"],
    ["P9", "R15_EVIDENCE_STALE"],
    ["P10", "E06_SONAR_TIMEOUT"],
    ["P11", "R15_EVIDENCE_STALE"],
    ["P12", "R15_EVIDENCE_STALE"],
  ]);
  await finishEarly(files, plan, [
    codes.get(error.step) ?? "E01_FIXER_TIMEOUT",
  ]);
}

export async function cleanupSettledTask(plan: NightPlan, files: RunFiles) {
  try {
    await cleanupTask(plan, files);
  } catch {
    await files.store.append({
      actor: "system",
      event: "error",
      task_id: files.taskId,
      data: { reason: "unsafe_or_unavailable_cleanup" },
    });
  }
}
