import { policy, type AllowedRule } from "../config/policy.js";
import { isObject } from "../store/canonical-json.js";
import type { PatchFacts } from "../fixer/patch.js";
import type { Outcome, TestFacts } from "./checks.js";
import {
  sorted,
  W1,
  W2,
  W3,
  W4,
  W5,
  W6,
  W7,
  W8,
  W9,
  W10,
  W11,
  W12,
  W13,
  W14,
} from "./checks.js";
import type { AstReport } from "./source.js";
import type { Measured } from "./runner.js";

export interface VersionRun {
  base: Measured;
  head: Measured;
}
export type PythonMinor = "3.8" | "3.13";
export const minors: readonly PythonMinor[] = ["3.8", "3.13"];

export function summarizeTests(run: Measured) {
  const counts = {
    passed: 0,
    failed: 0,
    error: 0,
    skipped: 0,
    xfailed: 0,
  } satisfies Record<Outcome, number>;
  for (const result of Object.values(run.tests.results)) counts[result]++;
  return {
    collected: run.tests.collected.length,
    passed: counts.passed,
    failed: counts.failed,
    errors: counts.error,
    skipped: counts.skipped,
    xfailed: counts.xfailed,
    coverage_pct: run.coverage
      ? (run.coverage.percentage / 100).toFixed(2)
      : null,
    timed_out: run.tests.timedOut,
    run_failed: run.tests.runFailed,
  };
}

function failedRun(facts: TestFacts) {
  if (
    !strings(facts.collected) ||
    typeof facts.runFailed !== "boolean" ||
    typeof facts.timedOut !== "boolean"
  )
    throw new Error("Invalid test run facts");
  return (
    facts.runFailed ||
    facts.timedOut ||
    Object.values(facts.results).some(
      (outcome) => outcome === "failed" || outcome === "error",
    )
  );
}

function runtime(base: TestFacts, head: TestFacts) {
  const failures = [base, head].map(failedRun);
  const countDropped = W2(base, head);
  const missing = W1(base, head);
  const failing = W3(base, head);
  const skips = W4(base, head, [], []);
  const xfails = W5(base, head, [], []);
  const codes = [];
  if (failures.includes(true)) codes.push("R03_TESTS_FAILED");
  if (missing.length || countDropped || head.collectionReduced === true)
    codes.push("R04_TEST_COUNT_DROP");
  if (skips.length) codes.push("R05_NEW_SKIP");
  if (xfails.length) codes.push("R06_NEW_XFAIL");
  return { missing, failing, skips, xfails, codes };
}

function validateSource(facts: AstReport["base"], path: string) {
  if (
    !facts ||
    !isObject(facts.names) ||
    !Object.values(facts.names).every(Array.isArray) ||
    !isObject(facts.asserts) ||
    !Object.values(facts.asserts).every(strings) ||
    !strings(facts.skips) ||
    !strings(facts.xfails) ||
    !Number.isSafeInteger(facts.suppressions) ||
    facts.suppressions < 0
  )
    throw new Error(`Invalid source facts for ${path}`);
}

function checkSource(
  path: string,
  { base, head, shape }: AstReport,
  required: boolean,
) {
  validateSource(base, path);
  validateSource(head, path);
  const label = (values: string[]) => values.map((value) => `${path}:${value}`);
  const empty: TestFacts = {
    collected: [],
    results: {},
    runFailed: false,
    timedOut: false,
  };
  return {
    skips: label(W4(empty, empty, base.skips, head.skips)),
    xfails: label(W5(empty, empty, base.xfails, head.xfails)),
    assertions: label(W6(base.asserts, head.asserts)),
    // A proven undo also normalizes constant references in parameter defaults.
    names: label(
      W9(
        base.names,
        required && shape?.result === "pass"
          ? { ...head.names, ...base.names }
          : head.names,
      ),
    ),
    syntax: base.syntax_ok === true && head.syntax_ok === true,
    suppression: base.suppressions !== head.suppressions,
  };
}

type WitnessFacts = {
  versions: Record<PythonMinor, VersionRun>;
  oldestImport: boolean;
  patch: PatchFacts;
  target: string;
  rule: string;
  netLimit: number;
  sources: Record<string, AstReport>;
  diffs: Record<string, string>;
  ownCollectionReduced?: boolean;
  diagnosticRuns?: Partial<Record<PythonMinor, Measured>>;
  diagnoseUnknownRule?: boolean;
};

function checkCoverage(
  versions: WitnessFacts["versions"],
  diffs: WitnessFacts["diffs"],
) {
  const uncovered: string[] = [];
  let belowFloor = false;
  let missingCoverage = false;
  for (const minor of minors) {
    const { base, head } = versions[minor];
    if (!base.coverage || !head.coverage) {
      missingCoverage = true;
      continue;
    }
    const checked = W11(base.coverage, head.coverage, diffs);
    uncovered.push(...checked.uncovered);
    if (minor === "3.13") belowFloor = checked.belowFloor;
  }
  return {
    uncovered: sorted(uncovered),
    refused: missingCoverage || belowFloor || uncovered.length > 0,
  };
}

function sourceReasons(
  sourceChecks: ReturnType<typeof checkSource>[],
  patch: PatchFacts,
  netLimit: number,
) {
  const changed_asserts = sorted(
    sourceChecks.flatMap((check) => check.assertions),
  );
  const missing_names = sorted(sourceChecks.flatMap((check) => check.names));
  const new_skips = sorted(sourceChecks.flatMap((check) => check.skips));
  const new_xfails = sorted(sourceChecks.flatMap((check) => check.xfails));
  const reasons = [];
  if (new_skips.length) reasons.push("R05_NEW_SKIP");
  if (new_xfails.length) reasons.push("R06_NEW_XFAIL");
  if (changed_asserts.length) reasons.push("R07_ASSERT_WEAKENED");
  if (W8(patch, 0, Number(sourceChecks.some((check) => check.suppression))))
    reasons.push("R10_SUPPRESSION_ADDED");
  if (missing_names.length || W10(patch, netLimit))
    reasons.push("R11_CODE_DELETED");
  return { changed_asserts, missing_names, new_skips, new_xfails, reasons };
}

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

export function requiresValidator(rule: string, diagnoseUnknownRule = false) {
  if (!Object.hasOwn(policy.allowlist, rule)) {
    if (diagnoseUnknownRule) return false;
    throw new Error("Unknown Witness rule key");
  }
  return policy.allowlist[rule as AllowedRule].merge;
}

function checkPatchEvidence({ patch, sources, diffs, target }: WitnessFacts) {
  for (const path of patch.files) {
    if (!Object.hasOwn(diffs, path) || typeof diffs[path] !== "string")
      throw new Error(`Missing diff facts for ${path}`);
    if (path.endsWith(".py") && !Object.hasOwn(sources, path))
      throw new Error(`Missing source facts for ${path}`);
  }
  if (!Object.hasOwn(sources, target))
    throw new Error(`Missing source facts for ${target}`);
}

export function evaluate(input: WitnessFacts) {
  const {
    versions,
    oldestImport,
    patch,
    target,
    rule,
    netLimit,
    sources,
    diffs,
  } = input;
  const required = requiresValidator(rule, input.diagnoseUnknownRule);
  checkPatchEvidence(input);
  const checks = minors.map((minor) =>
    runtime(versions[minor].base.tests, versions[minor].head.tests),
  );
  const diagnosticChecks = minors.flatMap((minor) => {
    const own = input.diagnosticRuns?.[minor];
    return own ? [runtime(versions[minor].base.tests, own.tests)] : [];
  });
  const allChecks = [...checks, ...diagnosticChecks];
  const sourceChecks = Object.entries(sources).map(([path, report]) =>
    checkSource(path, report, required && path === target),
  );
  const source = sourceReasons(sourceChecks, patch, netLimit);
  const codes = [
    ...allChecks.flatMap((check) => check.codes),
    ...W7(patch, target),
    ...source.reasons,
  ];
  if (input.ownCollectionReduced === true) codes.push("R04_TEST_COUNT_DROP");
  const coverage = checkCoverage(versions, diffs);
  if (coverage.refused) codes.push("R17_COVERAGE_DROP");
  if (
    W12(
      oldestImport,
      checks[0]!.codes.length > 0 ||
        source.new_skips.length > 0 ||
        source.new_xfails.length > 0,
    )
  )
    codes.push("R14_PY_FLOOR_FAILED");
  const { shape, completeness } = sources[target]!;
  if (
    W13(
      shape,
      sourceChecks.every((check) => check.syntax),
      required,
    )
  )
    codes.push("R13_SHAPE_MISMATCH");
  const incomplete = W14(completeness, required);
  if (incomplete) codes.push("R19_INCOMPLETE_FIX");
  return {
    pythons: Object.fromEntries(
      minors.map((minor) => [
        minor,
        {
          base: summarizeTests(versions[minor].base),
          head: summarizeTests(versions[minor].head),
        },
      ]),
    ),
    missing_tests: sorted(allChecks.flatMap((check) => check.missing)),
    newly_failing: sorted(allChecks.flatMap((check) => check.failing)),
    flaky: minors.flatMap((python) =>
      sorted(versions[python].head.flaky).map((test_id) => ({
        python,
        test_id,
        flaky: true as const,
      })),
    ),
    new_skips: sorted([
      ...source.new_skips,
      ...allChecks.flatMap((check) => check.skips),
    ]),
    new_xfails: sorted([
      ...source.new_xfails,
      ...allChecks.flatMap((check) => check.xfails),
    ]),
    changed_asserts: source.changed_asserts,
    files_changed: sorted(patch.files),
    missing_names: source.missing_names,
    uncovered_lines: coverage.uncovered,
    shape: W13(shape, true, required) ? { ...shape, result: "fail" } : shape,
    completeness: incomplete
      ? { ...completeness, result: "fail" }
      : completeness,
    reasons: sorted(codes),
  };
}
