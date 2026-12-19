import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { dispatch, isCliEntry, main, runCliEntry } from "../src/cli.js";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("CLI dispatch", () => {
  it("dispatches each placeholder as specified", () => {
    for (const command of [
      "intake",
      "run",
      "resume",
      "verify-run",
      "bench",
      "gate-fuzz",
      "plug-test",
      "report",
    ]) {
      const lines: string[] = [];
      expect(dispatch([command], (line) => lines.push(line))).toBe(2);
      expect(lines).toEqual(["not implemented"]);
    }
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
  it("handles empty arguments and recognizes the built CLI entry path", () => {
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
  it("reports unknown commands and allows main args to be injected", () => {
    const lines: string[] = [];
    expect(dispatch(["nonsense"], (line) => lines.push(line))).toBe(2);
    expect(lines[0]).toContain("Usage: nightshift");
    expect(main(["unknown"])).toBe(2);
  });
});
