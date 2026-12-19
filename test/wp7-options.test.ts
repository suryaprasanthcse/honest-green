import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { dispatch } from "../src/cli.js";
import { policySha256 } from "../src/config/policy.js";
import { findPlan, savePlan } from "../src/workflow/plan.js";
import {
  killSwitch,
  nightConfig,
  resumeOptions,
  runOptions,
} from "../src/workflow/options.js";

it("pins only validated nonsecret flags, bounds percentages, and refuses ambiguous resume", async () => {
  const root = await mkdtemp(join(tmpdir(), "wp7-options-"));
  const value = {
    fork: "test-owner/arrow",
    "project-key": "test-owner_arrow",
    "runs-root": root,
    clone: join(root, "clone"),
    "work-root": join(root, "fixer"),
    "sandbox-root": join(root, "witness"),
    "tirion-home": join(root, "tirion"),
    python38: join(root, "py38/bin/python"),
    python313: join(root, "py313/bin/python"),
  };
  const file = join(root, "night.json");
  const args = [
    "--config",
    file,
    "--mode",
    "watch",
    "--hours",
    "6.5",
    "--max-tasks",
    "26",
    "--left-5h",
    "22.5",
    "--left-week",
    "60",
    "--confirm-no-credits",
    "--only-rule",
    "python:S1192",
    "--gh",
    "/stand-in/gh",
    "--fork",
    "other-owner/arrow",
  ];
  try {
    await writeFile(file, JSON.stringify(value));
    const parsed = await runOptions(args);
    expect(parsed).toMatchObject({
      mode: "watch",
      durationMs: 23_400_000,
      maxTasks: 26,
      fiveHour: 2250,
      weekly: 6000,
      onlyRule: "python:S1192",
      config: { ...value, gh: "/stand-in/gh", fork: "other-owner/arrow" },
    });
    const invalid: Array<[string, string, string]> = [
      ["--mode", "manual", "Mode"],
      ["--hours", "0", "numeric"],
      ["--hours", "25", "numeric"],
      ["--hours", "NaN", "numeric"],
      ["--max-tasks", "0.5", "integer"],
      ["--only-rule", "python:s1192", "Unknown policy"],
      ["--left-5h", "-1", "numeric"],
      ["--left-week", "100.001", "numeric"],
      ["--project-key", "invalid key", "project key"],
      ["--fork", "arrow-py/arrow", "Invalid fork"],
      ["--gh", "relative/gh", "absolute"],
    ];
    for (const [flag, replacement, message] of invalid) {
      const input = [...args];
      const index = input.indexOf(flag);
      if (index === -1) input.push(flag, replacement);
      else input[index + 1] = replacement;
      await expect(runOptions(input)).rejects.toThrow(message);
    }
    await expect(runOptions([...args, "--hours", "1"])).rejects.toThrow(
      "Invalid command flags",
    );
    await expect(
      runOptions(args.filter((arg) => arg !== "--confirm-no-credits")),
    ).rejects.toThrow("no paid credits");
    for (const invalid of [
      null,
      { ...value, SONAR_TOKEN: "not-a-setting" },
      { ...value, clone: "" },
    ]) {
      await writeFile(file, JSON.stringify(invalid));
      await expect(nightConfig(file)).rejects.toThrow(/configuration/u);
    }
    await writeFile(file, JSON.stringify(value));
    await expect(resumeOptions(["--config", file])).resolves.toEqual({
      id: undefined,
      root,
      source: "manual",
    });
    await expect(
      resumeOptions(["--runs-root", root, "--restart-source", "supervise.sh"]),
    ).resolves.toMatchObject({ source: "supervise.sh" });
    await expect(resumeOptions(["../escape"])).rejects.toThrow("run ID");
    await expect(
      resumeOptions(["--runs-root", root, "--restart-source", "robot"]),
    ).rejects.toThrow("restart source");
    const plan = {
      ...parsed,
      id: "20261220T223000-a121",
      startedMs: 0,
      policySha: policySha256,
      fixerSha: "injected",
      identity: { name: "Fixture", email: "none@example.invalid" },
    };
    await mkdir(join(root, "not-a-night"));
    await savePlan(plan);
    await savePlan({ ...plan, id: "20261220T223000-a122" });
    await expect(findPlan({ root })).rejects.toThrow("found 2");
    await expect(findPlan({ root, id: plan.id })).resolves.toEqual(plan);
    await writeFile(
      join(root, plan.id, "night-plan.json"),
      JSON.stringify({ ...plan, policySha: "different-policy" }),
    );
    await expect(findPlan({ root, id: plan.id })).rejects.toThrow(
      "incompatible",
    );
    await writeFile(
      join(root, plan.id, "night-plan.json"),
      JSON.stringify(plan),
    );
    await writeFile(join(root, plan.id, "events.jsonl"), "not-json\n");
    await expect(findPlan({ root, id: plan.id })).rejects.toThrow(
      "event history is corrupt",
    );
    vi.stubEnv(killSwitch, "KP1");
    const log: string[] = [];
    for (const command of ["run", "resume"])
      expect(await dispatch([command], (line) => log.push(line))).toBe(2);
    expect(log.every((line) => line.includes("kill switch"))).toBe(true);
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
