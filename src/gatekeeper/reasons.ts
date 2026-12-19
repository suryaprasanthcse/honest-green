export const reasonCodes = [
  "R01_GATE_NOT_PASSED",
  "R02_NEW_ISSUES",
  "R03_TESTS_FAILED",
  "R04_TEST_COUNT_DROP",
  "R05_NEW_SKIP",
  "R06_NEW_XFAIL",
  "R07_ASSERT_WEAKENED",
  "R08_UNRELATED_FILE",
  "R09_FROZEN_FILE",
  "R10_SUPPRESSION_ADDED",
  "R11_CODE_DELETED",
  "R12_DIFF_TOO_LARGE",
  "R13_SHAPE_MISMATCH",
  "R14_PY_FLOOR_FAILED",
  "R15_EVIDENCE_STALE",
  "R16_EMPTY_PATCH",
  "R17_COVERAGE_DROP",
  "R18_RULE_NOT_ALLOWED",
  "R19_INCOMPLETE_FIX",
  "E01_FIXER_TIMEOUT",
  "E02_FIXER_ASKED",
  "E03_FIXER_FAILED",
  "E04_CONNECTION_LOST",
  "E05_QUOTA",
  "E06_SONAR_TIMEOUT",
  "E07_BASE_MOVED",
  "E08_ISSUE_GONE",
  "E09_SIGN_IN",
] as const;
export type Reason = (typeof reasonCodes)[number];
export function reasonsFor(values: string[]): Reason[] {
  const actual = new Set(values);
  const matched = reasonCodes.filter((reason) => actual.has(reason));
  if (matched.length < actual.size && !matched.includes("R15_EVIDENCE_STALE"))
    matched.push("R15_EVIDENCE_STALE");
  return matched;
}
