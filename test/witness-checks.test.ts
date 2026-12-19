import { describe, expect, it } from "vitest";
import { evaluate } from "../src/witness/evaluate.js";
import { unchangedLines } from "../src/witness/line-map.js";
import type { Measured } from "../src/witness/runner.js";
import {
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
  type TestFacts,
} from "../src/witness/checks.js";

const facts: TestFacts = {
  collected: ["a", "b"],
  results: { a: "passed", b: "passed" },
  runFailed: false,
  timedOut: false,
};
const lines = {
  percentage: 10_000,
  files: { "arrow/x.py": { executed: [1, 2], missing: [] } },
};
const prefix = "@@ -1,0 +2 @@\n+inserted\n";
const cleanSource = {
  syntax_ok: true,
  names: {},
  asserts: {},
  skips: [],
  xfails: [],
  suppressions: 0,
};
const cleanRun = { tests: facts, coverage: lines, junit: null, flaky: [] };
const cleanInput = {
  versions: {
    "3.8": { base: cleanRun, head: cleanRun },
    "3.13": { base: cleanRun, head: cleanRun },
  },
  oldestImport: true,
  patch: {
    files: ["arrow/x.py"],
    added: 1,
    deleted: 1,
    hunks: 1,
    suppression: false,
    unsupported: false,
  },
  rule: "python:S1192",
  target: "arrow/x.py",
  netLimit: 0,
  sources: {
    "arrow/x.py": {
      base: cleanSource,
      head: cleanSource,
      shape: { result: "pass" },
      completeness: { result: "pass" },
    },
  },
  diffs: { "arrow/x.py": "" },
} satisfies Parameters<typeof evaluate>[0] & { rule: string };

it.each([
  undefined,
  null,
  {},
  { result: "none" },
  { result: "unknown" },
  { result: "fail" },
])("independently refuses unproven shape and completeness (%j)", (fact) => {
  const report = cleanInput.sources["arrow/x.py"];
  const run = (shape: unknown, completeness: unknown) =>
    evaluate({
      ...cleanInput,
      sources: { "arrow/x.py": { ...report, shape, completeness } },
    } as Parameters<typeof evaluate>[0]);
  expect(run(fact, fact).reasons).toEqual([
    "R13_SHAPE_MISMATCH",
    "R19_INCOMPLETE_FIX",
  ]);
  expect(run(fact, report.completeness).reasons).toEqual([
    "R13_SHAPE_MISMATCH",
  ]);
  expect(run(report.shape, fact).reasons).toEqual(["R19_INCOMPLETE_FIX"]);
});

it("rejects short rule keys rather than assuming the rule is report-only", () => {
  expect(() =>
    evaluate({ ...cleanInput, rule: "S1192" } as typeof cleanInput),
  ).toThrow(/rule/u);
});

it("refuses reduced collection even when all baseline IDs and counts match", () => {
  const reduced = { ...cleanRun, tests: { ...facts, collectionReduced: true } };
  expect(
    evaluate({
      ...cleanInput,
      versions: {
        ...cleanInput.versions,
        "3.13": { base: cleanRun, head: reduced },
      },
    }).reasons,
  ).toEqual(["R04_TEST_COUNT_DROP"]);
  expect(
    evaluate({ ...cleanInput, diagnosticRuns: { "3.13": reduced } }).reasons,
  ).toEqual(["R04_TEST_COUNT_DROP"]);
});

it("refuses missing coverage even when the tests report success", () => {
  expect(
    evaluate({
      ...cleanInput,
      versions: {
        ...cleanInput.versions,
        "3.8": { base: cleanRun, head: { ...cleanRun, coverage: null } },
      },
    }).reasons,
  ).toEqual(["R17_COVERAGE_DROP"]);
});

it("reports all reasons in order and records a successful retry without clearing the original refusal", () => {
  const ordinary: Measured = {
    tests: facts,
    coverage: lines,
    junit: null,
    flaky: [],
  };
  const newest: Measured = {
    ...ordinary,
    flaky: ["a"],
    tests: {
      collected: ["a"],
      results: { a: "failed", b: "skipped" },
      timedOut: false,
      runFailed: true,
    },
  };
  const base = {
    syntax_ok: true,
    names: { f: ["signature"] },
    asserts: { f: ["assert x"] },
    skips: [],
    xfails: [],
    suppressions: 0,
  };
  const head = {
    ...base,
    names: {},
    asserts: {},
    xfails: ["xfail"],
    suppressions: 1,
  };
  const result = evaluate({
    versions: {
      "3.8": { base: ordinary, head: ordinary },
      "3.13": { base: ordinary, head: newest },
    },
    oldestImport: true,
    patch: {
      files: ["target.py", "tests/test_other.py"],
      added: 0,
      deleted: 1,
      hunks: 1,
      suppression: false,
      unsupported: false,
    },
    target: "target.py",
    rule: "python:S1192",
    netLimit: 0,
    sources: {
      "target.py": {
        base,
        head,
        shape: { result: "fail" },
        completeness: { result: "none" },
      },
      "tests/test_other.py": {
        base: cleanSource,
        head: cleanSource,
        shape: { result: "none" },
        completeness: { result: "none" },
      },
    },
    diffs: { "target.py": "", "tests/test_other.py": "" },
  });
  expect(result.reasons).toEqual([
    "R03_TESTS_FAILED",
    "R04_TEST_COUNT_DROP",
    "R05_NEW_SKIP",
    "R06_NEW_XFAIL",
    "R07_ASSERT_WEAKENED",
    "R08_UNRELATED_FILE",
    "R09_FROZEN_FILE",
    "R10_SUPPRESSION_ADDED",
    "R11_CODE_DELETED",
    "R13_SHAPE_MISMATCH",
    "R14_PY_FLOOR_FAILED",
    "R19_INCOMPLETE_FIX",
  ]);
  expect(result.flaky).toEqual([{ python: "3.13", test_id: "a", flaky: true }]);
});

describe("Witness gates in isolation", () => {
  it("W1 compares IDs, not counts", () => {
    expect(W1(facts, { ...facts, collected: ["b", "c"] })).toEqual(["a"]);
    expect(W1(facts, facts)).toEqual([]);
  });
  it("W2 counts only ordinary outcomes", () => {
    expect(
      W2(facts, { ...facts, results: { a: "passed", b: "skipped" } }),
    ).toBe(true);
    expect(W2(facts, { ...facts, results: { a: "failed", b: "error" } })).toBe(
      false,
    );
  });
  it("W3 compares test results", () => {
    expect(
      W3(facts, { ...facts, results: { a: "failed", b: "error" } }),
    ).toEqual(["a", "b"]);
    expect(W3(facts, facts)).toEqual([]);
  });
  it.each([
    [W4, "skipped"],
    [W5, "xfailed"],
  ] as const)("W4/W5 compares IDs and source markers", (gate, result) => {
    expect(
      gate(
        facts,
        { ...facts, results: { a: result, b: "passed" } },
        [],
        ["marker"],
      ),
    ).toEqual(["a", "marker"]);
    expect(gate(facts, facts, ["marker"], ["marker"])).toEqual([]);
  });
  it("W6 requires every assertion in the same function", () => {
    expect(
      W6({ f: ["assert x", "assert x"] }, { f: ["assert x"], g: ["assert x"] }),
    ).toEqual(["f"]);
    expect(W6({ f: ["assert x"] }, { f: ["assert x", "assert y"] })).toEqual(
      [],
    );
  });
  it("W7 distinguishes unrelated and frozen files", () => {
    const patch = { files: ["tests/x.py"], unsupported: false };
    expect(W7(patch, "arrow/x.py")).toEqual([
      "R08_UNRELATED_FILE",
      "R09_FROZEN_FILE",
    ]);
    expect(W7({ ...patch, files: ["arrow/x.py"] }, "arrow/x.py")).toEqual([]);
    expect(
      W7({ ...patch, files: ["arrow/x.py"], unsupported: true }, "arrow/x.py"),
    ).toEqual(["R08_UNRELATED_FILE"]);
    expect(W7(patch, "tests/x.py")).toEqual(["R09_FROZEN_FILE"]);
  });
  it("W8 catches added markers or changed count", () => {
    expect(W8({ suppression: true }, 0, 0)).toBe(true);
    expect(W8({ suppression: false }, 1, 0)).toBe(true);
    expect(W8({ suppression: false }, 1, 1)).toBe(false);
  });
  it("W9 retains names and signatures", () => {
    expect(W9({ f: [["a"]], gone: [null] }, { f: [["b"]] })).toEqual([
      "f",
      "gone",
    ]);
    expect(W9({ f: [["a"]] }, { f: [["a"]], g: [null] })).toEqual([]);
  });
  it("W10 tests net deletion", () => {
    expect(W10({ added: 5, deleted: 7 }, 1)).toBe(true);
    expect(W10({ added: 5, deleted: 6 }, 1)).toBe(false);
  });
  it("W11 maps unchanged content across hunks", () => {
    const head = {
      percentage: 9900,
      files: { "arrow/x.py": { executed: [1, 2], missing: [3] } },
    };
    expect(unchangedLines([4, 3, 2, 1], "@@ -2,2 +1,0 @@\n-b\n-c\n")).toEqual([
      1, 2,
    ]);
    expect(() => unchangedLines([1], "@@ malformed\n")).toThrow(/hunk/u);
    expect(W11(lines, head, { "arrow/x.py": prefix })).toEqual({
      belowFloor: false,
      uncovered: ["arrow/x.py:3"],
    });
    expect(
      W11(
        lines,
        {
          ...head,
          files: { "arrow/x.py": { executed: [1, 3], missing: [2] } },
        },
        { "arrow/x.py": prefix },
      ),
    ).toEqual({ belowFloor: false, uncovered: [] });
    expect(
      W11({ ...lines, percentage: 9800 }, { ...lines, percentage: 9799 }, {})
        .belowFloor,
    ).toBe(true);
    expect(
      W11(
        { ...lines, percentageText: "98.999" },
        { ...lines, percentageText: "98.998" },
        {},
      ).belowFloor,
    ).toBe(true);
  });
  it.each([undefined, null, "unknown"])(
    "rejects an invalid outcome (%s)",
    (outcome) => {
      expect(() =>
        W2(facts, {
          ...facts,
          results: { ...facts.results, b: outcome },
        } as TestFacts),
      ).toThrow(/outcome/u);
    },
  );
  it.each([undefined, null, "unknown"])(
    "rejects invalid coverage percentages (%s)",
    (percentage) => {
      expect(() =>
        W11(lines, { ...lines, percentage } as typeof lines, {}),
      ).toThrow(/percentage/u);
      expect(() =>
        W11(
          lines,
          { ...lines, percentageText: percentage ?? "" } as typeof lines,
          {},
        ),
      ).toThrow(/percentage/u);
    },
  );
  it("W12 requires import and the old-version checks", () => {
    expect(W12(false, false)).toBe(true);
    expect(W12(true, true)).toBe(true);
    expect(W12(true, false)).toBe(false);
  });
  it("W13 refuses shape mismatches but accepts report-only validators", () => {
    expect(W13({ result: "fail" }, true, false)).toBe(true);
    expect(W13({ result: "none" }, false, false)).toBe(true);
    expect(W13({ result: "none" }, true, false)).toBe(false);
    expect(W13({ result: "pass" }, true, true)).toBe(false);
  });
  it("W14 requires completeness independently of shape", () => {
    expect(W14({ result: "fail" }, true)).toBe(true);
    expect(W14({ result: "pass" }, true)).toBe(false);
    expect(W14({ result: "none" }, false)).toBe(false);
  });
});
