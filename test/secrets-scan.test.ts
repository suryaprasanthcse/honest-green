import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { printSecretsScan, scanSecrets } from "../src/secrets-scan.js";
import { execGit, spawnGit } from "./git.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function makeRepo(): string {
  const directory = mkdtempSync(join(tmpdir(), "hg-scan-"));
  directories.push(directory);
  execGit(["init", "-q"], { cwd: directory });
  writeFileSync(join(directory, ".gitignore"), ".env\n");
  execGit(["commit", "--allow-empty", "-m", "initial", "-q"], {
    cwd: directory,
  });
  return directory;
}

describe("secrets-scan", () => {
  it("counts matches and short skipped values, with numeric-only output", () => {
    const cwd = makeRepo();
    writeFileSync(join(cwd, ".env"), "TOKEN=fictional-long-value\nSHORT=abc\n");
    mkdirSync(join(cwd, "runs"));
    writeFileSync(join(cwd, "runs", "log"), "fictional-long-value");

    const result = scanSecrets({ cwd, homes: [], runGit: () => [] });
    expect(result.matches).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.sources).toEqual({ env: 2, auth: 0 });

    const lines: string[] = [];
    expect(printSecretsScan(result, (line) => lines.push(line))).toBe(1);
    expect(lines.join()).not.toContain("fictional-long-value");
    expect(lines.join()).toContain("env=2 auth=0");
  });

  it("finds arbitrary nested auth values and reports the source count", () => {
    const cwd = makeRepo();
    const home = join(cwd, "fake-home");
    mkdirSync(join(home, "auth", "nested"), { recursive: true });
    writeFileSync(
      join(home, "auth", "nested", "credentials.json"),
      JSON.stringify({
        tokens: { access: "fictional-auth-token-123" },
        short: "tiny",
        mixed: [4, null, true, { deeper: "fictional-deeper-auth-value" }],
      }),
    );
    mkdirSync(join(cwd, "runs"));
    writeFileSync(join(cwd, "runs", "log"), "fictional-auth-token-123");

    const result = scanSecrets({ cwd, homes: [home], runGit: () => [] });
    expect(result.matches).toBe(1);
    expect(result.sources).toEqual({ env: 0, auth: 2 });
  });

  it.each([
    ["empty file", "empty", "", 0],
    ["short lock file", "token.lock", "locked", 0],
    ["short non-JSON file", "invalid", "no long value", 1],
  ])(
    "handles an auth %s alongside a plain-text token file",
    (_, name, text, failed) => {
      const cwd = makeRepo();
      const home = join(cwd, "fake-home");
      mkdirSync(join(home, "auth"), { recursive: true });
      writeFileSync(
        join(home, "auth", "token"),
        "short\t fictional-auth-token\n1234567890123456",
      );
      writeFileSync(join(home, "auth", name), text);
      mkdirSync(join(cwd, "runs"));
      writeFileSync(join(cwd, "runs", "log"), "fictional-auth-token");

      const result = scanSecrets({ cwd, homes: [home], runGit: () => [] });
      expect(result.sources.auth).toBe(2);
      expect(result.matches).toBe(1);
      expect(result.failed).toBe(failed);
    },
  );

  it("uses both overridden Tirion homes and the current directory", () => {
    const cwd = makeRepo();
    const oldCwd = process.cwd();
    const priorHomes = [process.env.TIRION_HOME, process.env.TIRION_NIGHT_HOME];
    const firstHome = join(cwd, "first-home");
    const secondHome = join(cwd, "second-home");
    mkdirSync(join(firstHome, "auth"), { recursive: true });
    mkdirSync(join(secondHome, "auth"), { recursive: true });
    writeFileSync(
      join(firstHome, "auth", "one.json"),
      '{"alpha":"fictional-first-auth-value"}',
    );
    writeFileSync(
      join(secondHome, "auth", "two.json"),
      '{"beta":"fictional-second-auth-value"}',
    );
    writeFileSync(join(cwd, ".env"), "TOKEN=fictional-current-env-value\n");
    mkdirSync(join(cwd, "runs"));
    writeFileSync(join(cwd, "runs", "values"), "fictional-current-env-value");
    process.env.TIRION_HOME = firstHome;
    process.env.TIRION_NIGHT_HOME = secondHome;

    try {
      process.chdir(cwd);
      const result = scanSecrets();
      expect(result.sources).toEqual({ env: 1, auth: 2 });
      expect(result.matches).toBeGreaterThan(0);
    } finally {
      process.chdir(oldCwd);
      if (priorHomes[0] === undefined) delete process.env.TIRION_HOME;
      else process.env.TIRION_HOME = priorHomes[0];
      if (priorHomes[1] === undefined) delete process.env.TIRION_NIGHT_HOME;
      else process.env.TIRION_NIGHT_HOME = priorHomes[1];
    }
  });

  it("does not follow an auth directory symlink", () => {
    const cwd = makeRepo();
    const home = join(cwd, "home");
    const outside = join(cwd, "outside-auth");
    mkdirSync(join(outside, "auth"), { recursive: true });
    writeFileSync(
      join(outside, "auth", "token.json"),
      '{"token":"fictional-symlink-auth-token"}',
    );
    mkdirSync(home);
    symlinkSync(join(outside, "auth"), join(home, "auth"));
    const result = scanSecrets({ cwd, homes: [home], runGit: () => [] });
    expect(result.sources.auth).toBe(0);
    expect(result.failed).toBe(0);
  });

  it("fails for invalid auth JSON and auth directories with no long values", () => {
    const cwd = makeRepo();
    const invalidHome = join(cwd, "invalid-home");
    mkdirSync(join(invalidHome, "auth"), { recursive: true });
    writeFileSync(join(invalidHome, "auth", "bad.json"), "{ not json");
    const emptyHome = join(cwd, "empty-home");
    mkdirSync(join(emptyHome, "auth"), { recursive: true });
    writeFileSync(
      join(emptyHome, "auth", "empty.json"),
      '{"values":["short"]}',
    );

    const result = scanSecrets({
      cwd,
      homes: [invalidHome, emptyHome],
      runGit: () => [],
    });
    expect(result.failed).toBe(3);
    expect(printSecretsScan(result, () => undefined)).toBe(1);
  });

  it("does not follow symlinked proof files", () => {
    const cwd = makeRepo();
    const secret = "fictional-symlink-secret";
    const external = join(cwd, "external-secret");
    writeFileSync(external, secret);
    mkdirSync(join(cwd, "runs"));
    symlinkSync(external, join(cwd, "runs", "linked-secret"));
    const result = scanSecrets({
      cwd,
      envFile: writeEnv(cwd, secret),
      homes: [],
      runGit: () => [],
    });
    expect(result.matches).toBe(0);
  });

  it("does not match a secret assembled across adjacent files", () => {
    const cwd = makeRepo();
    const secret = "fictional-split-secret";
    mkdirSync(join(cwd, "runs"));
    mkdirSync(join(cwd, "evidence"));
    writeFileSync(join(cwd, "runs", "first"), secret.slice(0, 10));
    writeFileSync(join(cwd, "evidence", "second"), secret.slice(10));
    const result = scanSecrets({
      cwd,
      envFile: writeEnv(cwd, secret),
      homes: [],
      runGit: () => [],
    });
    expect(result.matches).toBe(0);
  });

  it("detects secrets in untracked proof file and folder names", () => {
    const cwd = makeRepo();
    const secret = "fictional-proof-path-secret";
    writeEnv(cwd, secret);
    mkdirSync(join(cwd, "runs"));
    mkdirSync(join(cwd, "evidence", secret), { recursive: true });
    writeFileSync(join(cwd, "runs", secret), "clean");
    writeFileSync(join(cwd, "evidence", secret, "log"), "clean");

    expect(scanSecrets({ cwd, homes: [] }).matches).toBe(2);
  });

  it("ignores a fake git at the front of PATH and scans repository history", async () => {
    const cwd = makeRepo();
    const secret = "fictional-path-hijack-secret";
    writeEnv(cwd, secret);
    writeFileSync(join(cwd, "historical.txt"), secret);
    commit(cwd, ["-m", "history fixture"]);
    rmSync(join(cwd, "historical.txt"));
    commit(cwd, ["-am", "remove fixture"]);

    const fakeBin = mkdtempSync(join(tmpdir(), "hg-fake-git-"));
    directories.push(fakeBin);
    writeFileSync(
      join(fakeBin, "git"),
      '#!/bin/sh\nif [ "$1" = --version ]; then echo fake-git; fi\nexit 0\n',
      { mode: 0o755 },
    );
    const previousPath = process.env.PATH;
    process.env.PATH = `${fakeBin}${previousPath ? `:${previousPath}` : ""}`;
    try {
      const probe = spawnSync("git", ["--version"], { cwd, encoding: "utf8" });
      expect(probe.status).toBe(0);
      expect(probe.stdout).toBe("fake-git\n");

      vi.resetModules();
      const scanner = await import("../src/secrets-scan.js");
      const result = scanner.scanSecrets({ cwd, homes: [] });
      expect(result.matches).toBe(1);
      expect(result.failed).toBe(0);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  });

  it("detects a secret appearing only in a commit message", () => {
    const cwd = makeRepo();
    const secret = "fictional-commit-message-secret";
    writeEnv(cwd, secret);
    commit(cwd, ["--allow-empty", "-m", secret]);
    expectNoHistoricalFileMatch(cwd, secret);
    expect(
      execGit(["ls-files", "--", ".env"], {
        cwd,
        encoding: "utf8",
      }),
    ).toBe("");
    expect(scanSecrets({ cwd, homes: [] }).matches).toBe(1);
  });

  it("detects a secret only in a deleted historical file", () => {
    const cwd = makeRepo();
    const secret = "fictional-deleted-file-secret";
    writeEnv(cwd, secret);
    writeFileSync(join(cwd, "deleted.txt"), secret);
    commit(cwd, ["-m", "add fixture"]);
    rmSync(join(cwd, "deleted.txt"));
    commit(cwd, ["-am", "remove fixture"]);
    expect(
      execGit(["ls-files", "--", ".env"], {
        cwd,
        encoding: "utf8",
      }),
    ).toBe("");
    expect(scanSecrets({ cwd, homes: [] }).matches).toBe(1);
  });

  it("detects a secret only in an annotated tag message", () => {
    const cwd = makeRepo();
    const secret = "fictional-annotated-tag-secret";
    writeEnv(cwd, secret);
    execGit(["tag", "-a", "fixture-tag", "-m", secret], { cwd });
    expectNoHistoricalFileMatch(cwd, secret);
    expect(
      execGit(["ls-files", "--", ".env"], {
        cwd,
        encoding: "utf8",
      }),
    ).toBe("");
    expect(scanSecrets({ cwd, homes: [] }).matches).toBe(1);
  });

  it("handles an empty repository and a non-file env path as a scan failure", () => {
    const cwd = mkdtempSync(join(tmpdir(), "hg-empty-"));
    directories.push(cwd);
    execGit(["init", "-q"], { cwd });
    const empty = scanSecrets({ cwd, homes: [] });
    expect(empty.scanned).toBe(0);
    expect(empty.failed).toBe(0);
    const badEnv = scanSecrets({ cwd, envFile: cwd, homes: [] });
    expect(badEnv.failed).toBe(1);
  });
  it("reports a failed scan when cwd is not a Git repository", () => {
    const cwd = mkdtempSync(join(tmpdir(), "hg-not-git-"));
    directories.push(cwd);
    const result = scanSecrets({ cwd, homes: [] });
    expect(result.failed).toBe(1);
    expect(printSecretsScan(result, () => undefined)).toBe(1);
  });

  it("treats missing optional paths as absent, but reports a failed git scan", () => {
    const cwd = makeRepo();
    const okay = scanSecrets({
      cwd,
      envFile: join(cwd, "absent.env"),
      homes: [],
      runGit: () => [],
    });
    expect(printSecretsScan(okay, () => undefined)).toBe(0);
    expect(okay.sources).toEqual({ env: 0, auth: 0 });

    const failed = scanSecrets({ cwd, homes: [], runGit: () => null });
    expect(failed.failed).toBeGreaterThan(0);
  });
});

function expectNoHistoricalFileMatch(cwd: string, secret: string): void {
  const commits = execGit(["rev-list", "--all"], {
    cwd,
    encoding: "utf8",
  })
    .trim()
    .split("\n");
  expect(
    spawnGit(["grep", "-F", "-e", secret, ...commits, "--"], { cwd }).status,
  ).toBe(1);
}

function writeEnv(directory: string, secret: string): string {
  const path = join(directory, ".env");
  writeFileSync(path, `TOKEN=${secret}\n`);
  return path;
}

function commit(directory: string, args: string[]): void {
  execGit(["add", "-A"], { cwd: directory });
  execGit(["commit", ...args], { cwd: directory });
}
