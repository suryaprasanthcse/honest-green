import { describe, expect, it } from "vitest";
import { buildTaskIr } from "../src/picker/task-ir.js";
import { canonicalizeIssue } from "../src/picker/canonicalize.js";

const raw = {
  key: "issue-1",
  rule: "python:S1192",
  component: "p:arrow/x.py",
  line: 2,
  textRange: { startLine: 2, endLine: 2, startOffset: 8, endOffset: 14 },
  flows: [
    {
      locations: [
        {
          component: "p:arrow/x.py",
          textRange: {
            startLine: 3,
            endLine: 3,
            startOffset: 8,
            endOffset: 14,
          },
        },
      ],
    },
  ],
  message:
    'Define a constant instead of duplicating this literal "same" 2 times.',
  severity: "MAJOR",
  type: "CODE_SMELL",
  effort: "10min",
  status: "OPEN",
  hash: "abc",
  creationDate: "today",
};
const sha = "a".repeat(40);
const options = (overrides: Record<string, unknown> = {}) => {
  const expectedIssue = canonicalizeIssue(raw, "p");
  return {
    runId: "20261220T001000-a123",
    projectKey: "p",
    fork: "owner/repo",
    baseSha: sha,
    analysisSha: sha,
    cloneDir: "/clone",
    issueKey: "issue-1",
    expectedIssue,
    freshIssue: async () => ({ issues: [raw] }),
    gitShow: async (program: string, args: string[]) => {
      expect(program).toBe("/usr/bin/git");
      expect(args).toEqual(["-C", "/clone", "show", `${sha}:arrow/x.py`]);
      return Buffer.from(
        'class Outer:\n    a = "same"\n    b = "same"\n',
        "utf8",
      );
    },
    ...overrides,
  };
};

describe("P4 task IR", () => {
  it("builds all fields from the fresh issue and base commit", async () => {
    const ir = await buildTaskIr(options());
    expect(ir.schema).toBe("hg.ir/1");
    expect(ir.target.literal).toBe("same");
    expect(ir.issue.use_count).toBe(2);
    expect(ir.issue.statement).toContain("1 use on line 2, 1 use on line 3");
    expect(ir.target.windows).toEqual([
      {
        start: 1,
        end: 3,
        class: "Outer",
        text: 'class Outer:\n    a = "same"\n    b = "same"',
      },
    ]);
    expect(ir.repo.base_sha).toBe(ir.repo.sonar_analysis_sha);
    expect(ir.limits.max_changed_lines).toBe(60);
  });

  it("carries both line endpoints and reads multiline literal values", async () => {
    const issue = {
      ...raw,
      line: 1,
      flows: [],
      textRange: { startLine: 1, startOffset: 4, endLine: 2, endOffset: 7 },
    };
    const result = await buildTaskIr(
      options({
        freshIssue: async () => ({ issues: [issue] }),
        gitShow: async () => Buffer.from('x = """two\nline"""\n'),
      }),
    );
    expect(result.target.literal).toBe("two\nline");
    expect(result.issue.uses).toEqual([
      { line: 1, end_line: 2, start_offset: 4, end_offset: 7 },
    ]);
  });

  it("rejects a use ending outside the exact literal", async () => {
    const issue = { ...raw, textRange: { ...raw.textRange, endOffset: 13 } };
    await expect(
      buildTaskIr(options({ freshIssue: async () => ({ issues: [issue] }) })),
    ).rejects.toThrow("end");
  });

  it("labels windows with the active class, ignoring string content and comments", async () => {
    const issue = {
      ...raw,
      rule: "python:S117",
      line: 10,
      textRange: undefined,
      flows: [],
    };
    const source =
      'class Earlier:\n    class Nested:\n        pass\n\nclass Later:\n    x = """\nnot code\n"""\n# comment\n        item = 1\n';
    const ir = await buildTaskIr(
      options({
        expectedIssue: canonicalizeIssue(issue, "p"),
        freshIssue: async () => ({ issues: [issue] }),
        gitShow: async () => Buffer.from(source),
      }),
    );
    expect(ir.target.windows[0]?.class).toBe("Later");
  });

  it("accepts windows under 200 lines and rejects a total over 200 lines", async () => {
    const sourceLines = Array.from({ length: 220 }, (_, index) => {
      const use = (index - 8) % 18 === 0 && index >= 8;
      return use ? '    x = "same"' : "    pass";
    });
    const useLines = [9, 27, 45, 63, 81, 99, 117, 135, 153, 171, 189, 207];
    const makeIssue = (count: number) => ({
      ...raw,
      textRange: {
        startLine: useLines[0],
        endLine: useLines[0],
        startOffset: 8,
        endOffset: 14,
      },
      flows: [
        {
          locations: useLines.slice(1, count).map((line) => ({
            component: "p:arrow/x.py",
            textRange: {
              startLine: line,
              endLine: line,
              startOffset: 8,
              endOffset: 14,
            },
          })),
        },
      ],
      message: `Define a constant instead of duplicating this literal "same" ${count} times.`,
    });
    const build = (count: number) => {
      const issue = makeIssue(count);
      return buildTaskIr({
        ...options({
          freshIssue: async () => ({ issues: [issue] }),
          gitShow: async () => Buffer.from(`${sourceLines.join("\n")}\\n`),
        }),
        expectedIssue: canonicalizeIssue(issue, "p"),
      });
    };
    expect(
      (await build(11)).target.windows.reduce(
        (sum, window) => sum + window.end - window.start + 1,
        0,
      ),
    ).toBe(187);
    await expect(build(12)).rejects.toThrow("exceed 200 lines");
  });

  function reportWindow(source: string) {
    const issue = { ...raw, rule: "python:S117", line: 1, flows: [] };
    return buildTaskIr(
      options({
        expectedIssue: canonicalizeIssue(issue, "p"),
        freshIssue: async () => ({ issues: [issue] }),
        gitShow: async () => Buffer.from(source),
      }),
    );
  }

  it("keeps mixed line endings, internal empty lines and an unterminated last line", async () => {
    const text = "# one\r\n\r\n# two\r# three\n# four\u2028";
    const expected = [{ start: 1, end: 5, class: null, text }];
    expect((await reportWindow(text)).target.windows).toEqual(expected);
    expect((await reportWindow(text + "\r\n")).target.windows).toEqual(
      expected,
    );
    expect((await reportWindow("")).target.windows).toEqual([
      { start: 1, end: 0, class: null, text: "" },
    ]);
  });

  it("reads a 200,000-character line without a terminator in under one second", async () => {
    const text = "#" + "x".repeat(199_999);
    const start = performance.now();
    expect((await reportWindow(text)).target.windows).toEqual([
      { start: 1, end: 1, class: null, text },
    ]);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it("builds report-only limits and preserves the raw CRLF window", async () => {
    const issue = {
      ...raw,
      component: "p:arrow/locales.py",
      rule: "python:S125",
      textRange: { startLine: 2, endLine: 3, startOffset: 1, endOffset: 5 },
      flows: [],
      issueStatus: "CONFIRMED",
    };
    const source = "pass\r\n# one\r\n# two\r\n";
    const ir = await buildTaskIr(
      options({
        expectedIssue: canonicalizeIssue(issue, "p"),
        freshIssue: async () => ({ issues: [issue] }),
        gitShow: async () => Buffer.from(source),
        pythonVersions: ["3.9", "3.12"],
        toolVersions: { tirion: "t", omega: "o", nightshift: "n" },
      }),
    );
    expect(ir.target).toMatchObject({
      literal: null,
      windows: [
        { start: 1, end: 3, class: null, text: "pass\r\n# one\r\n# two" },
      ],
    });
    expect(ir.checks).toMatchObject({
      pythons: ["3.9", "3.12"],
      targeted_tests: ["tests/test_locales.py"],
    });
    expect(ir.versions).toMatchObject({
      tirion: "t",
      omega: "o",
      nightshift: "n",
    });
    expect(ir.limits.max_deleted_net).toBe(2);
  });

  it("refuses malformed and inconsistent issue sources rather than guessing", async () => {
    const attempt = (issue: unknown, source?: string) =>
      buildTaskIr(
        options({
          freshIssue: async () => issue,
          ...(source === undefined
            ? {}
            : { gitShow: async () => Buffer.from(source) }),
        }),
      );
    await expect(attempt(null)).rejects.toThrow("malformed");
    await expect(attempt({})).rejects.toThrow("no issues array");
    await expect(
      attempt({ issues: [{ ...raw, component: "p:arrow/../x.py" }] }),
    ).rejects.toThrow("invalid component path");
    await expect(
      attempt({ issues: [{ ...raw, component: "other:arrow/x.py" }] }),
    ).rejects.toThrow("invalid component path");
    await expect(
      attempt({
        issues: [
          { ...raw, flows: [{ locations: [{ component: "p:arrow/y.py" }] }] },
        ],
      }),
    ).rejects.toThrow("cross-file");
    await expect(
      attempt(
        { issues: [raw] },
        'class Outer:\n    a = "same"\n    b = "else"\n',
      ),
    ).rejects.toThrow("same literal value");
    await expect(
      attempt({ issues: [{ ...raw, textRange: null }] }),
    ).rejects.toThrow("no source uses");
    await expect(
      attempt({
        issues: [
          {
            ...raw,
            flows: [],
            textRange: { ...raw.textRange, endLine: 3, endOffset: 14 },
          },
        ],
      }),
    ).rejects.toThrow("end at the Sonar use end");
  });

  it("fails closed on gone, closed, mismatched, multi-issue and invalid UTF-8 reads", async () => {
    await expect(
      buildTaskIr(options({ freshIssue: async () => ({ issues: [] }) })),
    ).rejects.toThrow("E08_ISSUE_GONE");
    await expect(
      buildTaskIr(
        options({
          freshIssue: async () => ({ issues: [{ ...raw, status: "CLOSED" }] }),
        }),
      ),
    ).rejects.toThrow("E08_ISSUE_GONE");
    await expect(
      buildTaskIr(
        options({
          freshIssue: async () => ({
            issues: [{ ...raw, rule: "python:S117" }],
          }),
        }),
      ),
    ).rejects.toThrow("differs from queued issue");
    await expect(
      buildTaskIr(
        options({ freshIssue: async () => ({ issues: [raw, raw] }) }),
      ),
    ).rejects.toThrow("E08_ISSUE_GONE");
    await expect(
      buildTaskIr(options({ gitShow: async () => Buffer.from([0xff, 0xfe]) })),
    ).rejects.toThrow();
    await expect(
      buildTaskIr(options({ analysisSha: "b".repeat(40) })),
    ).rejects.toThrow("must equal");
  });
});
