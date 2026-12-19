import { isCommitSha } from "../store/evidence-types.js";
import { isCloudPrId } from "../store/sonar-pr-identity.js";
import {
  canonicalJson,
  isDigest,
  isObject,
  type JsonValue,
} from "../store/canonical-json.js";
import { runIdPattern, taskIdPattern } from "../store/keys.js";

export type Check<T = unknown> = (value: unknown) => value is T;
type Result<S> = S extends Check<infer T> ? T : never;
export const text = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0;
export const count = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
export const positive = (v: unknown): v is number => count(v) && v > 0;
export const bool = (v: unknown): v is boolean => typeof v === "boolean";
export const timestamp = (v: unknown): v is string =>
  text(v) &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:?\d\d)$/u.test(
    v,
  ) &&
  Number.isFinite(Date.parse(v));
export const decimal = (v: unknown): v is string =>
  text(v) && /^\d{1,4}(?:\.\d{1,12})?$/u.test(v);
export const path = (v: unknown): v is string =>
  text(v) &&
  /^[\w./-]+$/u.test(v) &&
  v.split("/").every((p) => p !== "" && p !== "." && p !== "..");
export const forkName = (v: unknown): v is string =>
  text(v) &&
  /^[a-z\d][a-z\d-]{0,38}\/arrow$/u.test(v) &&
  !v.includes("arrow-py");
export const taskName = (v: unknown): v is string =>
  text(v) && taskIdPattern.test(v);
export const runName = (v: unknown): v is string =>
  text(v) && runIdPattern.test(v);
export const one =
  <T extends string | boolean | number | null>(...values: T[]): Check<T> =>
  (v): v is T =>
    values.some((option) => option === v);
export const either =
  <A, B>(a: Check<A>, b: Check<B>): Check<A | B> =>
  (v): v is A | B =>
    a(v) || b(v);
export const list =
  <T>(item: Check<T>): Check<T[]> =>
  (v): v is T[] =>
    Array.isArray(v) &&
    v.every(item) &&
    new Set(v.map((value) => canonicalJson(value as JsonValue))).size ===
      v.length;
export const record =
  <S extends Record<string, Check>>(
    fields: S,
  ): Check<{ [K in keyof S]: Result<S[K]> }> =>
  (v): v is { [K in keyof S]: Result<S[K]> } =>
    isObject(v) &&
    Object.keys(v).length === Object.keys(fields).length &&
    Object.entries(fields).every(
      ([key, check]) => Object.hasOwn(v, key) && check(v[key]),
    );

const location = { end_line: positive, start_offset: count, end_offset: count };
const use = record({ line: positive, ...location });
const rule = record({
  key: text,
  name: text,
  tier: positive,
  merge: one("yes", "no"),
  shape: either(one("constant_extraction"), one(null)),
});
const repo = record({
  fork: forkName,
  main_branch: one("master"),
  base_sha: isCommitSha,
  sonar_analysis_sha: isCommitSha,
});
const hex32: Check<string> = (v): v is string =>
  text(v) && /^[a-f\d]{32}$/u.test(v);
const issue = record({
  created_at: timestamp,
  cross_file: one(false),
  effort_min: count,
  file: path,
  issue_key: text,
  line: positive,
  line_hash: hex32,
  message: text,
  rule: text,
  severity: one("BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"),
  statement: text,
  status: one("OPEN", "CONFIRMED"),
  text_range: record({ start_line: positive, ...location }),
  type: one("CODE_SMELL"),
  use_count: count,
  uses: list(use),
});
export const irSchema = record({
  schema: one("hg.ir/1"),
  task_id: taskName,
  run_id: runName,
  repo,
  issue,
  rule,
  target: record({
    file: path,
    file_sha256: isDigest,
    literal: either(text, one(null)),
    windows: list(
      record({
        class: either(text, one(null)),
        start: positive,
        end: positive,
        text,
      }),
    ),
  }),
  limits: record({
    allowed_paths: list(path),
    frozen_paths: list(text),
    max_changed_lines: positive,
    max_deleted_net: count,
    max_files: positive,
    max_hunks: positive,
  }),
  checks: record({
    full_tests: one(true),
    pythons: list(text),
    targeted_tests: list(path),
  }),
  budget: record({
    attempts: positive,
    max_model_requests: positive,
    timeout_s: positive,
  }),
  fixer: record({ model: text, provider: one("chatgpt") }),
  versions: record({
    nightshift: text,
    omega: text,
    policy_sha256: isDigest,
    prompt: one("fix-v1"),
    tirion: text,
  }),
});
export const fixSchema = record({
  attempt: positive,
  cannotFix: one(false),
  finishedAt: timestamp,
  status: one("accepted"),
});
const revisions = {
  base_sha: isCommitSha,
  head_sha: isCommitSha,
  tree_sha: isCommitSha,
  diff_sha256: isDigest,
};
export const patchSchema = record({
  ...revisions,
  files: list(path),
  hunks: positive,
  kind: one("captured"),
  lines_added: count,
  lines_deleted: count,
});
const testFields = {
  errors: count,
  failed: count,
  passed: count,
  run_failed: bool,
  skipped: count,
  timed_out: bool,
  xfailed: count,
};
const tests = record({
  ...testFields,
  collected: positive,
  coverage_pct: decimal,
});
const version = record({ base: tests, head: tests });
const diagnosticTests = record({
  ...testFields,
  collected: count,
  coverage_pct: either(decimal, one(null)),
});
const diagnosticVersion = record({ base: tests, head: diagnosticTests });
const completeness = either(
  record({
    result: one("pass", "fail"),
    listed: count,
    replaced: count,
    missing: list(use),
  }),
  record({ result: one("fail", "none") }),
);
const witnessFields = {
  schema: one("hg.witness/1"),
  ...revisions,
  changed_asserts: list(text),
  completeness,
  files_changed: list(path),
  flaky: list(
    record({ flaky: one(true), test_id: text, python: one("3.8", "3.13") }),
  ),
  missing_names: list(text),
  missing_tests: list(text),
  new_skips: list(text),
  new_xfails: list(text),
  newly_failing: list(text),
  pythons: record({ "3.8": version, "3.13": version }),
  reasons: list(text),
  shape: either(
    record({
      result: one("pass", "fail"),
      validator: one("constant_extraction"),
    }),
    record({ result: one("none") }),
  ),
  uncovered_lines: list(text),
};
export const witnessSchema = record(witnessFields);
const diagnosticWitnessFields = {
  ...witnessFields,
  pythons: record({ "3.8": diagnosticVersion, "3.13": diagnosticVersion }),
};
export const diagnosticWitnessSchema = either(
  record(diagnosticWitnessFields),
  record({
    ...diagnosticWitnessFields,
    head_own_tests: record({ "3.8": diagnosticTests, "3.13": diagnosticTests }),
  }),
);
export const anchorSchema = record({ seq: positive, hash: isDigest });
export const prSchema = record({
  pr_number: positive,
  head_sha: isCommitSha,
  created_at: timestamp,
  anchor: anchorSchema,
  url: text,
});
export const gateStatus = one("OK", "ERROR", "NONE", "WARN");
export const conditionSchema = record({
  status: gateStatus,
  metricKey: text,
  comparator: one("LT", "GT"),
  periodIndex: positive,
  errorThreshold: decimal,
  actualValue: either(decimal, one("not_evaluated")),
});
export const sonarSchema = record({
  pr_number: positive,
  project: text,
  scope: one("pr"),
  pr_url: text,
  branch: text,
  target_branch: one("master"),
  analysis_id: text,
  pull_request_id: isCloudPrId,
  analysed_sha: isCommitSha,
  analysed_at: timestamp,
  gate_status: gateStatus,
  conditions: list(conditionSchema),
  new_issues: count,
  reasons: list(text),
});
export const envelopeSchema = record({
  schema: one("hg.step/1"),
  step: text,
  step_version: one(1),
  task_id: taskName,
  idem_key: isDigest,
  input_sha256: isDigest,
  started_at: timestamp,
  finished_at: timestamp,
  status: one("done"),
  output: isObject,
});
export type Ir = Result<typeof irSchema>;
export type Patch = Result<typeof patchSchema>;
export type Witness = Result<typeof witnessSchema>;
export type Fix = Result<typeof fixSchema>;
export type Pr = Result<typeof prSchema>;
export type Sonar = Result<typeof sonarSchema>;
export type Condition = Result<typeof conditionSchema>;

export function decode<T>(check: Check<T>, value: unknown): T {
  if (!check(value)) throw new Error("Invalid WP6 response or artifact");
  return value;
}
