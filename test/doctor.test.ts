import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { doctor } from "../src/doctor.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});
const command = (available: string[]) => (bin: string, args: string[]) => {
  const key = `${bin} ${args.join(" ")}`;
  if (key === "git config --get user.name") return "Test User";
  if (key === "git config --get user.email") return "test@example.invalid";
  if (bin === "which" && args[0] === "npm") return "/usr/bin/npm";
  return available.includes(bin) ? "available" : null;
};
describe("doctor", () => {
  it("passes using injected checks even when host tools are absent", () => {
    const lines: string[] = [];
    expect(
      doctor(
        {
          nodeVersion: "v22.18.0",
          cwd: "/tmp",
          command: command([
            "git",
            "gh",
            "tirion",
            "python3.8",
            "python3.13",
            "npm",
            "which",
          ]),
          freeBytes: () => 12 * 1024 ** 3,
        },
        (line) => lines.push(line),
      ),
    ).toBe(0);
    expect(lines.join("\n")).not.toContain("secret-value");
    expect(lines.some((line) => line.includes("SONAR_TOKEN: missing"))).toBe(
      true,
    );
  });
  it("fails old node and Windows npm path but missing keys do not decide status", () => {
    const lines: string[] = [];
    expect(
      doctor(
        {
          nodeVersion: "v20.0.0",
          npmPath: "/mnt/c/Program Files/npm",
          cwd: "/tmp",
          command: command(["git", "gh", "tirion", "python3.8", "python3.13"]),
          freeBytes: () => 12 * 1024 ** 3,
        },
        (line) => lines.push(line),
      ),
    ).toBe(1);
    expect(lines.join("\n")).toContain("npm.not-under-/mnt/c: missing");
  });
  it("reads key presence from the working directory .env file", () => {
    const cwd = mkdtempSync(join(tmpdir(), "hg-doctor-"));
    directories.push(cwd);
    writeFileSync(
      join(cwd, ".env"),
      "SONAR_TOKEN=fictional-doctor-token-value\\n",
    );
    const previous = process.env.SONAR_TOKEN;
    delete process.env.SONAR_TOKEN;
    try {
      const lines: string[] = [];
      const status = doctor(
        {
          nodeVersion: "v22.18.0",
          cwd,
          command: command([
            "git",
            "gh",
            "tirion",
            "python3.8",
            "python3.13",
            "npm",
            "which",
          ]),
          freeBytes: () => 12 * 1024 ** 3,
        },
        (line) => lines.push(line),
      );
      expect(status).toBe(0);
      expect(lines).toContain("SONAR_TOKEN: set");
      expect(lines.join("\\n")).not.toContain("fictional-doctor-token-value");
    } finally {
      if (previous === undefined) delete process.env.SONAR_TOKEN;
      else process.env.SONAR_TOKEN = previous;
    }
  });
  it("does not warn when every key is supplied through the environment", () => {
    const keys = [
      "GEMINI_API_KEY",
      "GROQ_API_KEY",
      "SONAR_TOKEN",
      "GITHUB_TOKEN_FORK",
    ];
    const previous = new Map(keys.map((key) => [key, process.env[key]]));
    for (const key of keys) process.env[key] = `fictional-${key}-value`;
    try {
      const lines: string[] = [];
      const status = doctor(
        {
          nodeVersion: "22.18.0",
          cwd: "/tmp",
          command: command([
            "git",
            "gh",
            "tirion",
            "python3.8",
            "python3.13",
            "npm",
            "which",
          ]),
          freeBytes: () => 10 * 1024 ** 3,
        },
        (line) => lines.push(line),
      );
      expect(status).toBe(0);
      expect(lines).not.toContain("warning: one or more keys are missing");
      for (const key of keys) expect(lines).toContain(`${key}: set`);
      expect(lines.join("\\n")).not.toContain("fictional-");
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
  it("requires at least 10 GB free", () => {
    expect(
      doctor(
        {
          command: command([
            "git",
            "gh",
            "tirion",
            "python3.8",
            "python3.13",
            "npm",
            "which",
          ]),
          freeBytes: () => 9 * 1024 ** 3,
        },
        () => undefined,
      ),
    ).toBe(1);
  });
  it("fails when disk cannot be measured", () => {
    expect(
      doctor(
        {
          command: () => null,
          freeBytes: () => {
            throw new Error("unavailable");
          },
        },
        () => undefined,
      ),
    ).toBe(1);
  });
});
