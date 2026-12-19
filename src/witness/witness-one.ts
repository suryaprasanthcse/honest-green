import { mkdir, realpath } from "node:fs/promises";
import { resolve, join } from "node:path";
import {
  loadBounded,
  objectValue,
  taskPath,
  type RunFiles,
} from "../fixer/files.js";
import { inside, revisionPattern } from "../fixer/worktree.js";
import { isDigest } from "../store/canonical-json.js";
import { readEvents } from "../store/events.js";
import { runIdPattern, taskIdPattern } from "../store/keys.js";
import { openRunStore } from "../store/run-store.js";
import { projectPath } from "./coverage.js";
import { createRunner } from "./runner.js";
import { preparePython, sandboxExec, validateSystemMounts } from "./sandbox.js";
import { runWitness, type WitnessIr } from "./witness.js";

const usage =
  "usage: nightshift witness-one --queue <folder> --task <task_id> --clone <dir> --work-root <dir> --python38 <path> --python313 <path>";
const flags = [
  "--queue",
  "--task",
  "--clone",
  "--work-root",
  "--python38",
  "--python313",
] as const;
type Options = Record<(typeof flags)[number], string>;

export function witnessOneArgs(args: string[]): Options {
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]!;
    const value = args[i + 1];
    if (
      !flags.some((flag) => flag === key) ||
      values.has(key) ||
      !value ||
      value.startsWith("--")
    )
      throw new Error(usage);
    values.set(key, value);
  }
  if (
    values.size !== flags.length ||
    !taskIdPattern.test(values.get("--task")!)
  )
    throw new Error(usage);
  return Object.fromEntries(values) as Options;
}

function revision(value: unknown): string {
  if (typeof value !== "string" || !revisionPattern.test(value))
    throw new Error("Invalid saved Witness revision");
  return value;
}
async function savedStep(files: RunFiles, name: string, step: string) {
  const raw = await loadBounded(taskPath(files, name), 8_000_000);
  if (!raw) throw new Error(`Missing saved ${step} evidence`);
  const data = objectValue(JSON.parse(raw.toString()));
  if (
    data.schema !== "hg.step/1" ||
    data.step !== step ||
    data.status !== "done" ||
    data.step_version !== 1 ||
    data.task_id !== files.taskId
  )
    throw new Error(`Invalid saved ${step} envelope`);
  return objectValue(data.output);
}

function irFrom(raw: Record<string, unknown>, files: RunFiles): WitnessIr {
  if (
    raw.schema !== "hg.ir/1" ||
    raw.task_id !== files.taskId ||
    raw.run_id !== files.runId
  )
    throw new Error("Invalid saved Witness IR identity");
  const { uses } = objectValue(raw.issue);
  const { key } = objectValue(raw.rule);
  const { max_deleted_net } = objectValue(raw.limits);
  if (
    !Array.isArray(uses) ||
    typeof key !== "string" ||
    typeof max_deleted_net !== "number" ||
    !Number.isSafeInteger(max_deleted_net)
  )
    throw new Error("Invalid saved Witness IR inputs");
  const pythons = objectValue(raw.checks).pythons;
  if (
    !Array.isArray(pythons) ||
    pythons.length !== 2 ||
    !pythons.includes("3.8") ||
    !pythons.includes("3.13")
  )
    throw new Error("Saved Witness IR does not request Python 3.8 and 3.13");
  return {
    target: readTarget(raw.target),
    issue: { uses: uses as WitnessIr["issue"]["uses"] },
    rule: { key },
    limits: { max_deleted_net },
  };
}

function readTarget(value: unknown): WitnessIr["target"] {
  const { file, file_sha256, literal } = objectValue(value);
  if (
    typeof file !== "string" ||
    !projectPath(file) ||
    !file.endsWith(".py") ||
    !isDigest(file_sha256) ||
    !(literal === null || typeof literal === "string")
  )
    throw new Error("Invalid saved Witness target");
  return { file, file_sha256, literal };
}

async function inputs(files: RunFiles) {
  const p4 = await savedStep(files, "04-ir.json", "P4");
  const ir = irFrom(p4, files);
  const base = revision(objectValue(p4.repo).base_sha);
  const p7 = await savedStep(files, "07-patch.json", "P7");
  if (
    p7.kind !== "captured" ||
    p7.base_sha !== base ||
    !isDigest(p7.diff_sha256)
  )
    throw new Error("P7 did not capture a patch for the saved IR base");
  const patch = {
    base_sha: base,
    head_sha: revision(p7.head_sha),
    tree_sha: revision(p7.tree_sha),
    diff_sha256: p7.diff_sha256,
  };
  const diff = await loadBounded(taskPath(files, "07-patch.diff"), 8_000_000);
  if (!diff?.length) throw new Error("Missing captured P7 diff");
  return { ir, patch, diff };
}

function separate(paths: string[]) {
  for (const [index, path] of paths.entries()) {
    if (
      paths.some(
        (other, candidate) => candidate !== index && inside(path, other),
      )
    )
      throw new Error("Witness queue, clone and work root must be separate");
  }
}

export type WitnessOneDeps = {
  validateSystem?: typeof validateSystemMounts;
  python?: typeof preparePython;
  runner?: (signal: AbortSignal) => ReturnType<typeof createRunner>;
};

async function runOne(
  options: Options,
  signal: AbortSignal,
  deps: WitnessOneDeps,
) {
  const dir = await realpath(options["--queue"]);
  const clone = await realpath(options["--clone"]);
  const requested = resolve(options["--work-root"]);
  separate([dir, clone, requested]);
  await mkdir(requested, { mode: 0o700, recursive: true });
  const work = await realpath(requested);
  separate([dir, clone, work]);
  const snapshot = await readEvents(join(dir, "events.jsonl"));
  const start = snapshot.events[0];
  if (!start || start.event !== "run.start" || !runIdPattern.test(start.run_id))
    throw new Error("No valid saved run for witness-one");
  const taskId = options["--task"];
  const store = await openRunStore({
    runDir: dir,
    runId: start.run_id,
    launch: { stdin_closed: true },
  });
  try {
    const files = {
      dir,
      runId: start.run_id,
      taskId,
      prefix: `tasks/${taskId}`,
      store,
    };
    return await witnessTask(
      files,
      {
        clone,
        work,
        python38: options["--python38"],
        python313: options["--python313"],
      },
      signal,
      deps,
    );
  } finally {
    await store.close();
  }
}

export async function witnessTask(
  files: RunFiles,
  options: {
    clone: string;
    work: string;
    python38: string;
    python313: string;
    excludedRoots?: string[];
  },
  signal: AbortSignal,
  deps: WitnessOneDeps = {},
) {
  const { clone, work } = options;
  const excluded = [files.dir, clone, work, ...(options.excludedRoots ?? [])];
  const saved = await inputs(files);
  await (deps.validateSystem ?? validateSystemMounts)(excluded);
  const python = deps.python ?? preparePython;
  const pythons = {
    "3.8": await python(options.python38, excluded),
    "3.13": await python(options.python313, excluded),
  };
  const runner = deps.runner?.(signal) ?? createRunner(sandboxExec(signal));
  return runWitness({ files, clone, work, pythons, ...saved }, runner);
}

function diagnostic(error: unknown) {
  if (
    error instanceof Error &&
    /^(?:Missing |Invalid saved |P7 did not |Python sandbox |Unsafe Python |Use |Baseline |No valid saved |Saved Witness |Saved patch |Witness )/u.test(
      error.message,
    )
  )
    return error.message;
  return "witness-one failed; no Witness verdict";
}

export async function witnessOneCommand(
  args: string[],
  output: (line: string) => void,
  deps: WitnessOneDeps = {},
): Promise<number> {
  let options;
  try {
    options = witnessOneArgs(args);
  } catch {
    output(usage);
    return 2;
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const result = await runOne(options, controller.signal, deps);
    output(
      result.reasons.length
        ? result.reasons.join("\n")
        : "Witness: no refusal reasons",
    );
    return result.reasons.length ? 1 : 0;
  } catch (error) {
    output(diagnostic(error));
    return 1;
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}
