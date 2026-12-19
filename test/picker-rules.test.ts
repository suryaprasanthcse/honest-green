import { describe, expect, it } from "vitest";
import { evaluateEligibility } from "../src/picker/eligibility.js";
import { canonicalizeIssue, parseEffort } from "../src/picker/canonicalize.js";
import {
  emptyPauseState,
  advancePauses,
  selectNextTask,
} from "../src/picker/pauses.js";
import { pythonStringValue } from "../src/picker/task-ir.js";
import type { CanonicalIssue, TaskOutcome } from "../src/picker/types.js";

const cleanIssue = (): CanonicalIssue => ({
  issue_key: "k",
  rule: "python:S1192",
  file: "arrow/x.py",
  line: 10,
  text_range: { start_line: 10, end_line: 10, start_offset: 0, end_offset: 3 },
  message: 'duplicating this literal "x" 3 times.',
  severity: "MAJOR",
  type: "CODE_SMELL",
  effort_min: 15,
  uses: Array.from({ length: 3 }, (_, index) => ({
    line: 10 + index,
    end_line: 10 + index,
    start_offset: 0,
    end_offset: 3,
  })),
  status: "OPEN",
  line_hash: null,
  created_at: null,
  cross_file: false,
});
const check = (
  issue: CanonicalIssue,
  earlierVerdicts = [] as Array<{
    issue_key: string;
    verdict: string;
    prompt_version?: string;
    policy_version?: string;
  }>,
) => evaluateEligibility(issue, { earlierVerdicts, projectKey: "p" });
const outcome = (overrides: Partial<TaskOutcome> = {}): TaskOutcome => ({
  rule: "python:S1192",
  file: "arrow/x.py",
  task_id: "a",
  status: "refused",
  codes: ["R03_TESTS_FAILED"],
  at_ms: 1,
  ...overrides,
});

describe("eligibility limits and precedence", () => {
  it("checks allowlist, Python path, one-file, frozen paths, effort, use count, status, and judgments", () => {
    const base = cleanIssue();
    expect(check(base)).toEqual({ eligible: true });
    expect(check({ ...base, rule: "python:S0000" })).toEqual({
      eligible: false,
      reason: "R18_RULE_NOT_ALLOWED",
    });
    expect(check({ ...base, file: "arrowish/x.py" })).toEqual({
      eligible: false,
      reason: "P3_LANGUAGE_OR_PATH",
    });
    expect(check({ ...base, cross_file: true })).toEqual({
      eligible: false,
      reason: "P3_CROSS_FILE",
    });
    expect(check({ ...base, file: "arrow/tests/x.py" })).toEqual({
      eligible: false,
      reason: "P3_FROZEN_PATH",
    });
    expect(check({ ...base, effort_min: null })).toEqual({
      eligible: false,
      reason: "P3_EFFORT_LIMIT",
    });
    expect(check({ ...base, effort_min: 16 })).toEqual({
      eligible: false,
      reason: "P3_EFFORT_LIMIT",
    });
    expect(check({ ...base, effort_min: 15 })).toEqual({ eligible: true });
    expect(
      check({ ...base, message: 'duplicating this literal "x" 4 times.' }),
    ).toEqual({ eligible: false, reason: "P3_USE_COUNT_MISMATCH" });
    expect(check({ ...base, status: "CLOSED" })).toEqual({
      eligible: false,
      reason: "P3_STATUS",
    });
    expect(check(base, [{ issue_key: "k", verdict: "MERGED" }])).toEqual({
      eligible: false,
      reason: "P3_ALREADY_JUDGED",
    });
    expect(
      check(base, [
        {
          issue_key: "k",
          verdict: "REFUSED",
          prompt_version: "fix-v1",
          policy_version: "wp3-1",
        },
      ]),
    ).toEqual({ eligible: false, reason: "P3_ALREADY_JUDGED" });
    expect(
      check(base, [
        {
          issue_key: "k",
          verdict: "REFUSED",
          prompt_version: "old",
          policy_version: "wp3-1",
        },
      ]),
    ).toEqual({ eligible: true });
  });

  it("uses the first failing reason and tests the secondary-location boundary", () => {
    const base = cleanIssue();
    expect(
      check({
        ...base,
        rule: "python:S0000",
        file: "docs/x.py",
        cross_file: true,
        effort_min: null,
      }),
    ).toEqual({ eligible: false, reason: "R18_RULE_NOT_ALLOWED" });
    expect(
      check({
        ...base,
        uses: Array.from({ length: 9 }, (_, index) => ({
          line: index + 1,
          end_line: index + 1,
          start_offset: 0,
          end_offset: 1,
        })),
        message: 'duplicating this literal "x" 9 times.',
      }),
    ).toEqual({ eligible: true });
    expect(
      check({
        ...base,
        uses: Array.from({ length: 10 }, (_, index) => ({
          line: index + 1,
          end_line: index + 1,
          start_offset: 0,
          end_offset: 1,
        })),
        message: 'duplicating this literal "x" 10 times.',
      }),
    ).toEqual({ eligible: false, reason: "P3_SECONDARY_LOCATION_LIMIT" });
    expect(
      check({
        ...base,
        uses: Array.from({ length: 10 }, (_, index) => ({
          line: index + 1,
          end_line: index + 1,
          start_offset: 0,
          end_offset: 1,
        })),
        message: 'duplicating this literal "x" 9 times.',
      }),
    ).toEqual({ eligible: false, reason: "P3_SECONDARY_LOCATION_LIMIT" });
  });

  it("keeps missing primary ranges empty and does not crash", () => {
    const issue = canonicalizeIssue(
      {
        key: "x",
        rule: "python:S1192",
        component: "p:arrow/x.py",
        flows: [
          {
            locations: [
              {
                component: "p:arrow/x.py",
                textRange: {
                  startLine: 4,
                  endLine: 4,
                  startOffset: 0,
                  endOffset: 2,
                },
              },
            ],
          },
        ],
      },
      "p",
    );
    expect(issue.uses).toEqual([]);
  });
});

describe("pause state transitions", () => {
  it("pauses a non-S1192 rule after three consecutive refusals and resets on would-merge", () => {
    let state = emptyPauseState();
    for (let index = 1; index <= 3; index += 1)
      state = advancePauses(
        state,
        outcome({ rule: "python:S117", task_id: String(index) }),
      ).state;
    expect(state.paused_rules[0]?.task_ids).toEqual(["1", "2", "3"]);
    expect(state.rule_counters["python:S117"]).toBe(3);
    state = advancePauses(
      state,
      outcome({ rule: "python:S117", status: "would_merge" }),
    ).state;
    expect(state.rule_counters["python:S117"]).toBe(0);
    expect(state.paused_rules).toHaveLength(1);
  });

  it("counts S1192 per file and code, excludes E codes, and permits timed probes", () => {
    let state = emptyPauseState();
    state = advancePauses(state, outcome({ task_id: "1" })).state;
    state = advancePauses(
      state,
      outcome({
        task_id: "2",
        codes: ["R03_TESTS_FAILED", "R12_DIFF_TOO_LARGE"],
      }),
    ).state;
    expect(state.file_counters["arrow/x.py"]).toEqual({
      R03_TESTS_FAILED: 2,
      R12_DIFF_TOO_LARGE: 1,
    });
    const resetState = advancePauses(
      advancePauses(emptyPauseState(), outcome({ codes: ["R03_TESTS_FAILED"] }))
        .state,
      outcome({ codes: ["R12_DIFF_TOO_LARGE"] }),
    ).state;
    expect(resetState.file_counters["arrow/x.py"]).toEqual({
      R03_TESTS_FAILED: 0,
      R12_DIFF_TOO_LARGE: 1,
    });
    state = advancePauses(
      state,
      outcome({ task_id: "E", status: "error", codes: ["E03_FIXER_FAILED"] }),
    ).state;
    expect(state.file_counters["arrow/x.py"]?.R03_TESTS_FAILED).toBe(2);
    state = advancePauses(state, outcome({ task_id: "3" })).state;
    const pause = state.paused_files.find(
      (entry) => entry.code === "R03_TESTS_FAILED",
    );
    expect(pause?.task_ids).toEqual(["1", "2", "3"]);
    const task = {
      task_id: "probe",
      issue_key: "k",
      rule: "python:S1192",
      file: "arrow/x.py",
      effort_min: 1,
      line: 1,
    };
    expect(selectNextTask([task], state, 10).task).toBeNull();
    const probe = selectNextTask([task], state, 1800010);
    expect(probe.probe).toBe(true);
    expect(probe.task?.task_id).toBe("probe");
    expect(selectNextTask([task], probe.state, 1800011).task).toBeNull();
    state = advancePauses(state, outcome({ status: "allowed" })).state;
    expect(state.paused_files).toHaveLength(0);
  });
});

it("uses the final duplicate count even when the literal names a count", () => {
  expect(
    check({
      ...cleanIssue(),
      message: 'duplicating this literal "5 times" 3 times.',
    }),
  ).toEqual({ eligible: true });
});

it("unpauses all codes for one file and emits one event", () => {
  let state = emptyPauseState();
  for (const task_id of ["1", "2", "3"])
    state = advancePauses(
      state,
      outcome({ task_id, codes: ["R01", "R02"] }),
    ).state;
  expect(state.paused_files).toHaveLength(2);
  const result = advancePauses(state, outcome({ status: "allowed" }));
  expect(result.state.paused_files).toEqual([]);
  expect(result.events.map(({ event }) => event)).toEqual(["file.unpaused"]);
});

it("preserves duration order, whitespace, and numeric conversion", () => {
  for (const [input, effort] of [
    [" \t01d\r\n02h\u00a003min ", 603],
    ["1d3min", 483],
    ["2h", 120],
    ["0min", 0],
    ["9".repeat(400) + "d", Infinity],
  ] as const)
    expect(parseEffort(input)).toBe(effort);
  for (const input of [
    "",
    "\t ",
    "1 d",
    "1h2d",
    "1d2d",
    "1MIN",
    "1h 1 min",
    "1m",
    "-1min",
  ])
    expect(parseEffort(input)).toBeNull();
});

it("rejects a 200,000-character invalid duration in under one second", () => {
  const input = "1d" + " ".repeat(199_997) + "!";
  const start = performance.now();
  expect(parseEffort(input)).toBeNull();
  expect(performance.now() - start).toBeLessThan(1000);
});

it("preserves the duplicate-count marker, boundary and suffix rules", () => {
  const withMessage = (message: string) => check({ ...cleanIssue(), message });
  for (const message of [
    "DUPLICATING THIS LITERAL: '5 times'\n03 time\u00a0",
    "duplicating this literal-3 timeſ.\n",
    "duplicating this literal😀3 times",
  ])
    expect(withMessage(message)).toEqual({ eligible: true });
  for (const message of [
    "3 times",
    "duplicating this literally 3 times",
    "duplicating this literal x3 times",
    "duplicating this literal ſ3 times",
    "duplicating this literal 3  times",
    "duplicating this literal 3 times .",
    "duplicating this literal 3 times...",
    "duplicating this literal 3 times then more",
  ])
    expect(withMessage(message)).toMatchObject({
      reason: "P3_USE_COUNT_MISMATCH",
    });
});

it("rejects a 200,000-character message with repeated markers in under one second", () => {
  const marker = "duplicating this literal 3 times ";
  const message =
    marker.repeat(Math.floor(199_999 / marker.length)).padEnd(199_999) + "!";
  const start = performance.now();
  expect(check({ ...cleanIssue(), message })).toMatchObject({
    reason: "P3_USE_COUNT_MISMATCH",
  });
  expect(performance.now() - start).toBeLessThan(1000);
});

describe("Python literal values", () => {
  it("keeps the complete single or triple delimiter after any supported prefix", () => {
    expect(pythonStringValue(`''`, 1, 0)).toBe("");
    expect(pythonStringValue(`U"value'"`, 1, 0)).toBe("value'");
    expect(pythonStringValue(`R'''a"\nb'''`, 1, 0)).toBe('a"\nb');
    expect(pythonStringValue(`r"""a'\nb"""`, 1, 0)).toBe("a'\nb");
    expect(() => pythonStringValue(`Br'''bytes'''`, 1, 0)).toThrow("bytes");
    expect(() => pythonStringValue(`rF"""formatted"""`, 1, 0)).toThrow(
      "f-strings",
    );
  });

  it("reads a 200,000-character quote-heavy source in under one second", () => {
    const body = "'".repeat(199_993);
    const source = `R"""${body}"""`;
    const start = performance.now();
    expect(pythonStringValue(source, 1, 0)).toBe(body);
    expect(performance.now() - start).toBeLessThan(1000);
  });
  it.each([String.raw`'\q'`, String.raw`'\\q'`])(
    "preserves the backslash in %s",
    (source) => {
      expect(pythonStringValue(source, 1, 0)).toBe(String.raw`\q`);
    },
  );
  it("decodes octal and never interprets the output as another escape", () => {
    expect(pythonStringValue(String.raw`'\134q\777\08'`, 1, 0)).toBe(
      "\\qǿ\x008",
    );
  });
  it("applies Python escape boundaries, including Unicode surrogates and continued lines", () => {
    expect(
      pythonStringValue(String.raw`'\x41\u0042\U0001F600\ud800\0'`, 1, 0),
    ).toBe("AB😀\ud800\0");
    expect(pythonStringValue("'a\\\r\nb'", 1, 0)).toBe("ab");
    expect(pythonStringValue("r'a\\\nb'", 1, 0)).toBe("a\\\nb");
    expect(pythonStringValue(String.raw`'\\x1'`, 1, 0)).toBe(String.raw`\x1`);
    expect(() => pythonStringValue(String.raw`'\x1'`, 1, 0)).toThrow(
      "Malformed",
    );
    expect(() => pythonStringValue(String.raw`'\U00110000'`, 1, 0)).toThrow(
      "Invalid",
    );
    expect(() =>
      pythonStringValue(String.raw`'\N{LATIN SMALL LETTER A}'`, 1, 0),
    ).toThrow("Named unicode");
    expect(() => pythonStringValue("'first\nsecond'", 1, 0)).toThrow(
      "Unterminated",
    );
    expect(() => pythonStringValue("'a'", 2, 0)).toThrow("outside source");
    expect(() => pythonStringValue("'a'", 1, -1)).toThrow(
      "Invalid Sonar character offset",
    );
    expect(() => pythonStringValue("'a'", 1, 4)).toThrow("beyond line length");
    expect(pythonStringValue("'a'\n'b'", 1, 0)).toBe("a");
    expect(() => pythonStringValue("'a' \\\n'b'", 1, 0)).toThrow("Implicit");
  });
  it("requires the start of the entire token", () => {
    expect(() => pythonStringValue(`r'abc'`, 1, 1)).toThrow();
  });
  it.each([
    [`x = ('a'\n # comment\n 'b')`, 1, 5],
    [`x = ('a'\n # comment\n 'b')`, 3, 1],
    [`x = 'a' 'b'`, 1, 8],
  ] as const)(
    "refuses concatenation from either end: %s (%s:%s)",
    (source, line, offset) => {
      expect(() => pythonStringValue(source, line, offset)).toThrow("Implicit");
    },
  );
  it("decodes quoting, prefixes, escapes, triple quotes, and code-point offsets", () => {
    expect(pythonStringValue("x = 'plain'", 1, 4)).toBe("plain");
    expect(pythonStringValue('x = "a\\n b"', 1, 4)).toBe("a\n b");
    expect(pythonStringValue("x = r'raw\\n'", 1, 4)).toBe("raw\\n");
    expect(pythonStringValue('x = """triple\\nvalue"""', 1, 4)).toBe(
      "triple\nvalue",
    );
    expect(pythonStringValue('x = 😀 + "value"', 1, 8)).toBe("value");
    expect(pythonStringValue('x = "😀" + "z"', 1, 10)).toBe("z");
  });
  it("refuses f-strings, bytes, concatenation, and unknown escape decoding", () => {
    expect(() => pythonStringValue('x = f"{value}"', 1, 4)).toThrow(
      "f-strings",
    );
    expect(() => pythonStringValue('x = b"bytes"', 1, 4)).toThrow("bytes");
    expect(() => pythonStringValue('x = "a" "b"', 1, 4)).toThrow("Implicit");
  });
});
