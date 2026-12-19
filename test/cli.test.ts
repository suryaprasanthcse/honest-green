import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { dispatch, isCliEntry, main, runCliEntry } from "../src/cli.js";
import {
  evidenceFixture,
  runId,
  saveFixture,
} from "./fixtures/wp2-evidence.js";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("CLI dispatch", () => {
  it("requires explicit fork and project key for intake", async () => {
    const lines: string[] = [];
    expect(await dispatch(["intake"], (line) => lines.push(line))).toBe(2);
    expect(lines[0]).toContain("requires --fork");
  });
  it("dispatches report and rejects missing report arguments", async () => {
    const lines: string[] = [];
    expect(await dispatch(["report"], (line) => lines.push(line))).toBe(2);
    expect(lines[0]).toContain("nightshift report");
    expect(dispatch(["bench"], () => undefined)).toBeInstanceOf(Promise);
  });
  it.each(["run", "resume"])(
    "rejects malformed %s arguments before starting work",
    async (command) => {
      const lines: string[] = [];
      expect(
        await dispatch([command, "--unknown"], (line) => lines.push(line)),
      ).toBe(2);
      expect(lines.join(" ")).toContain(`nightshift ${command}`);
    },
  );
  it("runs the three isolated pull-the-plug cases", async () => {
    const lines: string[] = [];
    expect(
      await dispatch(["plug-test", "--all"], (line) => lines.push(line)),
      lines.join("\n"),
    ).toBe(0);
    expect(lines.filter((line) => line.endsWith("V1–V9 PASS"))).toHaveLength(3);
  }, 30_000);
  it("rejects unknown doctor flags before calling probes", async () => {
    const doctorCommand = () => {
      throw new Error("must not probe");
    };
    expect(
      await dispatch(["doctor", "--unknown"], () => undefined, {
        doctorCommand,
      }),
    ).toBe(2);
  });
  it("uses safe fixture options for normal doctor and scan dispatch", () => {
    const cwd = mkdtempSync(join(tmpdir(), "hg-cli-"));
    directories.push(cwd);
    const command = (bin: string, args: string[]) => {
      if (bin === "git" && args[0] === "config") return "configured";
      if (bin === "which") return "/usr/bin/npm";
      return "available";
    };
    const lines: string[] = [];
    expect(
      dispatch(["doctor"], (line) => lines.push(line), {
        doctorOptions: {
          cwd,
          nodeVersion: "22.18.0",
          command,
          freeBytes: () => 10 * 1024 ** 3,
        },
      }),
    ).toBe(0);
    expect(
      dispatch(["secrets-scan"], () => undefined, {
        scanOptions: { cwd, homes: [], runGit: () => [] },
      }),
    ).toBe(0);
    expect(lines).toContain("disk>=10GB: available");
  });
  it("routes doctor and scanner commands through injected handlers", () => {
    const calls: string[] = [];
    const deps = {
      doctorCommand: () => {
        calls.push("doctor");
        return 0;
      },
      secretsScanCommand: () => {
        calls.push("scan");
        return 0;
      },
    };
    expect(dispatch(["doctor"], () => undefined, deps)).toBe(0);
    expect(dispatch(["secrets-scan"], () => undefined, deps)).toBe(0);
    expect(calls).toEqual(["doctor", "scan"]);
  });
  it("handles empty arguments and recognizes the built CLI entry path", async () => {
    expect(dispatch([], () => undefined)).toBe(2);
    const modulePath = fileURLToPath(import.meta.url);
    expect(isCliEntry(modulePath, modulePath)).toBe(true);
    expect(isCliEntry(undefined, modulePath)).toBe(false);
    expect(isCliEntry("/does/not/exist", modulePath)).toBe(false);
    let exitCode = 0;
    runCliEntry(
      modulePath,
      modulePath,
      (code) => {
        exitCode = code;
      },
      ["intake"],
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(exitCode).toBe(2);
    runCliEntry(
      undefined,
      modulePath,
      () => {
        throw new Error("must not dispatch");
      },
      ["intake"],
    );
  });
  it("verifies runs offline and rejects invalid arguments", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "wp2-cli-"));
    directories.push(cwd);
    const runDir = join(cwd, "runs", runId);
    mkdirSync(runDir, { recursive: true });
    const evidence = saveFixture(runDir, evidenceFixture());
    const output: string[] = [];
    const dispatchVerify = (...flags: string[]) =>
      dispatch(["verify-run", ...flags], (line) => output.push(line), {
        verifyOptions: { cwd },
      });
    expect(
      await dispatchVerify(
        runId,
        "--offline",
        "--min-hours",
        "6",
        "--max-gap-min",
        "9.5",
      ),
    ).toBe(0);
    expect(output).toHaveLength(9);
    expect(output.at(-2)).toContain("V8 SKIPPED");
    expect(output.at(-1)).toContain("V9 SKIPPED");
    const custom = join(cwd, "archive", runId);
    mkdirSync(custom, { recursive: true });
    saveFixture(custom, evidenceFixture());
    expect(
      await dispatchVerify(runId, "--runs-root", "archive", "--offline"),
    ).toBe(0);
    const online: string[] = [];
    expect(
      await dispatch(["verify-run", runId], (line) => online.push(line), {
        verifyOptions: { cwd, evidence },
      }),
    ).toBe(0);
    expect(online.at(-1)).toContain("V9 PASS");
    const failed: string[] = [];
    expect(
      await dispatch(
        ["verify-run", runId, "--offline"],
        (line) => failed.push(line),
        {
          verifyOptions: {
            cwd,
            verify: async () => {
              throw new Error("private detail");
            },
          },
        },
      ),
    ).toBe(1);
    expect(failed.at(0)).toBe("V1 FAIL — could not read run evidence");
    expect(failed.at(-1)).toBe("V9 SKIPPED — offline");
    expect(await dispatchVerify(runId, "--offline", "--min-hours", "7")).toBe(
      1,
    );
    for (const args of [
      [],
      ["../bad"],
      [runId, "--min-hours", "x"],
      [runId, "--offline", "--offline"],
      [runId, "--bogus", "1"],
      [runId, "--runs-root", "--offline"],
    ]) {
      expect(await dispatchVerify(...args)).toBe(2);
    }
  });
  it("reports unknown commands and allows main args to be injected", () => {
    const lines: string[] = [];
    expect(dispatch(["nonsense"], (line) => lines.push(line))).toBe(2);
    expect(lines[0]).toContain("Usage: nightshift");
    expect(main(["unknown"])).toBe(2);
  });
});
