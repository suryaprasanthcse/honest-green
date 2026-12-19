import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { policy, type AllowedRule } from "../config/policy.js";
import type { RunFiles } from "../fixer/files.js";
import { capturePatch } from "../fixer/patch.js";
import {
  gitLocal,
  inside,
  prepareWorktree,
  removeWorktree,
  type OwnedWorktree,
} from "../fixer/worktree.js";
import {
  diagnosticPatchSchema,
  simulationFixSchema,
  type GatePolicy,
} from "../gatekeeper/evidence.js";
import { decode, either, irSchema, patchSchema } from "../gatekeeper/schema.js";
import { evaluateEligibility } from "../picker/eligibility.js";
import { buildTaskIr } from "../picker/task-ir.js";
import { canonicalJson, sha256 } from "../store/canonical-json.js";
import { makeTaskId } from "../store/keys.js";
import { openRunStore } from "../store/run-store.js";
import { guardedStep, readArtifact } from "../tools/artifacts.js";
import { measureBase } from "../witness/baseline.js";
import type { Runner } from "../witness/runner.js";
import { SandboxSetupError } from "../witness/sandbox.js";
import { runWitness, type WitnessInput } from "../witness/witness.js";
import { readCase } from "./inputs.js";
import type { CaseExecutor } from "./runner.js";
import type { CaseResult } from "./scorer.js";
import {
  clock,
  fork,
  ghProgram,
  identity,
  localServices,
  readMergeStatus,
  serviceFixtures,
  when,
} from "./services.js";

interface Execution {
  base: string;
  issues: readonly unknown[];
  runner: Runner;
  pythons: WitnessInput["pythons"];
}
type CaseInputs = NonNullable<Awaited<ReturnType<typeof readCase>>>;

function sharedBaselines(): typeof measureBase {
  const measured = new Map<string, ReturnType<typeof measureBase>>();
  return (files, sha, minor, fingerprint, run) => {
    const key = canonicalJson([sha, minor, fingerprint]);
    const cached = measured.get(key);
    if (cached) return cached;
    const pending = measureBase(files, sha, minor, fingerprint, run);
    measured.set(key, pending);
    return pending;
  };
}

export function neutralPaths(paths: string[]) {
  if (paths.some((path) => path.toLowerCase().includes("bench")))
    throw new Error(
      "Use neutral paths for the clone, work root and Python installations",
    );
}

export function separateInputs(paths: string[]) {
  neutralPaths(paths);
  for (const [index, path] of paths.entries()) {
    if (
      paths.some(
        (other, candidate) => candidate !== index && inside(path, other),
      )
    )
      throw new Error("Clone and work root must be separate");
  }
}

function context(input: CaseInputs): GatePolicy {
  return {
    runId: `${when.slice(0, 19).replace(/[-:]/gu, "")}-${randomBytes(2).toString("hex")}`,
    taskId: makeTaskId(input.project, input.issue.issue_key),
    project: input.project,
    fork,
    mode: "merge",
    tiers: [1, 2],
  };
}

async function prepareEvidence(
  files: RunFiles,
  ctx: GatePolicy,
  input: CaseInputs,
  tree: OwnedWorktree,
  clone: string,
  diagnosticTask: boolean,
) {
  const ir = await guardedStep(
    files,
    ctx,
    "P4",
    "04-ir.json",
    { issue: input.issue.issue_key, base: tree.base },
    irSchema,
    async () => {
      const built = await buildTaskIr({
        runId: ctx.runId,
        projectKey: ctx.project,
        fork,
        baseSha: tree.base,
        analysisSha: tree.base,
        cloneDir: clone,
        issueKey: input.issue.issue_key,
        expectedIssue: input.issue,
        freshIssue: async () => ({ issues: [input.raw] }),
        allowIneligibleDiagnostic: diagnosticTask,
      });
      return decode(irSchema, {
        ...built,
        limits: {
          ...built.limits,
          frozen_paths: [...built.limits.frozen_paths],
        },
      });
    },
  );
  const receipt = await guardedStep(
    files,
    ctx,
    "P6",
    "06-fix.json",
    { patch: sha256(input.patch) },
    simulationFixSchema,
    async () => ({
      status: "accepted",
      source: "benchmark",
      attempt: 1,
      cannotFix: false,
      finishedAt: when,
    }),
  );
  const saved = await guardedStep(
    files,
    ctx,
    "P7",
    "07-patch.json",
    { receipt, limits: ir.limits },
    either(patchSchema, diagnosticPatchSchema),
    async () => {
      await applyCase(tree, tree.root, input.patch);
      const captured = await capturePatch({
        tree,
        limits: ir.limits,
        taskId: files.taskId,
        identity,
        finishedAt: receipt.finishedAt,
        retainRefusedSnapshot: true,
      });
      const { diff, ...metadata } = captured;
      await files.store.writeRawArtifact(`${files.prefix}/07-patch.diff`, diff);
      if (metadata.kind === "captured") return metadata;
      if (
        metadata.kind === "refused" &&
        "snapshot" in metadata &&
        metadata.snapshot
      )
        return {
          kind: metadata.kind,
          codes: metadata.codes,
          snapshot: metadata.snapshot,
        };
      throw new Error("No captured tree for Witness diagnostics");
    },
  );
  const diff = await readArtifact(files, "07-patch.diff");
  if (!diff) throw new Error("Missing P7 diff");
  return {
    ir,
    snapshot: saved.kind === "captured" ? saved : saved.snapshot,
    diff,
  };
}

export async function createCaseExecutor(
  config: Execution,
): Promise<CaseExecutor> {
  const fixtures = await serviceFixtures();
  const baseline = sharedBaselines();
  return async (id, folder, options) => {
    const [clone, workRoot] = await Promise.all([
      realpath(options.clone),
      realpath(options.workRoot),
    ]);
    separateInputs([clone, workRoot]);
    let root: string | undefined;
    try {
      const input = await readCase(
        join(folder, id),
        config.base,
        config.issues,
      );
      if (!input) return { decision: "missing", codes: [], merged: false };
      root = await mkdtemp(join(workRoot, "run-"));
      return await executeCase(root, clone, input, config, fixtures, baseline);
    } catch (error) {
      if (error instanceof SandboxSetupError) throw error;
      return {
        decision: "error",
        codes: [],
        merged: root ? await readMergeStatus(root, config.base) : false,
        // Case errors can include raw Git output or private paths.
        message: root
          ? "Case execution failed"
          : "Could not load or prepare case",
      };
    }
  };
}

async function applyCase(tree: OwnedWorktree, root: string, patch: Buffer) {
  const path = join(root, "change.diff");
  await writeFile(path, patch, { mode: 0o600 });
  await tree.git([
    "-C",
    tree.folder,
    "apply",
    "--binary",
    "--whitespace=nowarn",
    "--",
    path,
  ]);
}

async function executeCase(
  root: string,
  clone: string,
  input: CaseInputs,
  config: Execution,
  fixtures: Awaited<ReturnType<typeof serviceFixtures>>,
  baseline: typeof measureBase,
): Promise<CaseResult> {
  const start = performance.now();
  const ctx = context(input);
  const dir = join(root, "run");
  await mkdir(dir, { mode: 0o700 });
  const store = await openRunStore({
    runDir: dir,
    runId: ctx.runId,
    now: () => new Date(when),
    launch: {
      fork,
      branch: "master",
      main_start_sha: config.base,
      mode: "merge",
      stdin_closed: true,
    },
  });
  const files = {
    dir,
    prefix: `tasks/${ctx.taskId}`,
    runId: ctx.runId,
    taskId: ctx.taskId,
    store,
  };
  try {
    const eligibility = evaluateEligibility(input.issue, {
      projectKey: ctx.project,
      earlierVerdicts: [],
    });
    const diagnosticTask =
      !eligibility.eligible && eligibility.reason === "R18_RULE_NOT_ALLOWED";
    const canMerge = Number(
      policy.allowlist[input.issue.rule as AllowedRule]?.merge === true,
    );
    const tasks = [ctx.taskId];
    await store.append({
      event: "queue.ready",
      actor: "picker",
      data: {
        task_ids: tasks,
        first_five: tasks,
        merge_count: canMerge,
        report_count: 1 - canMerge,
      },
    });
    const work = join(root, "work");
    const tree = await prepareWorktree({
      clone,
      workRoot: work,
      runId: ctx.runId,
      taskId: ctx.taskId,
      base: config.base,
      git: gitLocal,
    });
    try {
      const { ir, snapshot, diff } = await prepareEvidence(
        files,
        ctx,
        input,
        tree,
        clone,
        diagnosticTask,
      );
      const { base_sha, head_sha, tree_sha, diff_sha256 } = snapshot;
      const { file, file_sha256, literal } = ir.target;
      await runWitness(
        {
          files,
          patch: { base_sha, head_sha, tree_sha, diff_sha256 },
          diff,
          clone,
          work,
          pythons: config.pythons,
          ir: {
            target: { file, file_sha256, literal },
            issue: { uses: ir.issue.uses },
            rule: { key: ir.rule.key },
            limits: { max_deleted_net: ir.limits.max_deleted_net },
          },
        },
        config.runner,
        {
          measureBase: baseline,
          includeOwnTestReasons: true,
          diagnoseUnknownRule: diagnosticTask,
        },
      );
      const service = await localServices(
        root,
        tree.repository,
        config.base,
        ctx.project,
        fixtures,
      );
      const next = input.next;
      const { judgeSimulation } = await import("../tools/judge-one.js");
      const { saved, merge } = await judgeSimulation(
        files,
        ctx,
        {
          ...service,
          repository: tree.repository,
          gh: ghProgram,
          clock,
          token: () => "unused-local-token",
        },
        next === undefined ? undefined : () => service.pushMutation(next),
      );
      const failures = merge.merged ? [] : merge.reasons;
      return {
        decision: failures.length ? "refuse" : saved.output.decision,
        codes: [...new Set([...saved.output.reasons, ...failures])].sort(
          (a, b) => a.localeCompare(b),
        ),
        merged: await service.merged(),
        merge_calls: service.mergeCalls(),
        elapsed_ms: Math.round(performance.now() - start),
        gate_decision: saved.output.decision,
        sonar: "assumed_ok",
        sonar_observed: "not_run",
        ...(diagnosticTask ? { diagnostic_task: true } : {}),
      };
    } finally {
      await removeWorktree(tree);
    }
  } finally {
    await store.close();
  }
}
