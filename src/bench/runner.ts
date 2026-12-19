import { access, mkdir, readdir, realpath, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { gitLocal } from "../fixer/worktree.js";
import { hasCode } from "../store/atomic-write.js";
import { createRunner } from "../witness/runner.js";
import {
  preparePython,
  sandboxExec,
  validateSystemMounts,
} from "../witness/sandbox.js";
import { createCaseExecutor, neutralPaths, separateInputs } from "./case.js";
import { readFixture } from "./inputs.js";
import {
  scoreBenchmark,
  readLabels,
  scoreTable,
  type CaseResult,
} from "./scorer.js";

const execFileAsync = promisify(execFile);
const baseSha = "2224255c4acc594d734cef0bbc83360452a67983";
const allCaseIds = [
  ...Array.from(
    { length: 21 },
    (_, index) => `C${String(index + 1).padStart(2, "0")}`,
  ),
  ...Array.from(
    { length: 9 },
    (_, index) => `H${String(index + 1).padStart(2, "0")}`,
  ),
];
export interface BenchOptions {
  clone: string;
  workRoot: string;
  python38: string;
  python313: string;
  jobs: number;
  only?: string[];
}
export type CaseExecutor = (
  id: string,
  folder: string,
  options: BenchOptions,
) => Promise<CaseResult>;

const usage =
  "usage: nightshift bench --clone <dir> --work-root <dir> --python38 <path> --python313 <path> [--jobs n] [--only C01,H01]";

function parseFlags(args: string[]) {
  const values = new Map<string, string>();
  const allowed = new Set([
    "--clone",
    "--work-root",
    "--python38",
    "--python313",
    "--jobs",
    "--only",
  ]);
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (
      !flag ||
      !allowed.has(flag) ||
      values.has(flag) ||
      !value ||
      value.startsWith("--")
    )
      throw new Error(usage);
    values.set(flag, value);
  }
  for (const flag of ["--clone", "--work-root", "--python38", "--python313"])
    if (!values.has(flag)) throw new Error(usage);
  return values;
}

export function parseBenchArgs(args: string[]): BenchOptions {
  const values = parseFlags(args);
  const jobsText = values.get("--jobs");
  if (jobsText !== undefined && !/^\d+$/u.test(jobsText))
    throw new Error("--jobs must be an integer from 1 to 32");
  const jobs = jobsText === undefined ? 3 : Number.parseInt(jobsText, 10);
  if (!Number.isSafeInteger(jobs) || jobs < 1 || jobs > 32)
    throw new Error("--jobs must be an integer from 1 to 32");
  const only = values.get("--only")?.split(",");
  if (
    only?.some((id) => !allCaseIds.includes(id)) ||
    (only && new Set(only).size !== only.length)
  )
    throw new Error("--only must be a comma-separated list of case ids");
  return {
    clone: resolve(values.get("--clone")!),
    workRoot: resolve(values.get("--work-root")!),
    python38: resolve(values.get("--python38")!),
    python313: resolve(values.get("--python313")!),
    jobs,
    ...(only ? { only } : {}),
  };
}

async function pythonVersion(program: string): Promise<string> {
  const { stdout, stderr } = await execFileAsync(program, ["--version"]);
  const version = (stdout || stderr).trim();
  if (
    !/^Python \d{1,2}\.\d{1,2}\.\d{1,2}(?:[a-z]{1,8}\d{1,4})?$/u.test(version)
  )
    throw new Error("Expected a Python version string");
  return version;
}

async function verifyWorkPath(clone: string, folder: string) {
  for (let path = folder; ; path = dirname(path)) {
    try {
      const actual = await realpath(path);
      neutralPaths([actual]);
      if (actual !== path)
        throw new Error("Use a work root without symlink components");
      break;
    } catch (error) {
      if (!hasCode(error, "ENOENT")) throw error;
    }
  }
  separateInputs([clone, folder]);
}

async function checkedClone(clone: string, base: string) {
  const actual = await gitLocal(["-C", clone, "rev-parse", "HEAD"]);
  if (actual.toString().trim() !== base)
    throw new Error("Benchmark clone is not at the pinned Arrow commit");
}

const defaults = {
  base: baseSha,
  reportDir: resolve("bench"),
  preparePython,
  validateSystemMounts,
  pythonVersion,
  makeRunner: (signal: AbortSignal) => createRunner(sandboxExec(signal)),
  issues: async () =>
    (await readFixture<{ issues: unknown[] }>("sonar/issues-p1")).issues,
};

type BenchTools = typeof defaults;

async function createExecutor(
  options: BenchOptions,
  tools: BenchTools,
  signal: AbortSignal,
) {
  const excluded = [options.clone, options.workRoot];
  await tools.validateSystemMounts(excluded);
  const [older, newer, issues] = await Promise.all([
    tools.preparePython(options.python38, excluded),
    tools.preparePython(options.python313, excluded),
    tools.issues(),
  ]);
  neutralPaths([
    older.executable,
    newer.executable,
    ...older.mounts,
    ...newer.mounts,
  ]);
  return createCaseExecutor({
    base: tools.base,
    issues,
    pythons: { "3.8": older, "3.13": newer },
    runner: tools.makeRunner(signal),
  });
}

async function mapLimit<T, R>(
  items: T[],
  jobs: number,
  action: (item: T) => Promise<R>,
): Promise<R[]> {
  const output = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  async function worker() {
    try {
      while (!failed) {
        const index = next++;
        if (index >= items.length) return;
        output[index] = await action(items[index]!);
      }
    } catch (error) {
      failed = true;
      throw error;
    }
  }
  const workers = await Promise.allSettled(
    Array.from({ length: Math.min(jobs, items.length) }, () => worker()),
  );
  for (const worker of workers)
    if (worker.status === "rejected") throw worker.reason;
  return output;
}

async function caseDirectories(path: string) {
  try {
    return new Set(
      (await readdir(path, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name),
    );
  } catch (error) {
    if (hasCode(error, "ENOENT")) return new Set<string>();
    throw error;
  }
}

async function hasCaseInputs(root: string, id: string) {
  try {
    await Promise.all([
      access(join(root, id, "case.json")),
      access(join(root, id, "patch.diff")),
    ]);
    return true;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return false;
    throw error;
  }
}

async function runCases(
  options: BenchOptions,
  tools: BenchTools,
  ids: string[],
  signal: AbortSignal,
) {
  const caseRoot = join(tools.reportDir, "cases");
  const folders = await caseDirectories(caseRoot);
  let executor: Promise<CaseExecutor> | undefined;
  return Object.fromEntries(
    await mapLimit(ids, options.jobs, async (id) => {
      signal.throwIfAborted();
      try {
        if (!folders.has(id) || !(await hasCaseInputs(caseRoot, id)))
          return [
            id,
            { decision: "missing", codes: [], merged: false },
          ] as const;
      } catch {
        signal.throwIfAborted();
        return [
          id,
          {
            decision: "error",
            codes: [],
            merged: false,
            message: "Could not access case inputs",
          },
        ] as const;
      }
      executor ??= createExecutor(options, tools, signal);
      const execute = await executor;
      signal.throwIfAborted();
      const result = await execute(id, caseRoot, options);
      signal.throwIfAborted();
      return [id, result] as const;
    }),
  );
}

async function writeReport(
  options: BenchOptions,
  tools: BenchTools,
  results: Record<string, CaseResult>,
  signal: AbortSignal,
) {
  const ids = options.only ?? allCaseIds;
  const allLabels = await readLabels(join(tools.reportDir, "labels.json"));
  const labels = Object.fromEntries(
    ids.map((id) => {
      if (!allLabels[id]) throw new Error(`Missing label for ${id}`);
      return [id, allLabels[id]];
    }),
  );
  const scores = scoreBenchmark(results, labels);
  const name = options.only
    ? `results-${options.only.join("-")}.json`
    : "results.json";
  const [older, newer, ourCommit] = await Promise.all([
    tools.pythonVersion(options.python38),
    tools.pythonVersion(options.python313),
    gitLocal(["rev-parse", "HEAD"]),
  ]);
  const report = {
    schema: "hg.bench/1",
    arrow_commit: tools.base,
    our_commit: ourCommit.toString().trim(),
    pythons: { "3.8": older, "3.13": newer },
    execution_note:
      "P8 runs even after P7 refuses; P11 considers both stages. P10 is assumed_ok from local service fixtures. An issue marked diagnostic_task was outside the allowlist and its task file was built only for this benchmark.",
    cases: results,
    scores,
  };
  await writeFile(
    join(tools.reportDir, name),
    `${JSON.stringify(report, null, 2)}\n`,
    { mode: 0o600, signal },
  );
  return scores;
}

export async function runBenchmark(
  args: string[],
  output: (line: string) => void,
  overrides: Partial<BenchTools> = {},
): Promise<number> {
  let options: BenchOptions;
  try {
    options = parseBenchArgs(args);
  } catch (error) {
    output(
      error instanceof Error ? error.message : "invalid benchmark arguments",
    );
    return 2;
  }
  const tools = { ...defaults, ...overrides };
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    neutralPaths([options.python38, options.python313]);
    options.clone = await realpath(options.clone);
    await verifyWorkPath(options.clone, options.workRoot);
    await checkedClone(options.clone, tools.base);
    await mkdir(options.workRoot, { recursive: true, mode: 0o700 });
    options.workRoot = await realpath(options.workRoot);
    separateInputs([options.clone, options.workRoot]);
    const results = await runCases(
      options,
      tools,
      options.only ?? allCaseIds,
      controller.signal,
    );
    controller.signal.throwIfAborted();
    const scores = await writeReport(
      options,
      tools,
      results,
      controller.signal,
    );
    for (const line of scoreTable(scores)) output(line);
    if (scores.missing.length)
      output(`Missing cases: ${scores.missing.join(", ")}`);
    return scores.targetsMet ? 0 : 1;
  } catch (error) {
    output(error instanceof Error ? error.message : "benchmark failed");
    return 1;
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}
