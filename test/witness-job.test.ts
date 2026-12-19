import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { gitLocal } from "../src/fixer/worktree.js";
import { sha256 } from "../src/store/canonical-json.js";
import { openRunStore } from "../src/store/run-store.js";
import { prepareTrees } from "../src/witness/checkout.js";
import type { Runner, Measured } from "../src/witness/runner.js";
import { runWitness } from "../src/witness/witness.js";
import { witnessOneCommand } from "../src/witness/witness-one.js";
import { dispatch } from "../src/cli.js";
import { measureBase } from "../src/witness/baseline.js";

const rootId = "20261220T223000-a1b2";
const task = "b8c1e7380040";
const realIr = JSON.parse(
  await readFile(
    new URL("./fixtures/witness/real-ir.json", import.meta.url),
    "utf8",
  ),
) as import("../src/picker/task-ir.js").TaskIr;
const target = realIr.target.file;
const literal = JSON.stringify(realIr.target.literal);
const source = `one = ${literal}\ntwo = ${literal}\ntri = ${literal}\n`;
const fixed = `CONST = ${literal}\none = CONST\ntwo = CONST\ntri = CONST\n`;
async function put(path: string, text: string) {
  await writeFile(path, text);
}
const flags = {
  GIT_AUTHOR_NAME: "Witness test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Witness test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

async function fixture(root: string, head: string, changedTests: boolean) {
  const clone = join(root, "clone");
  await mkdir(join(clone, "arrow"), { recursive: true });
  await mkdir(join(clone, "tests"));
  const git = (args: string[]) => gitLocal(["-C", clone, ...args], flags);
  await git(["init", "--template="]);
  await put(join(clone, target), source);
  await put(
    join(clone, "tests", "test_demo.py"),
    "def test_a():\n    assert True\n",
  );
  await git(["add", "."]);
  await git(["commit", "-m", "base"]);
  const base = (await git(["rev-parse", "HEAD"])).toString().trim();
  await put(join(clone, target), head);
  if (changedTests)
    await put(
      join(clone, "tests", "test_demo.py"),
      "def test_a():\n    assert False\n",
    );
  await git(["add", "."]);
  const diff = await git(["diff", "--cached", "--binary", base]);
  const tree = (await git(["write-tree"])).toString().trim();
  await git(["commit", "-m", "head"]);
  const tip = (await git(["rev-parse", "HEAD"])).toString().trim();
  return {
    clone,
    diff,
    patch: {
      base_sha: base,
      head_sha: tip,
      tree_sha: tree,
      diff_sha256: sha256(diff),
    },
  };
}

const measured: Measured = {
  tests: {
    collected: ["tests/test_demo.py::test_a"],
    results: { '["tests.test_demo","test_a"]': "passed" },
    runFailed: false,
    timedOut: false,
  },
  coverage: { percentage: 10_000, files: {} },
  junit:
    '<testsuite><testcase classname="tests.test_demo" name="test_a"/></testsuite>\n',
  flaky: [],
};

async function runCase(head: string, reasons: string[], changedTests = false) {
  const initialCount = changedTests ? 6 : 4;
  const afterCache = changedTests ? 10 : 6;
  const root = await mkdtemp(join(tmpdir(), "hg-witness-"));
  const folder = join(root, "run");
  const work = join(root, "work");
  await mkdir(work);
  try {
    const { clone, diff, patch } = await fixture(root, head, changedTests);
    const store = await openRunStore({
      runDir: folder,
      runId: rootId,
      launch: { stdin_closed: true },
    });
    const folders: string[] = [];
    const runner: Runner = {
      async tests(_python, path) {
        folders.push(path);
        const test = await readFile(
          join(path, "tests", "test_demo.py"),
          "utf8",
        );
        expect(test.includes("assert False")).toBe(
          path.endsWith("head-own-tests"),
        );
        if (path.endsWith("head-own-tests"))
          return {
            ...measured,
            junit: null,
            coverage: null,
            tests: { ...measured.tests, timedOut: true, runFailed: true },
          };
        return measured;
      },
      async fingerprint(_python, _path, _out, minor) {
        return { version: minor, packages: [] };
      },
      async canImport() {
        return true;
      },
    };
    const python = { executable: "/unused/bin/python", mounts: [] };
    const input = {
      files: {
        dir: folder,
        prefix: `tasks/${task}`,
        runId: rootId,
        taskId: task,
        store,
      },
      ir: {
        rule: { key: realIr.rule.key },
        limits: { max_deleted_net: realIr.limits.max_deleted_net },
        target: {
          file: target,
          literal: realIr.target.literal,
          file_sha256: sha256(source),
        },
        issue: {
          uses: realIr.issue.uses.map((use, index) => ({
            ...use,
            line: index + 1,
            end_line: index + 1,
            start_offset: 6,
            end_offset: 6 + literal.length,
          })),
        },
      },
      patch,
      diff,
      clone,
      work,
      pythons: { "3.8": python, "3.13": python },
    };
    try {
      expect(await runWitness(input, runner)).toMatchObject({
        reasons,
        shape: { result: "pass" },
        completeness: {
          result: reasons.includes("R19_INCOMPLETE_FIX") ? "fail" : "pass",
        },
      });
      expect((await runWitness(input, runner)).reasons).toEqual(reasons);
      expect(folders).toHaveLength(initialCount);
      expect(new Set(folders).size).toBe(initialCount);
      const saved = JSON.parse(
        await readFile(join(folder, "tasks", task, "08-witness.json"), "utf8"),
      );
      expect(saved).toMatchObject({
        step: "P8",
        status: "done",
        output: { schema: "hg.witness/1", reasons },
      });
      if (changedTests)
        expect(saved.output.head_own_tests).toMatchObject({
          "3.8": { timed_out: true },
          "3.13": { run_failed: true },
        });
      await expect(
        prepareTrees(
          await mkdtemp(join(work, "stale-")),
          clone,
          { ...patch, tree_sha: patch.base_sha },
          diff,
        ),
      ).rejects.toThrow(/reproduce/u);
      // An incomplete saved envelope must not suppress the rerun; base facts still apply.
      await put(
        join(folder, "tasks", task, "08-witness.json"),
        JSON.stringify({
          ...saved,
          output: { schema: "hg.witness/1", ...patch, reasons: [] },
        }),
      );
      expect((await runWitness(input, runner)).reasons).toEqual(reasons);
      expect(folders).toHaveLength(afterCache);
      const identity = {
        schema: "hg.step/1",
        status: "done",
        step_version: 1,
        task_id: task,
      };
      await store.writeArtifact(`tasks/${task}/04-ir.json`, {
        ...identity,
        step: "P4",
        output: {
          ...input.ir,
          schema: "hg.ir/1",
          task_id: task,
          run_id: rootId,
          repo: { base_sha: patch.base_sha },
          checks: { pythons: ["3.8", "3.13"] },
        },
      });
      await store.writeArtifact(`tasks/${task}/07-patch.json`, {
        ...identity,
        step: "P7",
        output: { ...patch, kind: "captured" },
      });
      await store.writeRawArtifact(`tasks/${task}/07-patch.diff`, diff);
    } finally {
      await store.close();
    }
    const args = [
      "--queue",
      folder,
      "--task",
      task,
      "--clone",
      clone,
      "--work-root",
      work,
      "--python38",
      python.executable,
      "--python313",
      python.executable,
    ];
    const messages: string[] = [];
    const log = (line: string) => messages.push(line);
    expect(
      await dispatch(["witness-one", "--fixer-log", "/not/an/input"], log),
    ).toBe(2);
    expect(
      await witnessOneCommand(args, log, {
        runner: () => runner,
        python: async () => python,
        validateSystem: async () => {},
      }),
    ).toBe(reasons.length ? 1 : 0);
    expect(messages.at(-1)).toBe(
      reasons.length ? reasons.join("\n") : "Witness: no refusal reasons",
    );
    expect(folders).toHaveLength(afterCache);
    const overlap = [...args];
    overlap[overlap.indexOf("--work-root") + 1] = clone;
    expect(await witnessOneCommand(overlap, log)).toBe(1);
    expect(messages.at(-1)).toMatch(/must be separate/u);
    expect(await witnessOneCommand(args.slice(0, -2), log)).toBe(2);
    const patchPath = join(folder, "tasks", task, "07-patch.json");
    const validPatch = await readFile(patchPath, "utf8");
    await put(patchPath, '{"schema":"hg.step/1","step":"P6"}');
    expect(await witnessOneCommand(args, log)).toBe(1);
    expect(messages.at(-1)).toMatch(/Invalid saved P7/u);
    const patchEnvelope = JSON.parse(validPatch);
    for (const [change, diagnostic] of [
      [{ kind: "refused" }, /P7 did not/u],
      [{ base_sha: "0".repeat(40) }, /P7 did not/u],
      [{ diff_sha256: "bad" }, /P7 did not/u],
      [{ head_sha: null }, /Invalid saved Witness revision/u],
      [{ head_sha: "bad" }, /Invalid saved Witness revision/u],
    ] as const) {
      await put(
        patchPath,
        JSON.stringify({
          ...patchEnvelope,
          output: { ...patchEnvelope.output, ...change },
        }),
      );
      expect(await witnessOneCommand(args, log)).toBe(1);
      expect(messages.at(-1)).toMatch(diagnostic);
    }
    await put(patchPath, validPatch);
    const irPath = join(folder, "tasks", task, "04-ir.json");
    const savedIr = await readFile(irPath, "utf8");
    const irEnvelope = JSON.parse(savedIr);
    for (const [change, diagnostic] of [
      [{ run_id: "other" }, /IR identity/u],
      [{ issue: { uses: null } }, /IR inputs/u],
      [{ rule: { key: null } }, /IR inputs/u],
      [{ limits: { max_deleted_net: null } }, /IR inputs/u],
      [{ limits: { max_deleted_net: 0.5 } }, /IR inputs/u],
      [{ checks: { pythons: ["3.8"] } }, /does not request/u],
      [{ checks: { pythons: ["3.8", "3.9"] } }, /does not request/u],
      [
        { target: { ...input.ir.target, file: "../bad.py" } },
        /Witness target/u,
      ],
      [{ target: { ...input.ir.target, literal: 1 } }, /Witness target/u],
    ] as const) {
      await put(
        irPath,
        JSON.stringify({
          ...irEnvelope,
          output: { ...irEnvelope.output, ...change },
        }),
      );
      expect(await witnessOneCommand(args, log)).toBe(1);
      expect(messages.at(-1)).toMatch(diagnostic);
    }
    await put(irPath, savedIr);
    await rm(join(folder, "tasks", task, "07-patch.diff"));
    expect(await witnessOneCommand(args, log)).toBe(1);
    expect(messages.at(-1)).toMatch(/Missing captured P7/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("baseline evidence", () => {
  it("reuses only matching fingerprints with intact reports and rejects a broken baseline", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hg-baseline-"));
    const base = "a".repeat(40);
    const store = await openRunStore({
      runDir: dir,
      runId: rootId,
      launch: { stdin_closed: true },
    });
    const files = {
      dir,
      runId: rootId,
      taskId: task,
      prefix: `tasks/${task}`,
      store,
    };
    let calls = 0;
    const run = async () => {
      calls++;
      return measured;
    };
    try {
      await expect(
        measureBase(files, base, "3.8", "broken", async () => ({
          ...measured,
          coverage: null,
        })),
      ).rejects.toThrow(/Baseline tests failed/u);
      await measureBase(files, base, "3.8", "original", run);
      await measureBase(files, base, "3.8", "original", run);
      expect(calls).toBe(1);
      const parent = join(dir, "baseline", base, "3.8");
      const [digest] = await readdir(parent);
      await rm(join(parent, digest!, "junit.xml"));
      await measureBase(files, base, "3.8", "original", run);
      await measureBase(files, base, "3.8", "different packages", run);
      expect(calls).toBe(3);
    } finally {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("P8 batch integration with a local Git repository and injected runner", () => {
  it("runs changed tests only for separate diagnostics and still refuses them", async () => {
    await runCase(
      fixed,
      ["R07_ASSERT_WEAKENED", "R08_UNRELATED_FILE", "R09_FROZEN_FILE"],
      true,
    );
  });
  it("writes and reuses a passing P8 envelope", async () => {
    await runCase(fixed, []);
  });
  it("stores R19 for a partial extraction that passes shape", async () => {
    await runCase(fixed.replace("two = CONST", `two = ${literal}`), [
      "R19_INCOMPLETE_FIX",
    ]);
  });
});
