import { describe, expect, it } from "vitest";
import {
  parseCollection,
  parseJUnit,
  junitEvidence,
} from "../src/witness/junit.js";
import { parseCoverage } from "../src/witness/coverage.js";

const header = '<?xml version="1.0" encoding="utf-8"?>';
const xml = `${header}<testsuites><testsuite hostname="private-host"><testcase classname="tests.test_a" name="test_a[param&amp;1]"/><testcase classname="tests.test_a" name="test_b"><skipped type="pytest.xfail"/></testcase><testcase classname="tests.test_a" name="test_c"><failure message="no">&lt;private&gt;</failure></testcase><testcase classname="tests.test_a" name="test_d"><error/></testcase><testcase classname="tests.test_a" name="test_e"><skipped/></testcase></testsuite></testsuites>`;
const report = {
  meta: { format: 3, branch_coverage: true },
  totals: { percent_covered: 99.933 },
  files: {
    "arrow/a.py": {
      executed_lines: [1],
      missing_lines: [2],
      executed_branches: [[1, 2]],
      missing_branches: [[1, -1]],
    },
  },
};

describe("pytest reports", () => {
  it("parses distinct collected IDs and rejects duplicates or a wrong total", () => {
    const id = "tests/test_a.py::test_a[param&1]";
    expect(parseCollection(`${id}\n\n1 test collected in 0.01s\n`).ids).toEqual(
      [id],
    );
    expect(parseCollection("\nno tests collected in 0.01s\n").ids).toEqual([]);
    expect(() =>
      parseCollection(`${id}\n${id}\n2 tests collected in 1s\n`),
    ).toThrow();
    expect(() => parseCollection(`${id}\n2 tests collected in 1s\n`)).toThrow();
  });
  it.each([
    "1904 tests collected in 0.42s",
    "1902/1904 tests collected (2 deselected) in 0.42s",
  ])("keeps listed IDs only for changed code: %s", (summary) => {
    const ids = Array.from(
      { length: 1902 },
      (_, i) => `tests/test_a.py::test_${i}`,
    ).sort();
    const text = `${ids.join("\n")}\n\n${summary}\n`;
    expect(() => parseCollection(text, "base")).toThrow(/Inconsistent/u);
    for (const kind of ["head", "head-own-tests"] as const) {
      expect(parseCollection(text, kind)).toEqual({ ids, reduced: true });
    }
  });
  it.each(["base", "head", "head-own-tests"] as const)(
    "validates collection boundaries for %s",
    (kind) => {
      const id = "tests/test_a.py::test_a";
      const parse = (text: string) => parseCollection(text, kind);
      expect(() => parse(`${id}\n${id}\n3 tests collected in 1s\n`)).toThrow(
        /Inconsistent/u,
      );
      expect(() => parse(`${id}\nno tests collected in 1s\n`)).toThrow(
        /Inconsistent/u,
      );
      expect(() => parse(`${id}\nunreadable summary\n`)).toThrow(/Missing/u);
      expect(parse(`${id}\n1 test collected in 1s\n`)).toEqual({
        ids: [id],
        reduced: false,
      });
    },
  );
  it("extracts all JUnit outcomes and strips hostnames and free-form logs", () => {
    const cases = parseJUnit(xml);
    expect(cases.map((item) => item.outcome)).toEqual([
      "passed",
      "xfailed",
      "failed",
      "error",
      "skipped",
    ]);
    expect(cases[0]?.name).toBe("test_a[param&1]");
    const safe = junitEvidence(cases);
    expect(safe).not.toContain("private");
    expect(parseJUnit(safe)).toEqual(cases);
    expect(
      parseJUnit(
        "<testsuite><testcase classname='x' name='&#x1f600;&#65;&apos;&gt;&quot;'/></testsuite>",
      )[0]?.name,
    ).toBe("😀A'>\"");
    expect(() =>
      parseJUnit(
        '<testsuite><testcase classname="x" name="&unsupported;"/></testsuite>',
      ),
    ).toThrow();
    expect(() =>
      parseJUnit(
        '<testsuite><testcase classname="x" classname="y" name="z"/></testsuite>',
      ),
    ).toThrow();
    expect(() => parseJUnit("<testsuite>text</testsuite>out")).toThrow();
    expect(() =>
      parseJUnit(
        '<testsuite><testcase classname="x" name="y"><skipped/><failure/></testcase></testsuite>',
      ),
    ).toThrow();
  });
  it("handles tag-scanner quote boundaries and hostile long input", () => {
    expect(parseJUnit(`<testsuite note='a>b' other="x>y"/>`)).toEqual([]);
    expect(() =>
      parseJUnit(`<testsuite note='${"a".repeat(200_000)}<bad'/>`),
    ).toThrow();
    expect(() =>
      parseJUnit(`<testsuite note='${"a".repeat(200_000)}'/>`),
    ).not.toThrow();
  });
  it("rejects unsupported, malformed and duplicate JUnit reports", () => {
    expect(() => parseJUnit("<!DOCTYPE testsuite><testsuite/>")).toThrow();
    expect(() =>
      parseJUnit('<testsuite><testcase name="x"/></testsuite>'),
    ).toThrow();
    expect(() =>
      parseJUnit(
        '<testsuite><testcase classname="a" name="x"/><testcase classname="a" name="x"/></testsuite>',
      ),
    ).toThrow();
    expect(() => parseJUnit("<testsuites><testsuite></testsuites>")).toThrow();
  });
  it("reads coverage format 3, including negative branch exits", () => {
    expect(parseCoverage(report)).toEqual({
      percentage: 9993,
      percentageText: "99.933",
      files: {
        "arrow/a.py": {
          executed: [1],
          missing: [2],
          executedBranches: [[1, 2]],
          missingBranches: [[1, -1]],
        },
      },
    });
    expect(() =>
      parseCoverage({ ...report, totals: { percent_covered: 101 } }),
    ).toThrow();
    expect(() => parseCoverage({ ...report, meta: { format: 2 } })).toThrow();
    expect(() =>
      parseCoverage({
        ...report,
        files: { "../foo": report.files["arrow/a.py"] },
      }),
    ).toThrow();
    expect(() =>
      parseCoverage({
        ...report,
        files: {
          "arrow/a.py": {
            ...report.files["arrow/a.py"],
            missing_branches: [[1]],
          },
        },
      }),
    ).toThrow();
  });
});
