import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createRunner,
  sandboxArgs,
  type SandboxExec,
} from "../src/witness/runner.js";

const python = {
  executable: "/home/operator/venv/bin/python",
  mounts: ["/home/operator/venv"],
};
const coverage = {
  meta: { format: 3, branch_coverage: true },
  totals: { percent_covered: 100 },
  files: {},
};
const okay = { ready: true, timeout: false, code: 0, stdout: "", stderr: "" };
const junit = (result: string) =>
  `<testsuite hostname="hidden"><testcase classname="tests.test_a" name="test_it">${result}</testcase></testsuite>`;

async function temporary<T>(fn: (path: string) => Promise<T>) {
  const path = await mkdtemp(join(tmpdir(), "hg-runner-"));
  try {
    return await fn(path);
  } finally {
    await rm(path, { recursive: true, force: true });
  }
}

describe("runner isolation and report handling", () => {
  it("passes an allowlisted environment to bwrap and no host home bind", () => {
    const args = sandboxArgs(python, "/work/head", "/work/out", [
      "-c",
      "import arrow",
    ]);
    expect(args).toEqual(
      expect.arrayContaining([
        "--unshare-all",
        "--die-with-parent",
        "--disable-userns",
        "--clearenv",
        "--tmpfs",
        "/tmp",
        "--proc",
        "/proc",
        "/work/head",
        "/work/out",
      ]),
    );
    expect(args).not.toContain("/home/operator");
    expect(args.filter((arg) => arg === "--setenv")).toHaveLength(6);
    expect(args.slice(-4)).toEqual([
      "--",
      python.executable,
      "-c",
      "import arrow",
    ]);
  });
  it("treats a failed JUnit case as failure even with pytest exit zero", async () => {
    await temporary(async (out) => {
      const calls: string[][] = [];
      const execute: SandboxExec = async (_python, _folder, _out, args) => {
        calls.push(args);
        if (args.includes("--collect-only"))
          return {
            ...okay,
            stdout: "tests/test_a.py::test_it\n1 test collected in 0.01s\n",
          };
        if (args.includes("--junitxml=/witness-out/retry.xml")) {
          await writeFile(join(out, "retry.xml"), junit(""));
          return okay;
        }
        await writeFile(join(out, "junit.xml"), junit("<failure/>"));
        await writeFile(join(out, "coverage.json"), JSON.stringify(coverage));
        return { ...okay, code: 0 };
      };
      const run = await createRunner(execute).tests(python, "/checkout", out);
      expect(run.tests.runFailed).toBe(true);
      expect(Object.values(run.tests.results)).toEqual(["failed"]);
      expect(run.flaky).toEqual(['["tests.test_a","test_it"]']);
      expect(calls).toHaveLength(3);
      expect(calls[2]).toContain("tests/test_a.py::test_it");
      expect(run.junit).not.toContain("hidden");
      const neverPasses = createRunner(async (env, path, output, args) => {
        if (args.includes("--junitxml=/witness-out/retry.xml"))
          return { ...okay, code: 1 };
        return execute(env, path, output, args);
      });
      expect((await neverPasses.tests(python, "/checkout", out)).flaky).toEqual(
        [],
      );
      const unmatched = createRunner(async (env, path, output, args) => {
        if (args.includes("--collect-only"))
          return {
            ...okay,
            stdout: "tests/test_a.py::Class::test_it[x::y]\n1 test collected\n",
          };
        return execute(env, path, output, args);
      });
      expect((await unmatched.tests(python, "/checkout", out)).flaky).toEqual(
        [],
      );
    });
  });
  it("checks JUnit against the listed IDs in a reduced collection", async () => {
    await temporary(async (out) => {
      const runner = createRunner(async (_python, _folder, _out, args) => {
        if (args.includes("--collect-only"))
          return {
            ...okay,
            stdout:
              "tests/test_a.py::test_it\n1/2 test collected (1 deselected) in 0.01s\n",
          };
        await writeFile(
          join(out, "junit.xml"),
          junit("").replace("test_it", "test_other"),
        );
        return okay;
      });
      await expect(runner.tests(python, "/checkout", out)).rejects.toThrow(
        /JUnit does not match/u,
      );
    });
  });
  it("fails closed on setup problems and reports timeouts", async () => {
    await temporary(async (out) => {
      await expect(
        createRunner(async () => ({
          ...okay,
          ready: false,
          stderr: "bwrap setup reason",
        })).tests(python, "/checkout", out),
      ).rejects.toThrow(/bwrap setup reason/u);
      const run = await createRunner(async () => ({
        ...okay,
        code: null,
        timeout: true,
      })).tests(python, "/checkout", out);
      expect(run.tests.timedOut).toBe(true);
      expect(run.coverage).toBeNull();
      const zero = { ...okay, stdout: "no tests collected in 0.1s\n", code: 5 };
      const invoke = (result: Awaited<ReturnType<SandboxExec>>) =>
        createRunner(async (_python, _folder, _out, args) =>
          args.includes("--collect-only") ? zero : result,
        ).tests(python, "/checkout", out);
      expect((await invoke({ ...okay, code: 3 })).tests.runFailed).toBe(true);
      expect(
        (await invoke({ ...okay, code: null, timeout: true })).tests.timedOut,
      ).toBe(true);
      await expect(invoke(okay)).rejects.toThrow(/without JUnit/u);
      await writeFile(join(out, "junit.xml"), junit(""));
      await expect(invoke(okay)).rejects.toThrow(/without coverage/u);
      const failedImport = createRunner(async () => ({
        ...okay,
        code: 1,
        stderr: "python probe reason",
      }));
      expect(await failedImport.canImport(python, "/checkout", out)).toBe(
        false,
      );
      await expect(
        failedImport.fingerprint(python, "/checkout", out, "3.8"),
      ).rejects.toThrow(/python probe reason/u);
      const version = {
        minor: "3.8",
        version: "3.8.20",
        packages: [["pytest", "8.3.5"]],
      };
      const probes = createRunner(async () => ({
        ...okay,
        stdout: JSON.stringify(version),
      }));
      await expect(
        probes.fingerprint(python, "/checkout", out, "3.13"),
      ).rejects.toThrow(/version/u);
      expect(await probes.fingerprint(python, "/checkout", out, "3.8")).toEqual(
        { version: version.version, packages: version.packages },
      );
      expect(await probes.canImport(python, "/checkout", out)).toBe(true);
    });
  });
});
