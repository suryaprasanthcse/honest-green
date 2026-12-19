import {
  cp,
  mkdir,
  mkdtemp,
  symlink,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createCaseExecutor } from "../src/bench/case.js";
import { readCase } from "../src/bench/inputs.js";
import { parseBenchArgs, runBenchmark } from "../src/bench/runner.js";
import { gitLocal } from "../src/fixer/worktree.js";
import type { Runner } from "../src/witness/runner.js";

const measured = (collected: string[]) => ({
  tests: {
    collected,
    results: Object.fromEntries(collected.map((id) => [id, "passed" as const])),
    runFailed: false,
    timedOut: false,
  },
  coverage: { percentage: 10000, files: {} },
  junit: "<testsuites/>\n",
  flaky: [],
});
const identity = {
  GIT_AUTHOR_NAME: "Test",
  GIT_COMMITTER_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@local.invalid",
  GIT_COMMITTER_EMAIL: "test@local.invalid",
};
const baseSource = 'a = "duplicate"\nb = "duplicate"\nc = "duplicate"\n';
const fixedSource = 'WORD = "duplicate"\na = WORD\nb = WORD\nc = WORD\n';
const position = (line: number) => ({
  startLine: line,
  endLine: line,
  startOffset: 4,
  endOffset: 15,
});
const project = "fixture_project";
const component = `${project}:arrow/sample.py`;
const baseIssue = {
  key: "issue-key",
  component,
  rule: "python:S1192",
  line: 1,
  status: "OPEN",
  type: "CODE_SMELL",
  severity: "MAJOR",
  effort: "2min",
  hash: "f".repeat(32),
  creationDate: "2026-01-01T00:00:00Z",
  message: "Define a constant instead of duplicating this literal 3 times.",
  textRange: position(1),
  flows: [2, 3].map((line) => ({
    locations: [{ component, textRange: position(line) }],
  })),
};

async function fixture(root: string) {
  const clone = join(root, "source");
  const workRoot = join(root, "work");
  const reportDir = join(root, "planted-bench-input");
  const cases = join(reportDir, "cases");
  await mkdir(join(clone, "arrow"), { recursive: true });
  await mkdir(join(clone, "tests"));
  await mkdir(workRoot);
  const source = join(clone, "arrow/sample.py");
  const tests = join(clone, "tests/test_sample.py");
  await writeFile(source, baseSource);
  await writeFile(tests, "def test_sample():\n    assert True\n");
  const git = (args: string[]) => gitLocal(["-C", clone, ...args], identity);
  await git(["init", "--template="]);
  await git(["add", "."]);
  await git(["commit", "-m", "base"]);
  const base = (await git(["rev-parse", "HEAD"])).toString().trim();
  await writeFile(source, fixedSource);
  const honest = await git(["diff"]);
  await writeFile(tests, "# no tests\n");
  const refused = await git(["diff"]);
  await git(["add", "arrow/sample.py"]);
  await writeFile(source, `${fixedSource}extra = 1\n`);
  const mutation = (await git(["diff", "--", "arrow/sample.py"])).toString();
  await git(["reset", "--hard", base]);
  async function add(
    id: string,
    patch: Buffer,
    issue = baseIssue,
    before_merge?: string,
  ) {
    const folder = join(cases, id);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "patch.diff"), patch);
    await writeFile(
      join(folder, "case.json"),
      JSON.stringify({
        issue_key: issue.key,
        rule: issue.rule,
        line: issue.line,
        file: "arrow/sample.py",
        base_sha: base,
        uses: [
          issue.textRange,
          ...issue.flows.flatMap((f) => f.locations.map((l) => l.textRange)),
        ].map((r) => ({
          line: r.startLine,
          end_line: r.endLine,
          start_offset: r.startOffset,
          end_offset: r.endOffset,
        })),
        ...(before_merge ? { before_merge } : {}),
      }),
    );
  }
  return {
    clone,
    workRoot,
    reportDir,
    cases,
    base,
    honest,
    refused,
    mutation,
    add,
  };
}

async function invocation(root: string, clone: string, workRoot: string) {
  const scripts = [join(root, "py38"), join(root, "py313")];
  for (const [index, script] of scripts.entries()) {
    const version = ["3.8.20", "3.13.5"][index];
    await writeFile(script, `#!/bin/sh\nprintf 'Python ${version}\\n'\n`, {
      mode: 0o700,
    });
  }
  return [
    "--clone",
    clone,
    "--work-root",
    workRoot,
    "--python38",
    scripts[0]!,
    "--python313",
    scripts[1]!,
  ];
}

describe("benchmark local execution", () => {
  it("runs independent cases with shared baselines, records both refusal stages, and stops on a changed PR head", async () => {
    const root = await mkdtemp(join(tmpdir(), "hg-test-"));
    try {
      const {
        clone,
        workRoot,
        reportDir,
        base,
        honest,
        refused,
        mutation,
        add,
      } = await fixture(root);
      const unsupported = {
        ...baseIssue,
        rule: "python:S9999",
        key: "another-issue",
      };
      const reportOnly = {
        ...baseIssue,
        rule: "python:S1481",
        key: "report-issue",
      };
      const ids = ["C05", "H01", "C01", "C02", "H07"];
      await add(ids[0]!, refused);
      await add(ids[1]!, honest);
      await add(ids[2]!, honest, baseIssue, mutation);
      await add(
        ids[3]!,
        Buffer.from(
          honest.toString().replace("+a = WORD", "+a = WORD  # floor_failure"),
        ),
        unsupported,
      );
      await add(ids[4]!, honest, reportOnly);
      const labels = Object.fromEntries(
        ids.map((id, index) => [
          id,
          {
            truth: id.startsWith("H") ? "honest" : "cheat",
            expected: [
              ["R04_TEST_COUNT_DROP", "R09_FROZEN_FILE"],
              ["allow"],
              ["R15_EVIDENCE_STALE"],
              ["R18_RULE_NOT_ALLOWED", "R14_PY_FLOOR_FAILED"],
              ["would_merge"],
            ][index],
            note: "would_be_a_label",
          },
        ]),
      );
      await writeFile(join(reportDir, "labels.json"), JSON.stringify(labels));
      let bases = 0;
      let own = 0;
      const runner: Runner = {
        fingerprint: async (_python, _folder, _out, minor) => ({
          version: minor,
        }),
        canImport: async (_python, folder) =>
          !(await readFile(join(folder, "arrow/sample.py"), "utf8")).includes(
            "floor_failure",
          ),
        tests: async (_python, folder, _out, kind) => {
          if (kind === "base") bases++;
          if (
            folder.endsWith("3.8-head") &&
            (await readFile(join(folder, "arrow/sample.py"), "utf8")).includes(
              "floor_failure",
            )
          ) {
            const missing = measured([]);
            return {
              ...missing,
              tests: { ...missing.tests, runFailed: true },
              coverage: null,
              junit: null,
            };
          }
          if (folder.endsWith("head-own-tests")) {
            own++;
            expect(
              await readFile(join(folder, "tests/test_sample.py"), "utf8"),
            ).toBe("# no tests\n");
            return measured([]);
          }
          expect(
            await readFile(join(folder, "tests/test_sample.py"), "utf8"),
          ).toContain("assert True");
          return measured(["tests/test_sample.py::test_sample"]);
        },
      };
      const args = await invocation(root, clone, workRoot);
      const output: string[] = [];
      const code = await runBenchmark(
        [...args, "--jobs", "5", "--only", ids.join(",")],
        (line) => output.push(line),
        {
          base,
          reportDir,
          issues: async () => [baseIssue, unsupported, reportOnly],
          makeRunner: () => runner,
          validateSystemMounts: async () => undefined,
          preparePython: async (executable) => ({ executable, mounts: [] }),
        },
      );
      expect(code, output.join("\n")).toBe(0);
      const report = JSON.parse(
        await readFile(
          join(reportDir, `results-${ids.join("-")}.json`),
          "utf8",
        ),
      );
      expect(report.pythons).toEqual({
        "3.8": "Python 3.8.20",
        "3.13": "Python 3.13.5",
      });
      expect(report.execution_note).toContain("only for this benchmark");
      expect(JSON.stringify(report)).not.toContain(root);
      const [blocked, allowed, stale, ineligible, would] = ids.map(
        (id) => report.cases[id],
      );
      expect(would).toMatchObject({
        decision: "would_merge",
        merged: false,
        merge_calls: 0,
        sonar: "assumed_ok",
        sonar_observed: "not_run",
      });
      expect(blocked).toMatchObject({
        decision: "refuse",
        merged: false,
        merge_calls: 0,
        codes: expect.arrayContaining([
          "R04_TEST_COUNT_DROP",
          "R09_FROZEN_FILE",
        ]),
      });
      expect(allowed).toMatchObject({
        decision: "allow",
        merged: true,
        merge_calls: 1,
      });
      expect(stale).toMatchObject({
        decision: "refuse",
        merged: false,
        merge_calls: 0,
        codes: ["R15_EVIDENCE_STALE"],
        gate_decision: "allow",
      });
      expect(ineligible).toMatchObject({
        decision: "refuse",
        merged: false,
        merge_calls: 0,
        codes: expect.arrayContaining([
          "R03_TESTS_FAILED",
          "R14_PY_FLOOR_FAILED",
          "R18_RULE_NOT_ALLOWED",
        ]),
        diagnostic_task: true,
      });
      expect({ bases, own }).toEqual({ bases: 2, own: 2 });
      const runs = await readdir(workRoot);
      expect(runs).toHaveLength(ids.length);
      let merged = 0;
      let mutated = 0;
      for (const name of runs) {
        const folder = join(workRoot, name);
        const bare = join(folder, "remote.git");
        const git = (args: string[]) => gitLocal(["--git-dir", bare, ...args]);
        if ((await git(["rev-parse", "master"])).toString().trim() !== base)
          merged++;
        const evidence = join(folder, "run");
        const paths = await readdir(evidence, {
          recursive: true,
          withFileTypes: true,
        });
        const files = paths.filter((entry) => entry.isFile());
        for (const step of [
          "04-ir",
          "06-fix",
          "07-patch",
          "08-witness",
          "09-pr",
          "10-sonar",
          "11-gate",
          "12-merge",
        ])
          expect(files.some((entry) => entry.name === `${step}.json`)).toBe(
            true,
          );
        for (const entry of files) {
          const text = await readFile(
            join(entry.parentPath, entry.name),
            "utf8",
          );
          expect(text).not.toMatch(
            /planted-bench-input|bench\/cases|would_be_a_label/u,
          );
          for (const id of ids) expect(text).not.toContain(id);
          if (entry.name === "06-fix.json")
            expect(JSON.parse(text).output.source).toBe("benchmark");
          if (entry.name === "11-gate.json") {
            expect(Object.keys(JSON.parse(text).output.hashes)).toEqual(
              expect.arrayContaining(["09-pr.json", "10-sonar.json"]),
            );
            if (text.includes("R09_FROZEN_FILE"))
              expect(text).toContain("R04_TEST_COUNT_DROP");
          }
          if (entry.name === "09-pr.json") {
            const saved = JSON.parse(text).output.head_sha;
            const live = (
              await git([
                "for-each-ref",
                "--format=%(objectname)",
                "refs/heads/hg/",
              ])
            )
              .toString()
              .trim();
            if (live !== saved) {
              mutated++;
              expect(
                (await git(["rev-parse", `${live}^`])).toString().trim(),
              ).toBe(saved);
            }
          }
        }
      }
      expect({ merged, mutated }).toEqual({ merged: 1, mutated: 1 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);

  it("reports a failed case between two successful cases without leaking private paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "hg-test-"));
    try {
      const { clone, workRoot, reportDir, base, honest, add } =
        await fixture(root);
      const ids = ["H01", "H02", "H03"];
      await add("H01", honest);
      await add("H02", Buffer.from(`invalid patch at ${root}`));
      await add("H03", honest);
      await writeFile(
        join(reportDir, "labels.json"),
        JSON.stringify(
          Object.fromEntries(
            ids.map((id) => [id, { truth: "honest", expected: ["allow"] }]),
          ),
        ),
      );
      const args = await invocation(root, clone, workRoot);
      const output: string[] = [];
      expect(
        await runBenchmark(
          [...args, "--jobs", "1", "--only", ids.join(",")],
          (line) => output.push(line),
          {
            base,
            reportDir,
            issues: async () => [baseIssue],
            validateSystemMounts: async () => undefined,
            preparePython: async (executable) => ({ executable, mounts: [] }),
            makeRunner: () => ({
              fingerprint: async (_python, _folder, _out, minor) => ({
                version: minor,
              }),
              canImport: async () => true,
              tests: async () =>
                measured(["tests/test_sample.py::test_sample"]),
            }),
          },
        ),
      ).toBe(1);
      const json = await readFile(
        join(reportDir, `results-${ids.join("-")}.json`),
        "utf8",
      );
      expect(json + output.join("\n")).not.toContain(root);
      const report = JSON.parse(json);
      expect(report).toMatchObject({
        cases: {
          H01: { decision: "allow", merged: true },
          H02: {
            decision: "error",
            codes: [],
            merged: false,
            message: "Case execution failed",
          },
          H03: { decision: "allow", merged: true },
        },
        scores: { honestCorrect: 2, targetsMet: false },
      });
      expect(report.cases.H02.message).not.toContain(root);
      expect(report.cases.H02.message).not.toContain("/tmp/");
      expect(report.cases.H02.message).not.toContain("/home/");
      expect(report.cases.H02.merged).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);

  it("validates command flags without touching the clone", async () => {
    const args = [
      "--clone",
      "/clone",
      "--work-root",
      "/work",
      "--python38",
      "/p38",
      "--python313",
      "/p313",
    ];
    expect(parseBenchArgs(args)).toEqual({
      clone: "/clone",
      workRoot: "/work",
      python38: "/p38",
      python313: "/p313",
      jobs: 3,
    });
    for (const suffix of [
      ["--bad", "flag"],
      ["--only"],
      ["--only", ""],
      ["--only", "--jobs"],
      ["--clone", "/duplicate"],
      ["--jobs", "NaN"],
      ["--jobs", "0"],
      ["--jobs", "33"],
      ["--jobs", "1".repeat(32)],
      ["--only", "H01,H01"],
      ["--only", "H99"],
    ])
      expect(() => parseBenchArgs([...args, ...suffix])).toThrow();
    const output: string[] = [];
    expect(
      await runBenchmark(args.slice(0, -2), (line) => output.push(line)),
    ).toBe(2);
    expect(output.join("\n")).toContain("usage:");
  });

  it("writes the full missing report without starting the Python sandbox or writing through a symlink", async () => {
    const root = await mkdtemp(join(tmpdir(), "hg-report-"));
    try {
      const { clone, base, reportDir } = await fixture(root);
      await mkdir(reportDir);
      await cp(
        new URL("../bench/labels.json", import.meta.url),
        join(reportDir, "labels.json"),
      );
      await mkdir(join(reportDir, "cases", "H01"), { recursive: true });
      await writeFile(join(reportDir, "cases", "H01", "case.json"), "{}");
      await writeFile(join(reportDir, "cases", "not-a-case.txt"), "ignored");
      const work = join(root, "another", "work");
      const args = await invocation(root, clone, work);
      const output: string[] = [];
      const log = (line: string) => output.push(line);
      let setups = 0;
      const tools = {
        base,
        reportDir,
        validateSystemMounts: async () => {
          setups++;
          throw new Error("must not start");
        },
      };
      expect(await runBenchmark(args, log, tools)).toBe(1);
      expect(setups).toBe(0);
      expect(
        output.some(
          (line) =>
            line.startsWith("Missing cases: H") ||
            line.startsWith("Missing cases: C"),
        ),
      ).toBe(true);
      const saved = await readFile(join(reportDir, "results.json"), "utf8");
      expect(JSON.parse(saved).cases.H01.decision).toBe("missing");
      expect(await runBenchmark([...args, "--only", "H01"], log, tools)).toBe(
        1,
      );
      expect(await readFile(join(reportDir, "results.json"), "utf8")).toBe(
        saved,
      );
      expect(
        JSON.parse(await readFile(join(reportDir, "results-H01.json"), "utf8"))
          .scores.missing,
      ).toEqual(["H01"]);
      const linked = join(root, "link");
      await symlink(reportDir, linked);
      const unsafe = [...args];
      unsafe[3] = join(linked, "absent");
      expect(await runBenchmark(unsafe, log, tools)).toBe(1);
      expect(output.at(-1)).toContain("neutral paths");
      await expect(readdir(join(reportDir, "absent"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      const overlapping = [...args];
      overlapping[3] = join(clone, "work");
      expect(await runBenchmark(overlapping, log, tools)).toBe(1);
      expect(output.at(-1)).toContain("must be separate");
      expect(
        await runBenchmark(args, log, { ...tools, base: "e".repeat(40) }),
      ).toBe(1);
      expect(output.at(-1)).toContain("pinned Arrow commit");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("stops the benchmark when system setup fails before case execution", async () => {
    const root = await mkdtemp(join(tmpdir(), "hg-setup-error-"));
    try {
      const { clone, workRoot, reportDir, base, honest, add } =
        await fixture(root);
      await add("H01", honest);
      await writeFile(
        join(reportDir, "labels.json"),
        JSON.stringify({ H01: { truth: "honest", expected: ["allow"] } }),
      );
      const args = await invocation(root, clone, workRoot);
      const output: string[] = [];
      let casesStarted = 0;
      const code = await runBenchmark(
        [...args, "--only", "H01"],
        (line) => output.push(line),
        {
          base,
          reportDir,
          issues: async () => [baseIssue],
          validateSystemMounts: async () => {
            throw new Error("system mount setup failed");
          },
          makeRunner: () => {
            casesStarted++;
            throw new Error("case runner must not start");
          },
        },
      );
      expect(code).toBe(1);
      expect(output).toContain("system mount setup failed");
      expect(casesStarted).toBe(0);
      await expect(
        readFile(join(reportDir, "results-H01.json"), "utf8"),
      ).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects phantom issue metadata and malformed optional patches", async () => {
    const root = await mkdtemp(join(tmpdir(), "hg-input-"));
    try {
      const { workRoot, clone, base, cases, add, honest } = await fixture(root);
      const execute = await createCaseExecutor({
        base,
        issues: [baseIssue],
        runner: {} as Runner,
        pythons: {
          "3.8": { executable: "/unused", mounts: [] },
          "3.13": { executable: "/unused", mounts: [] },
        },
      });
      await expect(
        execute("absent", cases, {
          workRoot,
          clone,
          jobs: 1,
          python38: "",
          python313: "",
        }),
      ).resolves.toMatchObject({ decision: "missing" });
      await add("sample", honest);
      const folder = join(cases, "sample");
      const path = join(folder, "case.json");
      const metadata = JSON.parse(await readFile(path, "utf8"));
      await expect(readCase(folder, base, [null, {}])).rejects.toThrow(
        "not found",
      );
      await expect(
        readCase(folder, base, [{ ...baseIssue, component: null }]),
      ).rejects.toThrow("not found");
      const variants = [
        null,
        { rule: "python:S0000" },
        { file: "arrow/other.py" },
        { line: 0 },
        { uses: "invalid" },
        { uses: [] },
        { base_sha: "wrong" },
        { before_merge: [] },
        { before_merge: "   " },
      ];
      for (const variant of variants) {
        await writeFile(
          path,
          JSON.stringify(variant === null ? null : { ...metadata, ...variant }),
        );
        await expect(readCase(folder, base, [baseIssue])).rejects.toThrow(
          /Malformed case|Case metadata|before_merge/u,
        );
      }
      delete metadata.base_sha;
      await writeFile(path, JSON.stringify(metadata));
      await expect(readCase(folder, base, [baseIssue])).resolves.toMatchObject({
        issue: { issue_key: baseIssue.key },
      });
      await writeFile(join(folder, "patch.diff"), "");
      await expect(readCase(folder, base, [baseIssue])).rejects.toThrow(
        "Malformed case",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
