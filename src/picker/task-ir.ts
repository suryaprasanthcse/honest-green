import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { policy, policySha256 } from "../config/policy.js";
import { expectedDeletedNet } from "../config/deleted-net.js";
import { isObject, sha256 } from "../store/canonical-json.js";
import { makeTaskId } from "../store/keys.js";
import type { CanonicalIssue } from "./types.js";
import { canonicalizeIssue } from "./canonicalize.js";
import { evaluateEligibility } from "./eligibility.js";
import { pythonSource } from "./python-source.js";
export { pythonStringValue } from "./python-source.js";

const execFileAsync = promisify(execFile);
export interface TaskIrOptions {
  runId: string;
  projectKey: string;
  fork: string;
  baseSha: string;
  analysisSha: string;
  cloneDir: string;
  issueKey: string;
  expectedIssue: CanonicalIssue;
  freshIssue: (key: string) => Promise<unknown>;
  allowIneligibleDiagnostic?: boolean;
  gitShow?: (program: string, args: string[]) => Promise<Uint8Array>;
  pythonVersions?: [string, string];
  toolVersions?: { tirion: string; omega: string; nightshift: string };
}
type Window = { start: number; end: number };
export interface TaskIr {
  schema: "hg.ir/1";
  task_id: string;
  run_id: string;
  issue: CanonicalIssue & { statement: string; use_count: number };
  rule: {
    key: string;
    name: string;
    tier: number;
    merge: "yes" | "no";
    shape: string | null;
  };
  repo: {
    fork: string;
    main_branch: typeof policy.mainBranch;
    base_sha: string;
    sonar_analysis_sha: string;
  };
  target: {
    file: string;
    file_sha256: string;
    literal: string | null;
    windows: Array<Window & { class: string | null; text: string }>;
  };
  limits: {
    max_changed_lines: number;
    max_hunks: number;
    max_files: number;
    max_deleted_net: number;
    allowed_paths: string[];
    frozen_paths: readonly string[];
  };
  checks: { pythons: string[]; targeted_tests: string[]; full_tests: true };
  budget: { max_model_requests: number; timeout_s: number; attempts: number };
  fixer: {
    provider: typeof policy.taskIr.fixerProvider;
    model: typeof policy.taskIr.fixerModel;
  };
  versions: {
    prompt: typeof policy.taskIr.promptVersion;
    policy_sha256: string;
    tirion: string;
    omega: string;
    nightshift: string;
  };
}

function statement(issue: CanonicalIssue, literal: string | null): string {
  if (literal === null)
    return `${issue.message ?? ""}${issue.line === null ? "" : ` on line ${issue.line}`}`;
  const byLine = new Map<number, number>();
  for (const use of issue.uses)
    byLine.set(use.line, (byLine.get(use.line) ?? 0) + 1);
  const details = [...byLine.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(
      ([line, count]) =>
        `${count} use${count === 1 ? "" : "s"} on line ${line}`,
    )
    .join(", ");
  return `Define a constant instead of duplicating the literal ${JSON.stringify(literal)} ${issue.uses.length} times: ${details}.`;
}
function windowsFor(
  lineCount: number,
  positions: Window[],
  radius: number,
): Window[] {
  const ranges = positions
    .map(({ start, end }) => ({
      start: Math.max(1, start - radius),
      end: Math.min(lineCount, end + radius),
    }))
    .sort((a, b) => a.start - b.start);
  const merged: Window[] = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (last && range.start <= last.end + 1)
      last.end = Math.max(last.end, range.end);
    else merged.push(range);
  }
  if (
    merged.reduce((sum, item) => sum + item.end - item.start + 1, 0) >
    policy.windows.maxLines
  )
    throw new Error("Task source windows exceed 200 lines");
  return merged;
}

function oneMatchingIssue(response: unknown, key: string) {
  if (!isObject(response))
    throw new Error("Fresh Sonar issue response is malformed");
  const { issues } = response;
  if (!Array.isArray(issues))
    throw new Error("Fresh issue response has no issues array");
  const [fresh]: unknown[] = issues;
  if (issues.length === 1 && !isObject(fresh))
    throw new Error("Fresh Sonar issue response is malformed");
  if (!isObject(fresh) || issues.length !== 1 || fresh.key !== key)
    throw new Error(
      "E08_ISSUE_GONE: fresh issue lookup did not return exactly one matching issue",
    );
  return fresh;
}

async function readIssue(options: TaskIrOptions) {
  const fresh = oneMatchingIssue(
    await options.freshIssue(options.issueKey),
    options.issueKey,
  );
  const issue = canonicalizeIssue(fresh, options.projectKey);
  if (issue.status !== "OPEN" && issue.status !== "CONFIRMED")
    throw new Error("E08_ISSUE_GONE: issue is no longer open");
  const { file } = issue;
  if (!validPath(file))
    throw new Error("Fresh Sonar issue has invalid component path");
  if (issue.cross_file)
    throw new Error("Fresh Sonar issue has a cross-file location");
  if (
    issue.issue_key !== options.expectedIssue.issue_key ||
    issue.rule !== options.expectedIssue.rule ||
    file !== options.expectedIssue.file
  )
    throw new Error(
      "Fresh Sonar issue key, rule or file differs from queued issue",
    );
  return { issue, file };
}
function validPath(file: string | null): file is string {
  return (
    file !== null &&
    file.startsWith("arrow/") &&
    !file.includes("\\\\") &&
    !file.split("/").some((part) => !part || part === "." || part === "..")
  );
}
async function readSource(
  options: TaskIrOptions,
  file: string,
): Promise<Uint8Array> {
  const args = ["-C", options.cloneDir, "show", `${options.baseSha}:${file}`];
  if (options.gitShow) return options.gitShow("/usr/bin/git", args);
  const { stdout } = await execFileAsync("/usr/bin/git", args, {
    encoding: "buffer",
    maxBuffer: 20 * 1024 * 1024,
  });
  return stdout;
}
function repeatedLiteral(
  python: ReturnType<typeof pythonSource>,
  uses: CanonicalIssue["uses"],
): string {
  if (!uses.length) throw new Error("S1192 issue has no source uses");
  const [first, ...rest] = uses;
  const value = (use: CanonicalIssue["uses"][number]) =>
    python.valueAt(use.line, use.start_offset, use);
  const literal = value(first!);
  if (rest.some((use) => value(use) !== literal))
    throw new Error("S1192 uses do not have the same literal value");
  return literal;
}
function sourceLines(source: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (const ending of source.matchAll(/\r\n?|\n/gu)) {
    const end = ending.index + ending[0].length;
    lines.push(source.slice(start, end));
    start = end;
  }
  if (start < source.length) lines.push(source.slice(start));
  return lines;
}

function buildTarget(
  issue: CanonicalIssue,
  file: string,
  bytes: Uint8Array,
): TaskIr["target"] {
  const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const lines = sourceLines(source);
  const python = pythonSource(source);
  const merge = issue.rule === "python:S1192";
  const line = issue.line ?? 1;
  const points = merge
    ? issue.uses.map((use) => ({ start: use.line, end: use.end_line }))
    : [{ start: line, end: line }];
  const radius = merge
    ? policy.windows.s1192Radius
    : policy.windows.otherRadius;
  const windows = windowsFor(lines.length, points, radius).map(
    ({ start, end }) => ({
      start,
      end,
      class: python.classAt(
        points.find((point) => point.start >= start && point.start <= end)
          ?.start ?? start,
      ),
      text: lines
        .slice(start - 1, end)
        .join("")
        .replace(/(?:\r\n|[\r\n])$/u, ""),
    }),
  );
  return {
    file,
    windows,
    file_sha256: sha256(bytes),
    literal: merge ? repeatedLiteral(python, issue.uses) : null,
  };
}
function deletedNet(issue: CanonicalIssue): number {
  return expectedDeletedNet(
    issue.rule,
    issue.text_range?.start_line,
    issue.text_range?.end_line,
  );
}

function toolVersions(versions?: TaskIrOptions["toolVersions"]) {
  return (
    versions ?? { tirion: "unknown", omega: "unknown", nightshift: "unknown" }
  );
}

function taskRule(issue: CanonicalIssue, options: TaskIrOptions) {
  if (Object.hasOwn(policy.allowlist, issue.rule))
    return policy.allowlist[issue.rule as keyof typeof policy.allowlist];
  if (options.allowIneligibleDiagnostic) {
    const eligibility = evaluateEligibility(issue, {
      projectKey: options.projectKey,
      earlierVerdicts: [],
    });
    if (!eligibility.eligible && eligibility.reason === "R18_RULE_NOT_ALLOWED")
      return { merge: false, name: "Not allowed by policy", tier: 2 };
  }
  throw new Error("Rule is not in the policy");
}

export async function buildTaskIr(options: TaskIrOptions): Promise<TaskIr> {
  if (
    !/^[a-f0-9]{40}$/u.test(options.baseSha) ||
    options.baseSha !== options.analysisSha
  )
    throw new Error("P4 base SHA must equal the Sonar analysis SHA");
  const { issue, file } = await readIssue(options);
  const key = issue.rule;
  const { merge, name, tier } = taskRule(issue, options);
  const target = buildTarget(issue, file, await readSource(options, file));
  const targetTest = policy.testFiles[file as keyof typeof policy.testFiles];
  return {
    schema: "hg.ir/1",
    task_id: makeTaskId(options.projectKey, options.issueKey),
    run_id: options.runId,
    issue: {
      ...issue,
      statement: statement(issue, target.literal),
      use_count: issue.uses.length,
    },
    rule: {
      key,
      name,
      tier,
      merge: merge ? "yes" : "no",
      shape: merge ? "constant_extraction" : null,
    },
    repo: {
      fork: options.fork,
      main_branch: policy.mainBranch,
      base_sha: options.baseSha,
      sonar_analysis_sha: options.analysisSha,
    },
    target,
    limits: {
      max_changed_lines: merge
        ? policy.limits.s1192ChangedLines
        : policy.limits.otherChangedLines,
      max_hunks: policy.taskIr.maxHunks,
      max_files: policy.taskIr.maxFiles,
      max_deleted_net: deletedNet(issue),
      allowed_paths: [file],
      frozen_paths: policy.frozenPaths,
    },
    checks: {
      pythons: options.pythonVersions ?? [...policy.checks.pythons],
      targeted_tests: targetTest ? [targetTest] : [],
      full_tests: policy.checks.fullTests,
    },
    budget: {
      max_model_requests: policy.budget.maxModelRequests,
      timeout_s: policy.budget.timeoutS,
      attempts: policy.budget.attempts,
    },
    fixer: {
      provider: policy.taskIr.fixerProvider,
      model: policy.taskIr.fixerModel,
    },
    versions: {
      prompt: policy.taskIr.promptVersion,
      policy_sha256: policySha256,
      ...toolVersions(options.toolVersions),
    },
  };
}
