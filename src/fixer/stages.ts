import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { policySha256 } from "../config/policy.js";
import { buildTaskIr, type TaskIr } from "../picker/task-ir.js";
import { finishedP3 } from "../picker/intake-steps.js";
import type { CanonicalIssue, QueueTask } from "../picker/types.js";
import {
  isDigest,
  sha256,
  type JsonObject,
  type JsonValue,
} from "../store/canonical-json.js";
import { makeStepIdentity, makeTaskId } from "../store/keys.js";
import { matchesStepEnvelope } from "../store/run-step.js";
import { launchName, readReceipt } from "./launch.js";
import {
  loadBytes,
  loadJson,
  objectValue,
  step,
  taskPath,
  type RunFiles,
} from "./files.js";
import {
  lostWorktree,
  readJob,
  runJob,
  saveJob,
  type FixReceipt,
  type JobState,
  type JobDeps,
} from "./job.js";
import { capturePatch, type PatchRefusal } from "./patch.js";
import { renderPrompt } from "./prompt.js";
import {
  openWorktree,
  revisionPattern,
  type WorktreeOptions,
} from "./worktree.js";

export type FixOneOutcome =
  | { kind: "captured"; headSha: string }
  | { kind: "refused" | "deferred" | "error"; codes: string[] };
export interface StageOptions {
  clone: string;
  fork: string;
  projectKey: string;
  workRoot: string;
  identity: { name: string; email: string };
  freshIssue: (key: string) => Promise<unknown>;
  template: string;
  git: WorktreeOptions["git"];
  queued: QueuedInput;
}

type QueuedInput = { task: QueueTask; expected: CanonicalIssue; base: string };
export async function loadQueued(
  files: RunFiles,
  project: string,
): Promise<QueuedInput> {
  const deal = await finishedP3(files.dir, files.runId);
  const task = deal?.output.queue.find((item) => item.task_id === files.taskId);
  if (!task || makeTaskId(project, task.issue_key) !== files.taskId)
    throw new Error("Task is not in the saved queue for this project");
  const metadata = objectValue(
    await loadJson(join(files.dir, "01-intake/meta.json")),
  );
  const base = objectValue(metadata.output).analysis_sha;
  if (
    metadata.step !== "P1" ||
    metadata.status !== "done" ||
    typeof base !== "string" ||
    !revisionPattern.test(base)
  )
    throw new Error("Invalid saved P1 analysis revision");
  const lines = (await readFile(join(files.dir, "02-canonical.jsonl"), "utf8"))
    .trimEnd()
    .split("\n");
  const issues = lines
    .map((line) => objectValue(JSON.parse(line)))
    .filter((issue) => issue.issue_key === task.issue_key);
  const expected = issues[0];
  if (
    issues.length !== 1 ||
    !expected ||
    expected.rule !== task.rule ||
    expected.file !== task.file
  )
    throw new Error("Task does not match saved canonical issue");
  return { task, expected: expected as CanonicalIssue, base };
}

function decodeIr(value: JsonValue, files: RunFiles, base: string): JsonObject {
  const obj = objectValue(value);
  if (
    obj.schema !== "hg.ir/1" ||
    obj.task_id !== files.taskId ||
    obj.run_id !== files.runId ||
    objectValue(obj.repo).base_sha !== base ||
    !Array.isArray(objectValue(obj.target).windows)
  )
    throw new Error("Invalid P4 IR");
  return obj as JsonObject;
}

async function makeIr(files: RunFiles, opts: StageOptions): Promise<TaskIr> {
  const { task, expected, base } = opts.queued;
  const reads = {
    task,
    fork: opts.fork,
    project: opts.projectKey,
    base,
    policy: policySha256,
    expected,
  } as JsonObject;
  const stored = await step(
    files,
    "P4",
    "04-ir.json",
    reads,
    (v) => decodeIr(v, files, base),
    async () => {
      const ir = await buildTaskIr({
        runId: files.runId,
        projectKey: opts.projectKey,
        fork: opts.fork,
        baseSha: base,
        analysisSha: base,
        cloneDir: opts.clone,
        issueKey: task.issue_key,
        expectedIssue: expected,
        freshIssue: opts.freshIssue,
        gitShow: async (_program, args) => opts.git(args),
      });
      return {
        ...ir,
        limits: { ...ir.limits, frozen_paths: [...ir.limits.frozen_paths] },
      };
    },
  );
  return stored as unknown as TaskIr;
}

async function makePrompt(
  files: RunFiles,
  ir: TaskIr,
  template: string,
): Promise<Buffer> {
  const rendered = renderPrompt(ir, template);
  const name = "05-prompt.md";
  const write = () =>
    files.store.writeRawArtifact(`${files.prefix}/${name}`, rendered.bytes);
  await step(
    files,
    "P5",
    "05-prompt.json",
    {
      ir,
      template: sha256(template),
      prompt: rendered.sha256,
    } as unknown as JsonObject,
    (v) => {
      const out = objectValue(v);
      if (
        out.sha256 !== rendered.sha256 ||
        out.template_version !== rendered.templateVersion
      )
        throw new Error("Invalid P5 prompt metadata");
      return out as JsonObject;
    },
    async () => {
      await write();
      return {
        sha256: rendered.sha256,
        characters: rendered.characters,
        template_version: rendered.templateVersion,
        truncated: rendered.truncated,
      };
    },
  );
  const existing = await loadBytes(taskPath(files, name));
  if (existing === null) await write();
  else if (sha256(existing) !== rendered.sha256)
    throw new Error("Saved prompt does not match P5 hash");
  return rendered.bytes;
}

const patchName = "07-patch.json";
function failed(receipt: FixReceipt): FixOneOutcome {
  if (receipt.status === "E05_QUOTA" || receipt.status === "E09_SIGN_IN")
    return { kind: "deferred", codes: [receipt.status] };
  return { kind: "error", codes: [receipt.status] };
}
async function makeFix(
  files: RunFiles,
  ir: TaskIr,
  tree: WorktreeOptions,
  prompt: Buffer,
  deps: JobDeps,
  identity: StageOptions["identity"],
  elapsedMs: number,
): Promise<FixReceipt> {
  let job = await readJob(files);
  job.activeMs += elapsedMs;
  if (
    job.state.terminal === "accepted" &&
    !(await completedPatch(files, ir, job, identity)) &&
    !(await openWorktree(tree))
  ) {
    job = lostWorktree(job);
    await saveJob(files, job);
  }
  if (job.state.terminal === "E03_FIXER_FAILED")
    return {
      status: job.state.terminal,
      attempt: job.state.attempt,
      finishedAt: new Date(deps.now()).toISOString(),
      cannotFix: false,
    };
  return step(
    files,
    "P6",
    "06-fix.json",
    {
      prompt: sha256(prompt),
      base: ir.repo.base_sha,
      first_attempt: job.minimumAttempt,
      config: deps.config,
    },
    (v) => {
      const obj = objectValue(v);
      if (
        typeof obj.status !== "string" ||
        ![1, 2].includes(Number(obj.attempt)) ||
        typeof obj.finishedAt !== "string" ||
        !Number.isFinite(Date.parse(obj.finishedAt)) ||
        typeof obj.cannotFix !== "boolean"
      )
        throw new Error("Invalid P6 fix envelope");
      return obj as FixReceipt;
    },
    () => runJob(files, tree, job, prompt, deps),
  );
}

type SavedPatch =
  | { kind: "captured"; head_sha: string; diff_sha256: string }
  | { kind: "refused"; codes: PatchRefusal[] }
  | { kind: "error"; codes: string[] };
function decodePatch(value: JsonValue): SavedPatch {
  const out = objectValue(value);
  if (
    out.kind === "captured" &&
    typeof out.head_sha === "string" &&
    revisionPattern.test(out.head_sha) &&
    isDigest(out.diff_sha256)
  )
    return out as SavedPatch;
  if (
    (out.kind === "refused" || out.kind === "error") &&
    Array.isArray(out.codes) &&
    out.codes.length &&
    out.codes.every((code: unknown) => typeof code === "string")
  )
    return out as SavedPatch;
  throw new Error("Invalid P7 patch envelope");
}
function patchReads(
  ir: TaskIr,
  receipt: FixReceipt,
  identity: StageOptions["identity"],
) {
  return {
    receipt,
    base: ir.repo.base_sha,
    limits: { ...ir.limits, frozen_paths: [...ir.limits.frozen_paths] },
    identity,
    policy: policySha256,
  };
}
async function completedPatch(
  files: RunFiles,
  ir: TaskIr,
  job: JobState,
  identity: StageOptions["identity"],
): Promise<boolean> {
  const raw = await loadBytes(taskPath(files, patchName));
  if (!raw) return false;
  const observed = await readReceipt(files, launchName(job.state));
  if (!observed) return false;
  const receipt: FixReceipt = {
    status: "accepted",
    attempt: job.state.attempt,
    finishedAt: observed.finishedAt,
    cannotFix: observed.cannotFix,
  };
  const key = makeStepIdentity({
    runId: files.runId,
    taskId: files.taskId,
    step: "P7",
    version: 1,
    reads: patchReads(ir, receipt, identity),
  });
  try {
    const saved: unknown = JSON.parse(raw.toString());
    if (!matchesStepEnvelope(saved, key)) return false;
    const output = decodePatch(saved.output);
    if (output.kind !== "captured") return true;
    const diff = await loadBytes(taskPath(files, "07-patch.diff"));
    return diff !== null && sha256(diff) === output.diff_sha256;
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      (error instanceof Error &&
        ["Expected a JSON object", "Invalid P7 patch envelope"].includes(
          error.message,
        ))
    )
      return false;
    throw error;
  }
}
async function makePatch(
  files: RunFiles,
  ir: TaskIr,
  tree: WorktreeOptions,
  receipt: FixReceipt,
  identity: StageOptions["identity"],
): Promise<FixOneOutcome> {
  const output = await step<SavedPatch>(
    files,
    "P7",
    patchName,
    patchReads(ir, receipt, identity),
    decodePatch,
    async () => {
      const opened = await openWorktree(tree);
      if (!opened) return { kind: "error", codes: ["E03_FIXER_FAILED"] };
      const patch = await capturePatch({
        tree: opened,
        limits: ir.limits,
        taskId: files.taskId,
        identity,
        finishedAt: receipt.finishedAt,
        cannotFix: receipt.cannotFix,
      });
      const { diff, ...metadata } = patch;
      await files.store.writeRawArtifact(`${files.prefix}/07-patch.diff`, diff);
      return metadata;
    },
  );
  if (output.kind !== "captured")
    return { kind: output.kind, codes: output.codes };
  const diff = await loadBytes(taskPath(files, "07-patch.diff"));
  if (!diff || sha256(diff) !== output.diff_sha256)
    throw new Error("Saved patch does not match P7 hash");
  return { kind: "captured", headSha: output.head_sha };
}

export async function runStages(
  files: RunFiles,
  opts: StageOptions,
  deps: JobDeps,
): Promise<FixOneOutcome> {
  const started = deps.now();
  let ir: TaskIr;
  try {
    ir = await makeIr(files, opts);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("E08_ISSUE_GONE:"))
      return { kind: "refused", codes: ["E08_ISSUE_GONE"] };
    throw error;
  }
  const prompt = await makePrompt(files, ir, opts.template);
  const tree: WorktreeOptions = {
    clone: opts.clone,
    workRoot: opts.workRoot,
    taskId: files.taskId,
    runId: files.runId,
    base: ir.repo.base_sha,
    git: opts.git,
  };
  const receipt = await makeFix(
    files,
    ir,
    tree,
    prompt,
    deps,
    opts.identity,
    Math.max(0, deps.now() - started),
  );
  if (receipt.status !== "accepted") return failed(receipt);
  return makePatch(files, ir, tree, receipt, opts.identity);
}
