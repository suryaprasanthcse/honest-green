import { realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { policy as config, policySha256 } from "../config/policy.js";
import { loadSecrets, readEnvValues } from "../config/secrets.js";
import { closedStdin } from "../fixer/local-options.js";
import type { RunFiles } from "../fixer/files.js";
import { inside, removeWorktree } from "../fixer/worktree.js";
import {
  decide,
  localDecision,
  readEnvelope,
  readLocal,
  readLocalForDiagnostics,
  type Evidence,
  type GatePolicy,
  type GateResult,
} from "../gatekeeper/evidence.js";
import { type Reason, reasonsFor } from "../gatekeeper/reasons.js";
import {
  either,
  forkName,
  one,
  prSchema,
  record,
  runName,
  sonarSchema,
  taskName,
  text,
  timestamp,
  type Pr,
} from "../gatekeeper/schema.js";
import { sha256 } from "../store/canonical-json.js";
import { savedFolder, verifySource } from "../picker/intake-source.js";
import { isCommitSha } from "../store/evidence-types.js";
import { openRunStore } from "../store/run-store.js";
import {
  eventHistory,
  guardedStep,
  readArtifact,
  readIntent,
  taskEvidence,
  writeArtifact,
} from "./artifacts.js";
import {
  announceConfirmation,
  confirmMerge,
  type Confirmation,
} from "./confirm.js";
import { withGithub, type Execute, type Github } from "./github.js";
import {
  gateSchema,
  mergeTask,
  noMerge,
  reconcileMerge,
  type MergeOutcome,
} from "./merge.js";
import { BaseMoved, openPullRequest } from "./pull-request.js";
import {
  checkPullRequest,
  createSonar,
  SonarTimeout,
  wallClock,
  type Clock,
  type SonarService,
} from "./sonar-check.js";
import { publishVerdict, verdictSchema, writeVerdict } from "./verdict.js";

const usage =
  "Usage: nightshift judge-one --queue <run> --task <id> --mode watch|merge --project-key <key> --work-root <dir> [--gh <absolute-path>] [--git <absolute-path>]";
const confirmSchema = either(
  record({ analysis: one(null), confirm: one("unconfirmed"), reason: text }),
  record({
    project: text,
    scope: one("main"),
    analysis_id: text,
    analysed_sha: isCommitSha,
    analysed_at: timestamp,
    confirm: one("confirmed", "unconfirmed"),
    reason: text,
  }),
);

export type JudgeDeps = {
  execute?: Execute;
  token?: () => string | undefined;
  gh?: string;
  git?: string;
  repository: string;
  sonar: SonarService;
  clock: Clock;
  cleanup?: () => Promise<void>;
  night?: boolean;
  retryBase?: boolean;
  deadlineMs?: number;
  stopBeforeMutation?: AbortSignal;
};

async function gate(files: RunFiles, ctx: GatePolicy, result: GateResult) {
  const output = await guardedStep(
    files,
    ctx,
    "P11",
    "11-gate.json",
    {
      evidence: result.hashes,
      mode: ctx.mode === "merge" ? "merge" : "watch",
      tiers: [...ctx.tiers],
      policy_sha256: policySha256,
      decision: result.decision,
      reasons: result.reasons,
    },
    gateSchema,
    async () => {
      await files.store.append({
        event: "gate.decision",
        actor: "gatekeeper",
        task_id: files.taskId,
        step: "P11",
        data: { decision: result.decision, reasons: result.reasons },
      });
      return result;
    },
  );
  const raw = await readArtifact(files, "11-gate.json");
  if (!raw) throw new Error("Missing saved gate");
  return { output, hash: sha256(raw) };
}

type Local = ReturnType<typeof readLocal>;
type RemoteDeps = JudgeDeps & { skipBaseCheck?: boolean };
async function remoteSteps(
  files: RunFiles,
  ctx: GatePolicy,
  gh: Github,
  deps: RemoteDeps,
  local: ReturnType<typeof readLocalForDiagnostics>,
  initial: GateResult,
) {
  let pr: Pr | null = null;
  try {
    pr = await guardedStep(
      files,
      ctx,
      "P9",
      "09-pr.json",
      { evidence: initial.hashes, fork: ctx.fork },
      prSchema,
      () =>
        openPullRequest(
          files,
          ctx,
          local,
          gh,
          deps.repository,
          deps.stopBeforeMutation,
          deps.skipBaseCheck,
        ),
    );
    const opened = Date.parse(pr.created_at);
    const readPr = pr;
    await guardedStep(
      files,
      ctx,
      "P10",
      "10-sonar.json",
      { ...readPr, project: ctx.project },
      sonarSchema,
      () =>
        checkPullRequest(
          deps.sonar,
          readPr.pr_number,
          readPr.head_sha,
          opened,
          prClock(deps),
          deps.night,
        ),
    );
  } catch (error) {
    deps.stopBeforeMutation?.throwIfAborted();
    if (error instanceof BaseMoved) {
      if (deps.retryBase && error.retryBeforePr) throw error;
      return { pr, refusal: "E07_BASE_MOVED" as const };
    }
    if (error instanceof SonarTimeout)
      return { pr, refusal: "E06_SONAR_TIMEOUT" as const };
    if (!pr) throw error; // A PR mutation may have happened; don't discard its intent.
    // Cache or service corruption after a merge intent is an unresolved recovery, never a refusal verdict.
    if (await readArtifact(files, "12-merge.intent.json")) throw error;
    return { pr, refusal: "R15_EVIDENCE_STALE" as const };
  }
  return { pr, refusal: null };
}

function prClock(deps: JudgeDeps): Clock {
  return {
    now: deps.clock.now,
    async sleep(ms) {
      deps.stopBeforeMutation?.throwIfAborted();
      await deps.clock.sleep(ms);
      deps.stopBeforeMutation?.throwIfAborted();
    },
  };
}

async function confirm(
  files: RunFiles,
  ctx: GatePolicy,
  merge: Extract<MergeOutcome, { merged: true }>,
  local: Local,
  deps: JudgeDeps,
): Promise<Confirmation> {
  return guardedStep(
    files,
    ctx,
    "P13",
    "13-confirm.json",
    {
      merge_sha: merge.merge_sha,
      merged_at: merge.merged_at,
      project: ctx.project,
      issue: local.ir.issue.issue_key,
    },
    confirmSchema,
    async () => {
      const prior = (await eventHistory(files)).filter(
        (e) => e.task_id === ctx.taskId,
      );
      const name = "13-confirm.intent.json";
      const saved = await readIntent(
        files,
        name,
        record({
          merge_sha: isCommitSha,
          merged_at: timestamp,
          result: confirmSchema,
        }),
      );
      const hold = prior.some((e) => e.event === "merge.hold");
      const notice: Parameters<typeof confirmMerge>[4] = async (
        event,
        reason,
      ) => {
        if (
          prior.some(
            (entry) => entry.event === event && entry.data.reason === reason,
          )
        )
          return;
        await files.store.append({
          event,
          actor: "merge",
          task_id: files.taskId,
          step: "P13",
          data: { reason, merge_sha: merge.merge_sha },
        });
      };
      if (saved) {
        if (
          saved.merge_sha !== merge.merge_sha ||
          saved.merged_at !== merge.merged_at
        )
          throw new Error("Stale P13 confirmation intent");
        await announceConfirmation(saved.result, hold, notice);
        return saved.result;
      }
      let last = deps.clock.now();
      const clock = {
        now: deps.clock.now,
        sleep: async (ms: number) => {
          if (
            !deps.night &&
            deps.clock.now() - last >= config.fixer.heartbeatMs
          ) {
            await files.store.append({
              event: "heartbeat",
              actor: "merge",
              task_id: files.taskId,
              step: "P13",
              data: { waiting_for: "main_analysis" },
            });
            last = deps.clock.now();
          }
          await deps.clock.sleep(ms);
        },
      };
      let knownIssueKeys: Set<string> | undefined;
      try {
        const intake = verifySource(
          await savedFolder(join(files.dir, "01-intake")),
        );
        knownIssueKeys = new Set(
          intake.saved.pages.flatMap((page) => {
            const issues = (page.value as { issues?: Array<{ key?: unknown }> })
              .issues;
            if (
              !Array.isArray(issues) ||
              issues.some((row) => typeof row.key !== "string")
            )
              throw new Error("Invalid saved intake issue keys");
            return issues.map((row) => row.key as string);
          }),
        );
      } catch {
        knownIssueKeys = undefined;
      }
      return confirmMerge(
        merge,
        local.ir.issue.issue_key,
        deps.sonar,
        clock,
        notice,
        hold,
        (result) =>
          writeArtifact(files, name, {
            merge_sha: merge.merge_sha,
            merged_at: merge.merged_at,
            result,
          }),
        knownIssueKeys,
        deps.deadlineMs,
      );
    },
  );
}

async function checkMutation(files: RunFiles, deps: JudgeDeps, intent: string) {
  if (deps.stopBeforeMutation?.aborted && !(await readArtifact(files, intent)))
    deps.stopBeforeMutation.throwIfAborted();
}

async function finishMerge(
  files: RunFiles,
  ctx: GatePolicy,
  deps: RemoteDeps,
  gh: Github,
  initial: GateResult,
  local: ReturnType<typeof readLocalForDiagnostics> | null,
  afterGate?: () => Promise<void>,
) {
  await reconcileMerge(files, ctx, gh);
  if (!(await readArtifact(files, "08-witness.json")))
    throw new Error("judge-one requires a finished P8");
  const candidate =
    initial.decision !== "refuse" || ctx.localSimulation ? local : null;
  if (!candidate && (await readArtifact(files, "09-pr.intent.json")))
    throw new Error("Local evidence changed after PR intent");
  await checkMutation(files, deps, "09-pr.intent.json");
  const remote = candidate
    ? await remoteSteps(files, ctx, gh, deps, candidate, initial)
    : { pr: null, refusal: null };
  let result = candidate ? decide(await taskEvidence(files), ctx) : initial;
  if (remote.refusal)
    result = {
      ...result,
      decision: "refuse",
      reasons: reasonsFor([remote.refusal, ...initial.reasons]),
    };
  const saved = await gate(files, ctx, result);
  await checkMutation(files, deps, "12-merge.intent.json");
  await afterGate?.();
  const merge =
    candidate && remote.pr
      ? await mergeTask({
          files,
          ctx,
          pr: remote.pr,
          patch: candidate.patch,
          gh,
          gate: saved.output,
          gateHash: saved.hash,
          stopBeforeMutation: deps.stopBeforeMutation,
        })
      : await noMerge(files, ctx, saved.hash);
  return { merge, saved, pr: remote.pr };
}

async function finish(
  files: RunFiles,
  ctx: GatePolicy,
  deps: RemoteDeps,
  gh: Github,
  initial: GateResult,
  local: Local | null,
) {
  const { merge, saved, pr } = await finishMerge(
    files,
    ctx,
    deps,
    gh,
    initial,
    local,
  );
  const confirmation =
    merge.merged && local
      ? await confirm(files, ctx, merge, local, deps)
      : null;
  const reasons: Reason[] = reasonsFor([
    ...saved.output.reasons,
    ...(merge.merged ? [] : merge.reasons),
  ]);
  const verdict = await writeVerdict({
    files,
    ctx,
    gh,
    pr,
    reasons,
    confirmation,
    merge,
    gateHash: saved.hash,
    local,
    ...(deps.cleanup ? { cleanup: deps.cleanup } : {}),
  });
  await publishVerdict(files, verdict);
  return verdict;
}

function queueContains(tasks: unknown, taskId: string) {
  return (
    Array.isArray(tasks) &&
    tasks.every(taskName) &&
    new Set(tasks).size === tasks.length &&
    tasks.includes(taskId)
  );
}

function ensureQueue(
  files: RunFiles,
  ctx: GatePolicy,
  history: Awaited<ReturnType<typeof eventHistory>>,
) {
  const [start] = history;
  const queues = history.filter((e) => e.event === "queue.ready");
  const tasks = queues[0]?.data.task_ids;
  if (
    start?.run_id !== files.runId ||
    start.event !== "run.start" ||
    start.data.fork !== ctx.fork ||
    start.data.branch !== "master" ||
    queues.length !== 1 ||
    !queueContains(tasks, ctx.taskId)
  )
    throw new Error("Task is not in its recorded fork queue");
  if (start.data.mode !== undefined && start.data.mode !== ctx.mode)
    throw new Error("Mode does not match the run");
  if (history.some((e) => e.event === "run.end"))
    throw new Error("Run is already closed");
  const verdicts = new Set(
    history
      .filter((e) => e.event === "task.verdict" || e.event === "task.deferred")
      .map((e) => e.task_id),
  );
  const unsettled = history.some(
    (e) =>
      e.task_id !== ctx.taskId &&
      e.step === "P12" &&
      e.event === "step.start" &&
      !verdicts.has(e.task_id),
  );
  if (unsettled) throw new Error("Resume the other pending merge first");
}

async function savedVerdict(
  files: RunFiles,
  ctx: GatePolicy,
  history: Awaited<ReturnType<typeof eventHistory>>,
) {
  const done = await readArtifact(files, "14-verdict.json");
  if (done) {
    const verdict = readEnvelope(done, ctx, "P14", verdictSchema).output;
    await publishVerdict(files, verdict);
    return verdict;
  }
  if (
    history.some((e) => e.event === "task.verdict" && e.task_id === ctx.taskId)
  )
    throw new Error("Missing completed verdict artifact");
  return null;
}

function localFacts(evidence: Evidence, ctx: GatePolicy) {
  try {
    return readLocal(evidence, ctx);
  } catch {
    return null;
  }
}

async function judgeHistory(files: RunFiles, ctx: GatePolicy, deps: JudgeDeps) {
  if (ctx.mode !== "watch" && ctx.mode !== "merge")
    throw new Error("Invalid run mode");
  if (
    ctx.taskId !== files.taskId ||
    ctx.runId !== files.runId ||
    ctx.project !== deps.sonar.project
  )
    throw new Error("Mismatched judge inputs");
  const history = await eventHistory(files);
  ensureQueue(files, ctx, history);
  return history;
}

export async function judgeTask(
  files: RunFiles,
  ctx: GatePolicy,
  deps: JudgeDeps,
) {
  if (ctx.localSimulation)
    throw new Error("Use the isolated simulation driver");
  const history = await judgeHistory(files, ctx, deps);
  const verdict = await savedVerdict(files, ctx, history);
  if (verdict) return verdict;
  const skipBaseCheck =
    history.some((e) => e.event === "merging.stopped") &&
    !(await readArtifact(files, "12-merge.intent.json"));
  const effective = skipBaseCheck ? { ...ctx, mode: "watch" as const } : ctx;
  const evidence = await taskEvidence(files, false);
  const initial = localDecision(evidence, effective);
  const local = localFacts(evidence, effective);
  return withGithub(
    {
      fork: effective.fork,
      runFork: ctx.fork,
      mode: effective.mode as "watch" | "merge",
      ...(deps.execute ? { execute: deps.execute } : {}),
      ...(deps.gh ? { gh: deps.gh } : {}),
      ...(deps.git ? { git: deps.git } : {}),
      ...(deps.token ? { token: deps.token } : {}),
    },
    (gh) =>
      finish(files, effective, { ...deps, skipBaseCheck }, gh, initial, local),
  );
}

// The offline driver has no production GitHub or Sonar defaults and stops at P12.
export async function judgeSimulation(
  files: RunFiles,
  policy: Omit<GatePolicy, "localSimulation">,
  deps: JudgeDeps & { execute: Execute; gh: string; token: () => string },
  afterGate?: () => Promise<void>,
) {
  const ctx = { ...policy, localSimulation: true as const };
  await judgeHistory(files, ctx, deps);
  const evidence = await taskEvidence(files, false);
  const initial = localDecision(evidence, ctx);
  const local =
    localFacts(evidence, ctx) ?? readLocalForDiagnostics(evidence, ctx);
  return withGithub(
    {
      fork: ctx.fork,
      runFork: ctx.fork,
      mode: ctx.mode as "watch" | "merge",
      execute: deps.execute,
      gh: deps.gh,
      token: deps.token,
    },
    (gh) => finishMerge(files, ctx, deps, gh, initial, local, afterGate),
  );
}

function parse(args: string[]) {
  const flags = [
    "--queue",
    "--task",
    "--mode",
    "--project-key",
    "--work-root",
    "--gh",
    "--git",
  ];
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]!;
    const value = args[i + 1];
    if (
      !flags.includes(key) ||
      values.has(key) ||
      !value ||
      value.startsWith("--")
    )
      return null;
    values.set(key, value);
  }
  const mode = values.get("--mode");
  const task = values.get("--task");
  if (
    (mode !== "merge" && mode !== "watch") ||
    !taskName(task) ||
    !flags.slice(0, 5).every((key) => values.has(key))
  )
    return null;
  return { values, mode, task };
}

async function commandRun(options: NonNullable<ReturnType<typeof parse>>) {
  const { values, mode, task } = options;
  const dir = await realpath(values.get("--queue")!);
  const history = await eventHistory({ dir });
  const start = history[0];
  const fork = start?.data.fork;
  if (
    !start ||
    start.event !== "run.start" ||
    !runName(start.run_id) ||
    !forkName(fork)
  )
    throw new Error("No saved run fork");
  const workRoot = await realpath(values.get("--work-root")!);
  const cwd = resolve(process.cwd());
  if (
    inside(dir, workRoot) ||
    inside(workRoot, dir) ||
    inside(workRoot, cwd) ||
    inside(cwd, workRoot)
  )
    throw new Error("Work root overlaps a protected location");
  const env = join(process.cwd(), ".env");
  const { SONAR_TOKEN } = loadSecrets(env);
  const store = await openRunStore({
    runDir: dir,
    runId: start.run_id,
    launch: { stdin_closed: closedStdin() },
    knownValues: readEnvValues(env),
  });
  try {
    const ctx = {
      runId: start.run_id,
      taskId: task,
      fork,
      mode,
      project: values.get("--project-key")!,
      tiers: [1, 2],
    };
    const folder = join(workRoot, `${start.run_id}-${task}`);
    const repository = `${folder}.git`;
    const cleanup = () =>
      removeWorktree({
        root: workRoot,
        folder,
        repository,
        base: "",
        git: () => Promise.reject(new Error("No Git calls during cleanup")),
      });
    const sonar = createSonar(ctx.project, globalThis.fetch, SONAR_TOKEN);
    return await judgeTask(
      { dir, prefix: `tasks/${task}`, runId: ctx.runId, taskId: task, store },
      ctx,
      {
        repository,
        cleanup,
        sonar,
        clock: wallClock,
        ...(values.has("--gh") ? { gh: values.get("--gh")! } : {}),
        ...(values.has("--git") ? { git: values.get("--git")! } : {}),
      },
    );
  } finally {
    await store.close();
  }
}

export async function judgeOneCommand(
  args: string[],
  output: (line: string) => void,
) {
  const parsed = parse(args);
  if (!parsed) {
    output(usage);
    return 2;
  }
  try {
    const result = await commandRun(parsed);
    output([result.verdict, ...result.reasons].join(" "));
    return result.verdict === "REFUSED" ? 1 : 0;
  } catch {
    output(
      "judge-one stopped; check the run evidence and resume the same task if an intent is unresolved",
    );
    return 1;
  }
}
